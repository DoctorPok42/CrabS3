import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import bcrypt from "bcrypt";
import { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { createUser, jsonRequest, resetDb, sessionFor } from "./helpers";

const getSession = vi.fn();
vi.mock("@/lib/auth", () => ({ getSession: () => getSession() }));
vi.mock("@/services/mail.service", () => ({ sendDownloadNotificationEmail: vi.fn(async () => undefined) }));
vi.mock("@/lib/webhook", () => ({ sendAllActiveCommunications: vi.fn(async () => undefined) }));
vi.mock("@/services/s3.service", () => ({
  HOT_BUCKET: "hot",
  HOT_STORAGE_CLASS: "STANDARD",
  s3Hot: { send: vi.fn(async () => ({ UploadId: "upload-1" })) },
}));

const { POST: start } = await import("@/app/api/upload/multipart/start/route");
const { POST: dedupe } = await import("@/app/api/upload/dedupe-check/route");
const folderRoute = await import("@/app/api/dashboard/folders/[id]/route");
const { GET: stream } = await import("@/app/api/download/[id]/stream/route");

function startRequest(folderId: string) {
  return new Request("http://localhost/api/upload/multipart/start", {
    method: "POST",
    headers: { "X-Filename": "a.txt", "X-File-Size": "10", "X-Folder-Id": folderId },
  });
}
const params = (id: string) => ({ params: Promise.resolve({ id }) });

describe("C4: another account's folder", () => {
  beforeEach(resetDb);

  async function victimFolder() {
    const owner = await createUser("owner@test");
    const intruder = await createUser("intruder@test");
    getSession.mockResolvedValue(sessionFor(owner));
    expect((await start(startRequest("folder-1"))).status).toBe(200);
    getSession.mockResolvedValue(sessionFor(intruder));
    return { owner, intruder };
  }

  it("records the creator as owner", async () => {
    const { owner } = await victimFolder();
    expect(await prisma.folders.findUnique({ where: { id: "folder-1" } })).toMatchObject({ user_id: owner.id });
  });

  it("refuses an upload into someone else's folder", async () => {
    await victimFolder();
    expect((await start(startRequest("folder-1"))).status).toBe(403);
    expect(await prisma.files.count({ where: { folder_id: "folder-1" } })).toBe(1);
  });

  it("refuses a deduplicated upload into someone else's folder, without renaming it", async () => {
    const { intruder } = await victimFolder();
    // Settings are read through a global cache: seed it rather than the admin-only settings table.
    (globalThis as { settingsCache?: unknown }).settingsCache = {
      values: new Map([["storage_dedupe_enabled", "true"]]),
      expiresAt: Date.now() + 60_000,
    };
    await prisma.files.create({
      data: { id: "own", filename: "x", content_type: "text/plain", size: 10, hash: "h", user_id: intruder.id, uploaded_at: new Date(), storage_key: "k" },
    });
    const res = await dedupe(jsonRequest("/api/upload/dedupe-check", {
      hash: "h", folderId: "folder-1", folderName: "pwned", metadata: { filename: "x", size: "10" },
    }));
    expect(res.status).toBe(403);
    expect(await prisma.folders.findUnique({ where: { id: "folder-1" } })).toMatchObject({ name: "" });
    expect(await prisma.files.count({ where: { folder_id: "folder-1", user_id: intruder.id } })).toBe(0);
  });

  it("refuses rename and delete by a non-owner, even one with a file planted in the folder", async () => {
    const { intruder } = await victimFolder();
    await prisma.files.create({
      data: { id: "planted", folder_id: "folder-1", filename: "p", content_type: "text/plain", size: 1, user_id: intruder.id },
    });
    const patch = await folderRoute.PATCH(
      new NextRequest("http://localhost/api/dashboard/folders/folder-1", { method: "PATCH", body: JSON.stringify({ name: "x" }) }),
      params("folder-1")
    );
    expect(patch.status).toBe(404);
    const del = await folderRoute.DELETE(new NextRequest("http://localhost/x", { method: "DELETE" }), params("folder-1"));
    expect(del.status).toBe(404);
    expect(await prisma.folders.findUnique({ where: { id: "folder-1" } })).not.toBeNull();
  });

  it("zips only the files whose own password matches", async () => {
    await prisma.folders.create({ data: { id: "zip", name: "" } });
    // scanned_at is null: the zip skips the storage read, but download counts still record what was included.
    await prisma.files.createMany({
      data: [
        { id: "victim", folder_id: "zip", filename: "v", content_type: "text/plain", size: 1, password_hash: await bcrypt.hash("victim-pw", 4) },
        { id: "intruder", folder_id: "zip", filename: "i", content_type: "text/plain", size: 1, password_hash: await bcrypt.hash("intruder-pw", 4) },
        { id: "open", folder_id: "zip", filename: "o", content_type: "text/plain", size: 1 },
      ],
    });
    const url = (pw: string) => `http://localhost/api/download/zip/stream?allFiles=true&password=${pw}`;

    expect((await stream(new Request(url("wrong")), params("zip"))).status).toBe(401);

    const res = await stream(new Request(url("intruder-pw")), params("zip"));
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    await vi.waitFor(async () => {
      const counts = Object.fromEntries(
        (await prisma.files.findMany({ select: { id: true, download_count: true } })).map((f) => [f.id, f.download_count])
      );
      expect(counts).toEqual({ victim: 0, intruder: 1, open: 1 });
    });
  });

  it("backfills owners of legacy folders from their oldest file", async () => {
    const a = await createUser("a@test");
    const b = await createUser("b@test");
    await prisma.folders.create({ data: { id: "legacy", name: "" } });
    await prisma.files.createMany({
      data: [
        { id: "f1", folder_id: "legacy", filename: "1", content_type: "text/plain", size: 1, user_id: a.id, uploaded_at: new Date("2026-01-01") },
        { id: "f2", folder_id: "legacy", filename: "2", content_type: "text/plain", size: 1, user_id: b.id, uploaded_at: new Date("2026-02-01") },
      ],
    });
    await prisma.$executeRawUnsafe(
      readFileSync("prisma/migrations/20261223100000_folder_owner_backfill/migration.sql", "utf8")
    );
    expect(await prisma.folders.findUnique({ where: { id: "legacy" } })).toMatchObject({ user_id: a.id });
  });
});
