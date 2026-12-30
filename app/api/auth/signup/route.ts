import prisma from "@/lib/prisma";
import { hashPassword, createSession } from "@/lib/auth";
import { log } from "@/services/log.service";
import { LogAction } from "@/types/log.types";
import { clientIp, getIp } from "@/lib/ip";
import { hashToken } from "@/lib/crypto";
import { countAttempt } from "@/lib/rate-limit";
import { Settings } from "@/services/settings.service";

export async function POST(request: Request) {
  const { token, name, password } = await request.json();

  if (typeof token !== "string" || !token || !name || !password) {
    return Response.json({ error: "Missing fields" }, { status: 400 });
  }

  const attempt = await countAttempt(`invite-ip:${clientIp(request)}`);
  if (attempt.blocked) return attempt.blocked;

  const invitation = await prisma.invitation.findUnique({ where: { token: hashToken(token) } });

  if (!invitation) {
    return Response.json({ error: "Invalid invitation" }, { status: 400 });
  }
  await attempt.succeeded(); // A real token, even a used or expired one, is not a guess.
  if (invitation.usedAt) {
    return Response.json({ error: "Invitation already used" }, { status: 400 });
  }
  if (invitation.expires_at < new Date()) {
    return Response.json({ error: "Invitation expired" }, { status: 400 });
  }

  const passwordHash = await hashPassword(password);

  const defaultQuota = await Settings.defaultUserQuota();

  const user = await prisma.users.create({
    data: { email: invitation.email, name, passwordHash, isAdmin: false, ...(defaultQuota !== null ? { quota: BigInt(defaultQuota) } : {}) },
  });

  await prisma.invitation.update({
    where: { id: invitation.id },
    data: { usedAt: new Date() },
  });

  await createSession(user.id, invitation.email, false);

  await log({
    action: LogAction.USER_CREATED,
    message: `User ${invitation.email} created an account`,
    userId: user.id,
    meta: { email: invitation.email, ip: getIp(request) },
  });

  return Response.json({ success: true });
}
