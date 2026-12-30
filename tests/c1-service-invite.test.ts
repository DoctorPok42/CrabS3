import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/lib/prisma";
import { hashToken } from "@/lib/crypto";
import { createUser, jsonRequest, resetDb, sessionFor } from "./helpers";

const getSession = vi.fn();
vi.mock("@/lib/auth", () => ({ getSession: () => getSession() }));

const { POST: join } = await import("@/app/api/services/join/route");
const { POST: createInvite } = await import("@/app/api/services/create/invite/route");

async function serviceWithInvite(maxUses = 1) {
  const service = await prisma.services.create({ data: { name: "svc", token: "main-secret-token" } });
  const invite = await prisma.invites.create({
    data: { service_id: service.id, code: hashToken("123456"), max_uses: maxUses, expires_at: new Date(Date.now() + 60_000) },
  });
  return { service, invite };
}

describe("C1: service invitation code", () => {
  beforeEach(resetDb);

  it("rejects an object in place of the code (Prisma filter injection)", async () => {
    await serviceWithInvite();
    const res = await join(jsonRequest("/api/services/join", { code: { startsWith: "1" } }));
    expect(res.status).toBe(400);
    expect(await prisma.invites.findFirst()).toMatchObject({ uses: 0 });
  });

  it("never returns the service's main token", async () => {
    await serviceWithInvite();
    const res = await join(jsonRequest("/api/services/join", { code: "123456" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.token).toEqual(expect.any(String));
    expect(JSON.stringify(body)).not.toContain("main-secret-token");
  });

  it("lets concurrent joins consume a single-use code only once", async () => {
    await serviceWithInvite(1);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => join(jsonRequest("/api/services/join", { code: "123456" })))
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(await prisma.invites.findFirst()).toMatchObject({ uses: 1 });
  });

  it("issues single-use, 128-bit codes", async () => {
    const user = await createUser("admin@test");
    getSession.mockResolvedValue(sessionFor(user, { user: { ...user, isAdmin: true } }));
    const service = await prisma.services.create({ data: { name: "svc2", token: "t2" } });

    const res = await createInvite(jsonRequest("/api/services/create/invite", { serviceId: service.id }));
    expect(res.status).toBe(201);
    const { invitationCode } = await res.json();
    expect(Buffer.from(invitationCode, "base64url")).toHaveLength(16);
    // C6: the database keeps only the hash of the code handed out.
    expect(await prisma.invites.findFirst()).toMatchObject({ max_uses: 1, code: hashToken(invitationCode) });
  });
});
