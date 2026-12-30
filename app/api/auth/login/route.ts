import prisma from "@/lib/prisma";
import { verifyPassword, createSession } from "@/lib/auth";
import { log } from "@/services/log.service";
import { LogAction, LogLevel } from "@/types/log.types";
import { clientIp, getIp } from "@/lib/ip";
import { verifyTwoFactorToken } from "@/lib/2fa";
import { countAttempt } from "@/lib/rate-limit";

// Compared against when the e-mail is unknown, so the response takes as long as for a real account.
const DUMMY_HASH = "$2b$12$HYUgwDF52/kR2u3YcULzkeiNRn5d9XgM16uIJ6OY8WjmTEgo.0/q6";

export async function POST(request: Request) {
  const { email, password, twoFactorToken } = await request.json().catch(() => ({}));
  if (typeof email !== "string" || typeof password !== "string") {
    return Response.json({ error: "Invalid credentials" }, { status: 400 });
  }

  await log({
    level: LogLevel.DEBUG,
    action: LogAction.AUTH_LOGIN,
    message: "Login attempt",
    meta: { email, ip: getIp(request) }
  });

  const attempt = await countAttempt(
    `login-ip:${clientIp(request)}`,
    // Looser per account, so failures sent from elsewhere cannot lock its owner out.
    { key: `login:${email.trim().toLowerCase()}`, max: 100, windowSeconds: 60 },
  );
  if (attempt.blocked) return attempt.blocked;

  const user = await prisma.users.findUnique({
    where: { email },
    select: {
      id: true,
      email: true,
      passwordHash: true,
      isAdmin: true,
      twoFactorEnabled: true
    }
  });
  if (!user) {
    await verifyPassword(password, DUMMY_HASH);
    return Response.json({ error: "Invalid credentials" }, { status: 401 });
  }

  const valid = await verifyPassword(password, user.passwordHash);
  if (!valid) {
    await log({
      action: LogAction.AUTH_FAILED,
      level: LogLevel.WARN,
      message: "Invalid credentials",
      userId: user.id,
      meta: { email, ip: getIp(request) },
    });

    return Response.json({ error: "Invalid credentials" }, { status: 401 });
  }

  if (user.twoFactorEnabled && !twoFactorToken) {
    await attempt.succeeded(); // The password was right: only the code is left to check.
    return Response.json({ error: "2FA required", code: "2FA" }, { status: 403 });
  }

  if (user.twoFactorEnabled) {
    const secret = await prisma.users.findUnique({
      where: { email },
      select: { twoFactorSecret: true }
    });

    if (!secret?.twoFactorSecret) {
      return Response.json({ error: "2FA secret not found" }, { status: 500 });
    }
    // 10 codes a minute would still find one of a million within weeks: cap them per day too.
    const codeAttempt = await countAttempt({ key: `2fa-day:${user.id}`, max: 50, windowSeconds: 86_400 });
    if (codeAttempt.blocked) return codeAttempt.blocked;

    const verify = await verifyTwoFactorToken(twoFactorToken, secret?.twoFactorSecret || "");
    if (!verify) {
      await log({
        action: LogAction.AUTH_FAILED,
        level: LogLevel.WARN,
        message: "Invalid 2FA token",
        userId: user.id,
        meta: { email, ip: getIp(request) },
      });
      return Response.json({ error: "Invalid 2FA token" }, { status: 401 });
    }
    await codeAttempt.succeeded();
  }

  await attempt.succeeded();
  await createSession(user.id, user.email, user.isAdmin);

  await log({
    action: LogAction.AUTH_LOGIN,
    message: "User logged in",
    userId: user.id,
    meta: { email, twoFactorEnabled: user.twoFactorEnabled, ip: getIp(request) },
  });

  return Response.json({ success: true });
}
