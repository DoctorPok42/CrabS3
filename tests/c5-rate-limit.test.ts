import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcrypt";
import { generateSecret } from "otplib";
import prisma from "@/lib/prisma";
import { clientIp } from "@/lib/ip";
import { encrypt } from "@/lib/crypto";
import { countAttempt } from "@/lib/rate-limit";
import { jsonRequest, resetDb } from "./helpers";

// A successful login sets the session cookie.
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined, set: () => {}, delete: () => {} }),
  headers: async () => new Headers(),
}));
vi.mock("@/services/s3.service", () => ({ HOT_BUCKET: "hot", s3Hot: {} }));

const { POST: login } = await import("@/app/api/auth/login/route");
const { POST: getSecret } = await import("@/app/api/secret/get/route");
const { POST: validateDownload } = await import("@/app/api/download/[id]/route");

const tryLogin = (email: string, ip: string, password = "wrong", twoFactorToken?: string) =>
  login(jsonRequest("/api/auth/login", { email, password, twoFactorToken }, { headers: { "X-Forwarded-For": ip } }));

async function userWithPassword(email: string, twoFactor = false) {
  return prisma.users.create({
    data: {
      name: email, email, passwordHash: await bcrypt.hash("right-password", 4),
      ...(twoFactor ? { twoFactorEnabled: true, twoFactorSecret: encrypt(generateSecret()) } : {}),
    },
  });
}

async function countAlready(limit: Parameters<typeof countAttempt>[0], times: number) {
  for (let i = 0; i < times; i++) await countAttempt(limit);
}

