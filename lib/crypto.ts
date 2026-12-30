import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/** Sessions, access tokens, service tokens and invitations are stored and looked up by this hash. */
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export const ENCRYPTED_PREFIX = "enc:v1:";

function key() {
  const hex = process.env.ENCRYPTION_KEY ?? "";
  if (!/^[0-9a-f]{64}$/i.test(hex)) {
    throw new Error("ENCRYPTION_KEY must be 64 hex characters: openssl rand -hex 32");
  }
  return Buffer.from(hex, "hex");
}

/** AES-256-GCM, for what the server must read back: 2FA keys and secret contents. */
export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ENCRYPTED_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
}

export function decrypt(stored: string): string {
  // Rows from before encryption, until instrumentation.ts encrypts them at startup.
  if (!stored.startsWith(ENCRYPTED_PREFIX)) return stored;
  const buf = Buffer.from(stored.slice(ENCRYPTED_PREFIX.length), "base64");
  const decipher = createDecipheriv("aes-256-gcm", key(), buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8");
}
