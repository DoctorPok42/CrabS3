import { beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcrypt";
import { generate } from "otplib";
import prisma from "@/lib/prisma";
import { decrypt, encrypt, ENCRYPTED_PREFIX, hashToken } from "@/lib/crypto";
import { jsonRequest, resetDb } from "./helpers";

// The real lib/auth, with the request's cookies and headers in memory.
const cookieJar = new Map<string, string>();
let authorization: string | null = null;
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (cookieJar.has(name) ? { value: cookieJar.get(name) } : undefined),
    set: (name: string, value: string) => void cookieJar.set(name, value),
    delete: (name: string) => void cookieJar.delete(name),
  }),
  headers: async () => new Headers(authorization ? { Authorization: authorization } : {}),
}));

const { createSession, getSession, deleteSession } = await import("@/lib/auth");
const accessTokens = await import("@/app/api/accessToken/route");
const { POST: uploadSecret } = await import("@/app/api/secret/upload/route");
const { POST: getSecret } = await import("@/app/api/secret/get/route");
const { POST: create2fa } = await import("@/app/api/2fa/create/route");
const { POST: verify2fa } = await import("@/app/api/2fa/verify/route");
const { POST: login } = await import("@/app/api/auth/login/route");
const { register } = await import("@/instrumentation");

async function loggedIn(email = "u@test") {
  const user = await prisma.users.create({ data: { name: email, email, passwordHash: await bcrypt.hash("right-password", 4) } });
  await createSession(user.id, user.email, false);
  return user;
}

describe("C6: hashed tokens, encrypted secrets", () => {
  beforeEach(async () => {
    await resetDb();
    cookieJar.clear();
    authorization = null;
  });

  it("keeps only the hash of the session cookie", async () => {
    const user = await loggedIn();
    const cookie = cookieJar.get("session")!;
    expect((await prisma.session.findFirstOrThrow()).token).toBe(hashToken(cookie));
    expect((await getSession())?.user.id).toBe(user.id);

    await deleteSession();
    expect(await prisma.session.count()).toBe(0);
  });

  it("shows an access token once and stores its hash", async () => {
    const user = await loggedIn();
    const res = await accessTokens.POST(jsonRequest("/api/accessToken", { name: "cli", scopes: ["READ"], expires_at: 7 }));
    expect(res.status).toBe(201);
    const { token } = (await res.json()).accessToken;
    expect((await prisma.user_access_tokens.findFirstOrThrow()).token).toBe(hashToken(token));

    cookieJar.clear();
    authorization = `Bearer ${token}`;
    expect(await getSession()).toMatchObject({ isHeaderToken: true, user: { id: user.id } });
    authorization = `Bearer ${hashToken(token)}`;
    expect(await getSession()).toBeNull();
  });

  it("hashes like the migration, so existing sessions stay valid", async () => {
    const [{ hash }] = await prisma.$queryRaw<{ hash: string }[]>`SELECT encode(sha256(convert_to(${"a-uuid-é"}, 'UTF8')), 'hex') AS hash`;
    expect(hash).toBe(hashToken("a-uuid-é"));
  });

  it("stores a secret encrypted and gives it back in clear", async () => {
    await loggedIn();
    const res = await uploadSecret(jsonRequest("/api/secret/upload", {
      content: "hunter2", maxViews: 1, expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }));
    const { id } = await res.json();
    const stored = (await prisma.secrets.findUniqueOrThrow({ where: { id } })).content;
    expect(stored.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    expect(stored).not.toContain("hunter2");

    expect(await (await getSecret(jsonRequest("/api/secret/get", { secretId: id }))).json()).toEqual({ content: "hunter2" });
  });

  it("stores the 2FA key encrypted and still logs in with a code", async () => {
    const user = await loggedIn();
    const { secret } = await (await create2fa()).json();
    const stored = (await prisma.users.findUniqueOrThrow({ where: { id: user.id } })).twoFactorSecret!;
    expect(stored.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    expect(decrypt(stored)).toBe(secret);

    expect((await verify2fa(jsonRequest("/api/2fa/verify", { token: await generate({ secret }) }))).status).toBe(200);
    const res = await login(jsonRequest("/api/auth/login", {
      email: user.email, password: "right-password", twoFactorToken: await generate({ secret }),
    }));
    expect(res.status).toBe(200);
  });

  it("encrypts plain-text rows at startup, once", async () => {
    const user = await prisma.users.create({ data: { name: "old", email: "old@test", passwordHash: "x", twoFactorSecret: "JBSWY3DPEHPK3PXP" } });
    await prisma.secrets.create({ data: { id: "old", content: "plain", max_views: 1, expires_at: new Date(Date.now() + 60_000) } });
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    await register();
    const read = async () => [
      (await prisma.users.findUniqueOrThrow({ where: { id: user.id } })).twoFactorSecret!,
      (await prisma.secrets.findUniqueOrThrow({ where: { id: "old" } })).content,
    ];
    const once = await read();
    expect(once.map(decrypt)).toEqual(["JBSWY3DPEHPK3PXP", "plain"]);
    expect(once.every(v => v.startsWith(ENCRYPTED_PREFIX))).toBe(true);
    await register();
    expect(await read()).toEqual(once);
    vi.unstubAllEnvs();
  });

  it("keeps a secret it cannot decrypt instead of consuming it", async () => {
    await prisma.secrets.create({ data: { id: "s", content: encrypt("kept"), max_views: 1, expires_at: new Date(Date.now() + 60_000) } });
    vi.stubEnv("ENCRYPTION_KEY", "1".repeat(64)); // the wrong key
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await getSecret(jsonRequest("/api/secret/get", { secretId: "s" }))).status).toBe(500);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    expect(await prisma.secrets.findUniqueOrThrow({ where: { id: "s" } })).toMatchObject({ view_count: 0 });
    expect(await (await getSecret(jsonRequest("/api/secret/get", { secretId: "s" }))).json()).toEqual({ content: "kept" });
  });

  it("reports a missing ENCRYPTION_KEY at startup", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("ENCRYPTION_KEY", "");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await register();
    expect(error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ message: expect.stringContaining("ENCRYPTION_KEY") }));
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("refuses a tampered ciphertext", () => {
    const bytes = Buffer.from(encrypt("x").slice(ENCRYPTED_PREFIX.length), "base64");
    bytes[bytes.length - 1] ^= 1;
    expect(() => decrypt(ENCRYPTED_PREFIX + bytes.toString("base64"))).toThrow();
  });
});
