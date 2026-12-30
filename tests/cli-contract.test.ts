// Locks the API contract documented in doc/api-cli.md, which the `crab` CLI relies on.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "@/lib/prisma";
import { createUser, jsonRequest, resetDb, sessionFor } from "./helpers";

const getSession = vi.fn();
vi.mock("@/lib/auth", () => ({ getSession: () => getSession() }));
vi.mock("@/services/clamav.service", () => ({ handleScanResult: vi.fn(async () => undefined) }));
vi.mock("@/services/mail.service", () => ({ sendNotificationEmail: vi.fn(async () => undefined) }));
vi.mock("@/lib/webhook", () => ({ sendAllActiveCommunications: vi.fn(async () => undefined) }));
vi.mock("@/services/s3.service", () => ({
  HOT_BUCKET: "hot",
  HOT_STORAGE_CLASS: "STANDARD",
  s3Hot: {
    send: vi.fn(async (cmd: { constructor: { name: string } }) => {
      switch (cmd.constructor.name) {
        case "CreateMultipartUploadCommand": return { UploadId: "up-1" };
        case "ListPartsCommand": return { Parts: [{ PartNumber: 1, ETag: '"e1"', Size: 5 }], IsTruncated: false };
        default: return { ETag: '"e1"' };
      }
    }),
  },
}));

const { POST: start } = await import("@/app/api/upload/multipart/start/route");
const { POST: part } = await import("@/app/api/upload/multipart/part/route");
const { POST: resume } = await import("@/app/api/upload/multipart/resume/route");
const { POST: complete } = await import("@/app/api/upload/multipart/complete/route");
const { POST: finish } = await import("@/app/api/upload/multipart/finish/route");
const { POST: secretUpload } = await import("@/app/api/secret/upload/route");

function startRequest(folderId: string) {
  return new Request("http://localhost/api/upload/multipart/start", {
    method: "POST",
    headers: { "X-Filename": encodeURIComponent("a b.txt"), "X-File-Size": "5", "X-Folder-Id": folderId },
  });
}

describe("CLI contract: file upload", () => {
  beforeEach(async () => {
    await resetDb();
    getSession.mockResolvedValue(sessionFor(await createUser("cli@test")));
  });

  it("start → part → complete → finish, with the documented shapes", async () => {
    const folderId = randomUUID();

    const started = await start(startRequest(folderId));
    expect(started.status).toBe(200);
    const { fileId, uploadId, token, chunkSize } = await started.json();
    expect({ fileId, uploadId, token, chunkSize }).toMatchObject({ uploadId: "up-1", chunkSize: 5 });

    // The part route authenticates with the upload token only.
    const session = await getSession();
    getSession.mockResolvedValue(null);
    const sent = await part(new Request("http://localhost/api/upload/multipart/part", {
      method: "POST",
      headers: { "X-Upload-Token": token, "X-Part-Number": "1" },
      body: "hello",
    }));
    expect(sent.status).toBe(200);
    const { etag } = await sent.json();
    getSession.mockResolvedValue(session);

    const done = await complete(jsonRequest("/api/upload/multipart/complete", {
      fileId, folderId, uploadId,
      parts: [{ PartNumber: 1, ETag: etag }],
      metadata: { filename: "a b.txt", size: "5", expireAfter: "7", maxDownloads: "3" },
    }));
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({ folderId });

    const file = await prisma.files.findUniqueOrThrow({ where: { id: fileId } });
    expect(file.filename).toBe("a b.txt");
    expect(file.max_downloads).toBe(3);
    expect(file.expires_at!.getTime()).toBeGreaterThan(Date.now() + 6.9 * 86_400_000);

    const finished = await finish(jsonRequest("/api/upload/multipart/finish", { folderId }));
    expect(finished.status).toBe(200);
  });

  it("resume returns a fresh token and the parts already sent", async () => {
    const started = await start(startRequest(randomUUID()));
    const { fileId } = await started.json();

    const res = await resume(new Request("http://localhost/api/upload/multipart/resume", {
      method: "POST",
      headers: { "X-File-Id": fileId },
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ fileId, uploadId: "up-1", chunkSize: 5 });
    expect(body.token).toEqual(expect.any(String));
    expect(body.uploadedParts).toEqual([{ PartNumber: 1, ETag: '"e1"', Size: 5 }]);
  });

  it("resume answers 404 for an unknown file", async () => {
    const res = await resume(new Request("http://localhost/api/upload/multipart/resume", {
      method: "POST",
      headers: { "X-File-Id": randomUUID() },
    }));
    expect(res.status).toBe(404);
  });
});

describe("CLI contract: secret", () => {
  beforeEach(async () => {
    await resetDb();
    getSession.mockResolvedValue(sessionFor(await createUser("cli@test")));
  });

  it("returns 201 and an id", async () => {
    const res = await secretUpload(jsonRequest("/api/secret/upload", {
      content: "hunter2", expiresAt: new Date(Date.now() + 86_400_000).toISOString(), maxViews: 1,
    }));
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: expect.any(String) });
  });

  it("rejects a secret without expiresAt", async () => {
    const res = await secretUpload(jsonRequest("/api/secret/upload", { content: "hunter2" }));
    expect(res.status).toBe(400);
  });
});
