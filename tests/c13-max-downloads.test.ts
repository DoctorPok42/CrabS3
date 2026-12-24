import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/lib/prisma";
import { Settings } from "@/services/settings.service";
import { createUser, jsonRequest, resetDb, sessionFor } from "./helpers";

const getSession = vi.fn();
vi.mock("@/lib/auth", () => ({ getSession: () => getSession() }));
vi.mock("@/services/clamav.service", () => ({ handleScanResult: vi.fn(async () => undefined) }));
vi.mock("@/services/s3.service", () => ({ HOT_BUCKET: "hot", s3Hot: { send: vi.fn(async () => ({ ETag: "etag" })) } }));

const { POST: complete } = await import("@/app/api/upload/multipart/complete/route");

async function completeUpload(metadata: Record<string, unknown>) {
  const user = await createUser("u@test");
  getSession.mockResolvedValue(sessionFor(user));
  await prisma.folders.create({ data: { id: "f1", name: "", user_id: user.id } });
  await prisma.files.create({ data: { id: "file-1", folder_id: "f1", user_id: user.id, filename: "a.txt", content_type: "text/plain", size: 0 } });
  const res = await complete(jsonRequest("/api/upload/multipart/complete", {
    fileId: "file-1", folderId: "f1", uploadId: "up", parts: [{ PartNumber: 1, ETag: "e" }],
    metadata: { filename: "a.txt", size: "10", ...metadata },
  }));
  expect(res.status).toBe(200);
  return (await prisma.files.findUniqueOrThrow({ where: { id: "file-1" } })).max_downloads;
}

describe("C13: default max downloads on multipart upload", () => {
  beforeEach(async () => {
    await resetDb();
    vi.spyOn(Settings, "uploadDefaultMaxDownloads").mockResolvedValue(5);
  });

  it("stores the default when the client sends no maxDownloads", async () => {
    expect(await completeUpload({})).toBe(5);
  });

  it("keeps the value the client sends", async () => {
    expect(await completeUpload({ maxDownloads: "3" })).toBe(3);
  });
});
