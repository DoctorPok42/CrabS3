import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/lib/prisma";
import { createUser, jsonRequest, resetDb, sessionFor } from "./helpers";

const getSession = vi.fn();
const s3Send = vi.fn(async () => ({}));
vi.mock("@/lib/auth", () => ({ getSession: () => getSession() }));
vi.mock("@/services/mail.service", () => ({ sendDownloadNotificationEmail: vi.fn(async () => undefined) }));
vi.mock("@/lib/webhook", () => ({ sendAllActiveCommunications: vi.fn(async () => undefined) }));
vi.mock("@/services/s3.service", () => ({ HOT_BUCKET: "hot", HOT_STORAGE_CLASS: "STANDARD", s3Hot: { send: s3Send } }));

const { GET: stream } = await import("@/app/api/download/[id]/stream/route");
const { POST: validate } = await import("@/app/api/download/[id]/route");
const { GET: fingerprint } = await import("@/app/api/fingerprint/[id]/route");

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const past = () => new Date(Date.now() - 60_000);
const future = () => new Date(Date.now() + 3_600_000);

async function file(id: string, extra: Record<string, unknown> = {}, folder = "f") {
  await prisma.folders.upsert({ where: { id: folder }, create: { id: folder, name: folder }, update: {} });
  return prisma.files.create({
    data: { id, folder_id: folder, filename: `${id}.txt`, content_type: "text/plain", size: 1, scanned_at: new Date(), expires_at: future(), ...extra },
  });
}

describe("C9: expiry on the direct download address", () => {
  beforeEach(async () => {
    await resetDb();
    s3Send.mockClear();
    getSession.mockResolvedValue(null);
  });

  const direct = (query: string, folder = "f") => stream(new Request(`http://localhost/api/download/${folder}/stream?${query}`), params(folder));

  it("answers 410 for an expired file", async () => {
    await file("old", { expires_at: past() });
    expect((await direct("fileId=old")).status).toBe(410);
  });

  it("answers 410 once the download limit is reached", async () => {
    await file("used", { max_downloads: 2, download_count: 2 });
    expect((await direct("fileId=used")).status).toBe(410);
  });

  it("refuses a whole archive when one of its files is expired", async () => {
    await file("ok");
    await file("old", { expires_at: past() });
    expect((await direct("allFiles=true")).status).toBe(410);
  });

  it("still serves a file that never expires", async () => {
    await file("forever", { expires_at: null });
    s3Send.mockResolvedValueOnce({ Body: { transformToWebStream: async () => new Response("hi").body } } as never);
    expect((await direct("fileId=forever")).status).toBe(200);
    // The route records the download after answering: wait for it before the next test resets the database.
    await vi.waitFor(async () => expect(await prisma.download_events.count()).toBe(1));
  });

  it("refuses an expired file on the validation route too, without deleting it", async () => {
    await file("old", { expires_at: past() });
    const res = await validate(jsonRequest("/api/download/f?fileId=old", {}), params("f"));
    expect(res.status).toBe(410);
    expect(s3Send).not.toHaveBeenCalled();
    expect(await prisma.files.count({ where: { id: "old" } })).toBe(1);
  });
});

describe("C9: download history", () => {
  beforeEach(resetDb);

  async function ownedFile() {
    const owner = await createUser("owner@test");
    const other = await createUser("other@test");
    await prisma.folders.create({ data: { id: "f", name: "f", user_id: owner.id } });
    await file("doc", { user_id: owner.id });
    await prisma.download_events.create({ data: { file_id: "doc", folder_id: "f", ip: "203.0.113.5", user_agent: "curl" } });
    return { owner, other };
  }
  const report = (id: string, type: string) => fingerprint(new Request(`http://localhost/api/fingerprint/${id}?type=${type}`), params(id));

  it("answers 404 to another account, for a file and for a folder", async () => {
    const { other } = await ownedFile();
    getSession.mockResolvedValue(sessionFor(other));
    expect((await report("doc", "file")).status).toBe(404);
    expect((await report("f", "folder")).status).toBe(404);
  });

  it("answers 401 without a session", async () => {
    await ownedFile();
    getSession.mockResolvedValue(null);
    expect((await report("doc", "file")).status).toBe(401);
  });

  it("gives the owner the IPs", async () => {
    const { owner } = await ownedFile();
    getSession.mockResolvedValue(sessionFor(owner));
    for (const [id, type] of [["doc", "file"], ["f", "folder"]]) {
      const res = await report(id, type);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject([{ ip: "203.0.113.5", user_agent: "curl", file_id: "doc", folder_name: "f" }]);
    }
  });

  it("rejects an unknown type", async () => {
    const { owner } = await ownedFile();
    getSession.mockResolvedValue(sessionFor(owner));
    expect((await report("doc", "xfilex")).status).toBe(400);
  });
});