describe("C5: attempt limits", () => {
  beforeEach(async () => {
    // Windows follow the clock: mid-minute, a test never straddles two of them.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-01T12:00:30Z"));
    await resetDb();
  });
  afterEach(() => vi.useRealTimers());

  it("answers the tenth failed login in a minute with 429, whatever X-Forwarded-For the client sends", async () => {
    await userWithPassword("u@test");
    // The client writes the left part; the proxy appends the address it really sees.
    for (let i = 1; i <= 9; i++) {
      expect((await tryLogin("u@test", `10.0.0.${i}, 203.0.113.9`)).status).toBe(401);
    }
    const res = await tryLogin("u@test", "10.0.0.10, 203.0.113.9");
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("Retry-After"))).toBe(30);
    // Blocked means blocked: the right password waits too.
    expect((await tryLogin("u@test", "10.0.0.11, 203.0.113.9", "right-password")).status).toBe(429);
  });

  it("limits one IP across accounts, without locking the account out elsewhere", async () => {
    for (let i = 1; i <= 9; i++) {
      expect((await tryLogin(`u${i}@test`, "198.51.100.1")).status).toBe(401);
    }
    expect((await tryLogin("u1@test", "198.51.100.1")).status).toBe(429);
    expect((await tryLogin("u1@test", "198.51.100.2")).status).toBe(401);
  });

  it("caps one account at 100 attempts a minute across IPs", async () => {
    await countAlready({ key: "login:u@test", max: 100, windowSeconds: 60 }, 98);
    expect((await tryLogin("u@test", "192.0.2.10")).status).toBe(401);
    expect((await tryLogin(" U@test", "192.0.2.11")).status).toBe(429);
  });

  it("caps 2FA codes at 50 a day", async () => {
    const user = await userWithPassword("u@test", true);
    await countAlready({ key: `2fa-day:${user.id}`, max: 50, windowSeconds: 86_400 }, 48);
    expect((await tryLogin("u@test", "192.0.2.20", "right-password", "000000")).status).toBe(401);
    const res = await tryLogin("u@test", "192.0.2.21", "right-password", "000000");
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("Retry-After"))).toBe(12 * 3600 - 30);
  });

  it("gives the attempt back when the password is right, so a team behind one IP can log in", async () => {
    await userWithPassword("a@test");
    await userWithPassword("b@test", true);
    for (let i = 0; i < 15; i++) {
      expect((await tryLogin("a@test", "198.51.100.7", "right-password")).status).toBe(200);
      // First step of a 2FA login: right password, code asked next.
      expect((await tryLogin("b@test", "198.51.100.7", "right-password")).status).toBe(403);
    }
  });

  it("lets many people download a protected file, and stops guesses without locking the others out", async () => {
    await prisma.folders.create({ data: { id: "f", name: "f" } });
    await prisma.files.create({
      data: {
        id: "doc", folder_id: "f", filename: "doc.pdf", content_type: "application/pdf", size: 1,
        expires_at: new Date(Date.now() + 3_600_000), scanned_at: new Date(), password_hash: await bcrypt.hash("pw", 4),
      },
    });
    const download = (password: string, ip = "198.51.100.8") => validateDownload(
      jsonRequest("/api/download/f?fileId=doc", { password }, { headers: { "X-Forwarded-For": ip } }),
      { params: Promise.resolve({ id: "f" }) },
    );
    for (let i = 0; i < 15; i++) expect((await download("pw")).status).toBe(200);
    for (let i = 0; i < 9; i++) expect((await download("nope")).status).toBe(401);
    expect((await download("nope")).status).toBe(429);
    // Another recipient, elsewhere, still gets the file.
    expect((await download("pw", "198.51.100.9")).status).toBe(200);
  });

  it("caps guesses on one file at 100 a minute across IPs", async () => {
    await countAlready({ key: "file:doc", max: 100, windowSeconds: 60 }, 99);
    await prisma.folders.create({ data: { id: "f", name: "f" } });
    await prisma.files.create({
      data: {
        id: "doc", folder_id: "f", filename: "doc.pdf", content_type: "application/pdf", size: 1,
        expires_at: new Date(Date.now() + 3_600_000), scanned_at: new Date(), password_hash: await bcrypt.hash("pw", 4),
      },
    });
    const res = await validateDownload(
      jsonRequest("/api/download/f?fileId=doc", { password: "nope" }, { headers: { "X-Forwarded-For": "192.0.2.30" } }),
      { params: Promise.resolve({ id: "f" }) },
    );
    expect(res.status).toBe(429);
  });

  it("takes as long for an unknown e-mail as for a wrong password", async () => {
    const start = performance.now();
    expect((await tryLogin("ghost@test", "192.0.2.1")).status).toBe(401);
    // A cost-12 bcrypt comparison; a bare lookup returns in a few ms.
    expect(performance.now() - start).toBeGreaterThan(50);
  });

  it("starts counting again once the minute is over", async () => {
    for (let i = 0; i < 10; i++) await tryLogin("u@test", "192.0.2.2");
    expect((await tryLogin("u@test", "192.0.2.2")).status).toBe(429);
    vi.setSystemTime(Date.now() + 60_000);
    expect((await tryLogin("u@test", "192.0.2.2")).status).toBe(401);
  });

  it("limits password guesses on a secret", async () => {
    await prisma.secrets.create({
      data: { id: "s1", content: "x", max_views: 1, expires_at: new Date(Date.now() + 60_000), password_hash: await bcrypt.hash("pw", 4) },
    });
    const read = (password: string, ip: string) =>
      getSecret(jsonRequest("/api/secret/get", { secretId: "s1", password }, { headers: { "X-Forwarded-For": ip } }));
    for (let i = 0; i < 9; i++) expect((await read("nope", "198.51.100.10")).status).toBe(401);
    expect((await read("nope", "198.51.100.10")).status).toBe(429);
    expect(await (await read("pw", "198.51.100.11")).json()).toEqual({ content: "x" });
  });

  it("reads the IP the proxy appended, not the ones the client sent", () => {
    const ip = (xff?: string) => clientIp(new Request("http://localhost", { headers: xff ? { "X-Forwarded-For": xff } : {} }));
    expect(ip("6.6.6.6, 203.0.113.7")).toBe("203.0.113.7");
    expect(ip("203.0.113.7")).toBe("203.0.113.7");
    expect(ip()).toBe("unknown");
  });
});
