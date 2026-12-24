import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createUser, resetDb, sessionFor } from "./helpers";

describe("S3_STORAGE_CLASS", () => {
  afterEach(() => {
    delete process.env.S3_STORAGE_CLASS;
    vi.resetModules();
  });

  it("defaults to EXPRESS_ONEZONE, so existing deployments keep their behaviour", async () => {
    vi.resetModules();
    const { HOT_STORAGE_CLASS } = await import("@/services/s3.service");
    expect(HOT_STORAGE_CLASS).toBe("EXPRESS_ONEZONE");
  });

  it("can be set for an S3 that refuses EXPRESS_ONEZONE", async () => {
    process.env.S3_STORAGE_CLASS = "STANDARD";
    vi.resetModules();
    const { HOT_STORAGE_CLASS } = await import("@/services/s3.service");
    expect(HOT_STORAGE_CLASS).toBe("STANDARD");
  });
});

describe("multipart start uses the configured storage class", () => {
  const sent: { constructor: { name: string }; input: Record<string, unknown> }[] = [];
  const getSession = vi.fn();

  beforeEach(async () => {
    sent.length = 0;
    vi.resetModules();
    vi.doMock("@/lib/auth", () => ({ getSession: () => getSession() }));
    vi.doMock("@/services/s3.service", () => ({
      HOT_BUCKET: "hot",
      HOT_STORAGE_CLASS: "STANDARD",
      s3Hot: { send: vi.fn(async (cmd: (typeof sent)[number]) => { sent.push(cmd); return { UploadId: "up-1" }; }) },
    }));
    await resetDb();
    getSession.mockResolvedValue(sessionFor(await createUser("class@test")));
  });

  afterEach(() => {
    vi.doUnmock("@/lib/auth");
    vi.doUnmock("@/services/s3.service");
  });

  it("creates the S3 upload with it", async () => {
    const { POST: start } = await import("@/app/api/upload/multipart/start/route");
    const res = await start(new Request("http://localhost/api/upload/multipart/start", {
      method: "POST",
      headers: { "X-Filename": "a.txt", "X-File-Size": "5", "X-Folder-Id": crypto.randomUUID() },
    }));
    expect(res.status).toBe(200);
    const create = sent.find((c) => c.constructor.name === "CreateMultipartUploadCommand");
    expect(create?.input.StorageClass).toBe("STANDARD");
  });
});
