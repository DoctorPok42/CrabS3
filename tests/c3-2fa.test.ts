import { beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcrypt";
import { generate, generateSecret } from "otplib";
import prisma from "@/lib/prisma";
import { verifyTwoFactorToken } from "@/lib/2fa";
import { decrypt } from "@/lib/crypto";
import { jsonRequest, resetDb, sessionFor } from "./helpers";

const getSession = vi.fn();
vi.mock("@/lib/auth", async () => ({
  getSession: () => getSession(),
  verifyPassword: (p: string, h: string) => bcrypt.compare(p, h),
}));

const createRoute = await import("@/app/api/2fa/create/route");
const { POST: verify } = await import("@/app/api/2fa/verify/route");
const disableRoute = await import("@/app/api/2fa/disable/route");

const twoFa = (id: number) =>
  prisma.users.findUniqueOrThrow({ where: { id }, select: { twoFactorEnabled: true, twoFactorSecret: true } });

async function userWithPassword(email: string) {
  return prisma.users.create({ data: { name: email, email, passwordHash: await bcrypt.hash("right-password", 4) } });
}
// getSession() loads the user row; mirror that so twoFactorEnabled is current.
async function login(id: number) {
  const user = await prisma.users.findUniqueOrThrow({ where: { id } });
  getSession.mockResolvedValue(sessionFor(user, { user }));
}
async function enable(id: number) {
  await login(id);
  const { secret } = await (await createRoute.POST()).json();
  await verify(jsonRequest("/api/2fa/verify", { token: await generate({ secret }) }));
  await login(id);
  return secret as string;
}

describe("C3: two-factor authentication", () => {
  beforeEach(resetDb);

  it("ignores an e-mail in the body and only touches the session's own account", async () => {
    const attacker = await userWithPassword("attacker@test");
    const victim = await userWithPassword("victim@test");
    await login(attacker.id);
    // The route takes no body; a client may still send the old { email } one.
    const post = createRoute.POST as unknown as (r: Request) => Promise<Response>;
    const res = await post(jsonRequest("/api/2fa/create", { email: victim.email }));
    expect(res.status).toBe(200);
    expect(await twoFa(victim.id)).toEqual({ twoFactorEnabled: false, twoFactorSecret: null });
    expect((await twoFa(attacker.id)).twoFactorSecret).toBeTruthy();
  });

  it("stays off until a first valid code is sent", async () => {
    const user = await userWithPassword("u@test");
    await login(user.id);
    const { secret } = await (await createRoute.POST()).json();
    expect((await twoFa(user.id)).twoFactorEnabled).toBe(false);

    expect((await verify(jsonRequest("/api/2fa/verify", { token: "000000" }))).status).toBe(400);
    expect((await verify(jsonRequest("/api/2fa/verify", { token: { $ne: "" } }))).status).toBe(400);
    expect((await twoFa(user.id)).twoFactorEnabled).toBe(false);

    expect((await verify(jsonRequest("/api/2fa/verify", { token: await generate({ secret }) }))).status).toBe(200);
    expect((await twoFa(user.id)).twoFactorEnabled).toBe(true);
  });

  it("refuses to replace the secret once enabled", async () => {
    const user = await userWithPassword("u@test");
    const secret = await enable(user.id);
    expect((await createRoute.POST()).status).toBe(409);
    expect(decrypt((await twoFa(user.id)).twoFactorSecret!)).toBe(secret);
  });

  it("disable is POST-only and needs the password or a current code", async () => {
    const user = await userWithPassword("u@test");
    const secret = await enable(user.id);
    expect("GET" in disableRoute).toBe(false);

    const disable = (body: unknown) => disableRoute.POST(jsonRequest("/api/2fa/disable", body));
    expect((await disable({})).status).toBe(403);
    expect((await disable({ password: "wrong" })).status).toBe(403);
    expect((await disable({ token: "000000" })).status).toBe(403);
    expect((await twoFa(user.id)).twoFactorEnabled).toBe(true);

    expect((await disable({ password: "right-password" })).status).toBe(200);
    expect(await twoFa(user.id)).toEqual({ twoFactorEnabled: false, twoFactorSecret: null });

    await enable(user.id);
    const fresh = decrypt((await twoFa(user.id)).twoFactorSecret!);
    expect((await disable({ token: await generate({ secret: fresh }) })).status).toBe(200);
    expect(secret).not.toBe(fresh);
  });

  it("accepts the previous and next code (±30 s) but not older ones", async () => {
    // Same function as the login route.
    const secret = generateSecret();
    const codeAt = (offset: number) => generate({ secret, epoch: Math.floor(Date.now() / 1000) + offset });
    const check = async (offset: number) => verifyTwoFactorToken(await codeAt(offset), secret);
    expect(await check(-30)).toBe(true);
    expect(await check(30)).toBe(true);
    expect(await check(-90)).toBe(false);
  });
});
