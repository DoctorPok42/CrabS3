import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/lib/prisma";
import { createUser, jsonRequest, resetDb, sessionFor } from "./helpers";

const getSession = vi.fn();
vi.mock("@/lib/auth", () => ({ getSession: () => getSession() }));

const { POST: createService } = await import("@/app/api/services/create/route");
const { POST: createInvite } = await import("@/app/api/services/create/invite/route");
const { GET: stats } = await import("@/app/api/admin/stats/route");

const calls = {
  "services/create": () => createService(jsonRequest("/api/services/create", { name: "svc" })),
  "services/create/invite": async () => {
    const service = await prisma.services.create({ data: { name: "svc", token: "t" } });
    return createInvite(jsonRequest("/api/services/create/invite", { serviceId: service.id }));
  },
  "admin/stats": () => stats(),
};

describe("C2: admin-only routes", () => {
  beforeEach(resetDb);

  for (const [name, call] of Object.entries(calls)) {
    it(`${name} answers 403 to a regular account and changes nothing`, async () => {
      getSession.mockResolvedValue(sessionFor(await createUser("user@test")));
      expect((await call()).status).toBe(403);
      expect(await prisma.services.count({ where: { name: { not: "svc" } } })).toBe(0);
      expect(await prisma.invites.count()).toBe(0);
    });

    it(`${name} answers 401 without a session`, async () => {
      getSession.mockResolvedValue(null);
      expect((await call()).status).toBe(401);
    });

    it(`${name} works for an admin`, async () => {
      const admin = await createUser("admin@test");
      getSession.mockResolvedValue(sessionFor(admin, { user: { ...admin, isAdmin: true } }));
      expect((await call()).status).toBeLessThan(300);
    });
  }
});
