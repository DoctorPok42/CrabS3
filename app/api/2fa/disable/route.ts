import { verifyTwoFactorToken } from "@/lib/2fa";
import { getSession, verifyPassword } from "@/lib/auth";
import prisma from "@/lib/prisma";
import { countAttempt } from "@/lib/rate-limit";

// POST with the password or a current 2FA code, so a link or a stolen session alone cannot turn 2FA off.
export async function POST(request: Request) {
  try {
    const session = await getSession();
    if (!session?.user) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
    }

    const { password, token } = await request.json().catch(() => ({}));
    const attempt = await countAttempt(`2fa:${session.user.id}`);
    if (attempt.blocked) return attempt.blocked;
    const user = await prisma.users.findUnique({
      where: { id: session.user.id },
      select: { passwordHash: true, twoFactorSecret: true },
    });
    const confirmed =
      (typeof password === "string" && password !== "" && !!user && await verifyPassword(password, user.passwordHash)) ||
      (typeof token === "string" && token !== "" && !!user?.twoFactorSecret && await verifyTwoFactorToken(token, user.twoFactorSecret));
    if (!confirmed) {
      return new Response(JSON.stringify({ error: "Password or 2FA code is incorrect" }), { status: 403 });
    }
    await attempt.succeeded();

    await prisma.users.update({
      where: { id: session.user.id },
      data: {
        twoFactorEnabled: false,
        twoFactorSecret: null
      }
    });

    return new Response(JSON.stringify({ success: true }), { status: 200 });
  } catch (error) {
    console.error("Error disabling 2FA:", error);
    return new Response(JSON.stringify({ error: "Internal server error" }), { status: 500 });
  }
}
