import prisma from "@/lib/prisma";
import { hashToken } from "@/lib/crypto";
import { clientIp } from "@/lib/ip";
import { countAttempt } from "@/lib/rate-limit";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const token = searchParams.get("token");

  if (!token) {
    return Response.json({ valid: false, error: "Token required" }, { status: 400 });
  }

  const attempt = await countAttempt(`invite-ip:${clientIp(request)}`);
  if (attempt.blocked) return attempt.blocked;

  const invitation = await prisma.invitation.findUnique({ where: { token: hashToken(token) } });

  if (!invitation) {
    return Response.json({ valid: false, error: "Invalid invitation" });
  }
  await attempt.succeeded(); // A real token, even a used or expired one, is not a guess.
  if (invitation.usedAt) {
    return Response.json({ valid: false, error: "Invitation already used" });
  }
  if (invitation.expires_at < new Date()) {
    return Response.json({ valid: false, error: "Invitation expired" });
  }

  return Response.json({ valid: true, email: invitation.email });
}
