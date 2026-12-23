import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import prisma from "@/lib/prisma";
import { createUser, jsonRequest, resetDb, sessionFor } from "./helpers";

const getSession = vi.fn();
vi.mock("@/lib/auth", () => ({ getSession: () => getSession() }));

const { POST: upload } = await import("@/app/api/secret/upload/route");
const { POST: get } = await import("@/app/api/secret/get/route");

const setViewsCap = (cap: string | null) => {
  (globalThis as { settingsCache?: unknown }).settingsCache = {
    values: new Map(cap === null ? [] : [["security_secret_max_views", cap]]),
    expiresAt: Date.now() + 60_000,
  };
};

async function createSecret(maxViews: number) {
  const user = await createUser("u@test");
  getSession.mockResolvedValue(sessionFor(user));
  const res = await upload(jsonRequest("/api/secret/upload", {
    content: "s3cr3t", maxViews, expiresAt: new Date(Date.now() + 60_000).toISOString(),
  }));
  expect(res.status).toBeLessThan(300);
  return (await prisma.secrets.findFirstOrThrow()).id;
}

describe("C11: secret read count", () => {
  beforeEach(async () => {
    await resetDb();
    setViewsCap(null); // catalog default: 0 = unlimited
  });

  it("keeps the requested count when the cap is 0 (unlimited)", async () => {
    await createSecret(5);
    expect(await prisma.secrets.findFirst()).toMatchObject({ max_views: 5 });
  });

  it("still applies a non-zero cap", async () => {
    setViewsCap("3");
    await createSecret(5);
    expect(await prisma.secrets.findFirst()).toMatchObject({ max_views: 3 });
  });

  it("serves exactly 5 of 10 concurrent reads of a 5-read secret", async () => {
    const secretId = await createSecret(5);
    const results = await Promise.all(
      Array.from({ length: 10 }, () => get(jsonRequest("/api/secret/get", { secretId })))
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(5);
    expect(await prisma.secrets.findUnique({ where: { id: secretId } })).toBeNull();
  });

  it("keeps secrets stored with max_views = 0 by the old code readable once", async () => {
    await prisma.secrets.create({
      data: { id: "legacy", content: "old", max_views: 0, expires_at: new Date(Date.now() + 60_000) },
    });
    await prisma.$executeRawUnsafe(
      readFileSync("prisma/migrations/20261223100200_secret_min_views/migration.sql", "utf8")
    );
    expect((await get(jsonRequest("/api/secret/get", { secretId: "legacy" }))).status).toBe(200);
    expect((await get(jsonRequest("/api/secret/get", { secretId: "legacy" }))).status).toBe(404);
  });
});
