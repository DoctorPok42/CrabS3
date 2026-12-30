import prisma from "@/lib/prisma";
import { cookies, headers } from "next/headers";
import bcrypt from "bcrypt";
import { Settings } from "@/services/settings.service";
import { hashToken } from "@/lib/crypto";

export async function hashPassword(password: string) {
  return bcrypt.hash(password, 12);
}

export async function verifyPassword(password: string, hash: string) {
  return bcrypt.compare(password, hash);
}

export async function createSession(
  userId: number,
  email: string,
  isAdmin: boolean,
  sessionExpiresAt?: Date,
) {
  const expiresAtSetting = await Settings.sessionDurationHours() * 60 * 60 * 1000;
  const expiresAt = sessionExpiresAt
    ?? new Date(Date.now() + (expiresAtSetting || 48 * 60 * 60 * 1000));

  const token = crypto.randomUUID();
  const session = await prisma.session.create({
    data: { userId, token: hashToken(token), expires_at: expiresAt, email, isAdmin },
  });

  const secureCookie = process.env.COOKIE_SECURE
    ? process.env.COOKIE_SECURE === "true"
    : process.env.NODE_ENV === "production";

  const cookieStore = await cookies();
  cookieStore.set("session", token, {
    httpOnly: true,
    secure: secureCookie,
    sameSite: "lax",
    expires: expiresAt,
    path: "/",
  });

  return session;
}

export async function getSession() {
  const cookieStore = await cookies();
  const headersList = await headers()
  const token = cookieStore?.get("session")?.value || null;
  const headerToken = headersList.get("Authorization")?.replace("Bearer ", "") || null;
  if (!token && !headerToken) return null;

  if (!token && headerToken) {
    const tokenHash = hashToken(headerToken);
    return await prisma.user_access_tokens.findUnique({
      where: { token: tokenHash },
      include: { user: true },
    }).then(async (session: any) => {
      if (!session?.user || session.expires_at < new Date()) {
        if (session) {
          await prisma.user_access_tokens.delete({ where: { token: tokenHash } });
        }
        return null;
      }

      (async () => {
        await prisma.user_access_tokens.update({
          where: { token: tokenHash },
          data: { last_used_at: new Date() },
        });
      })();

      session.isHeaderToken = true;
      return session;
    });
  }

  if (!token)
    return null;

  const session = await prisma.session.findUnique({
    where: { token: hashToken(token) },
    include: { user: true },
  })

  if (!session?.user || session.expires_at < new Date()) {
    if (session) {
      await prisma.session.delete({ where: { token: session.token } });
    }

    const secureCookie = process.env.COOKIE_SECURE
      ? process.env.COOKIE_SECURE === "true"
      : process.env.NODE_ENV === "production";

    cookieStore.set("session", "", {
      httpOnly: true,
      secure: secureCookie,
      sameSite: "lax",
      expires: new Date(0),
    });
    return null;
  }

  return session;
}

export async function deleteSession() {
  const cookieStore = await cookies();
  const token = cookieStore.get("session")?.value;
  if (token) {
    await prisma.session.deleteMany({ where: { token: hashToken(token) } });
    cookieStore.delete("session");
  }
}
