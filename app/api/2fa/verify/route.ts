import { verifyTwoFactorToken } from "@/lib/2fa";
import { getSession } from "@/lib/auth";
import prisma from "@/lib/prisma";
import { countAttempt } from "@/lib/rate-limit";

// Enables 2FA only after the user proves the authenticator app holds the pending secret.
export async function POST(request: Request) {
  try {
    const session = await getSession();
    if (!session?.user) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
    }

    const { token } = await request.json().catch(() => ({}));
    if (typeof token !== "string" || !token) {
      return new Response(JSON.stringify({ error: "Code is required" }), { status: 400 });
    }

    const user = await prisma.users.findUnique({
      where: { id: session.user.id },
      select: { twoFactorEnabled: true, twoFactorSecret: true },
    });
    if (user?.twoFactorEnabled) {
      return new Response(JSON.stringify({ error: "2FA is already enabled" }), { status: 409 });
    }
    if (!user?.twoFactorSecret) {
      return new Response(JSON.stringify({ error: "No pending 2FA setup" }), { status: 400 });
    }
    const attempt = await countAttempt(`2fa:${session.user.id}`);
    if (attempt.blocked) return attempt.blocked;
    if (!(await verifyTwoFactorToken(token, user.twoFactorSecret))) {
      return new Response(JSON.stringify({ error: "Invalid code" }), { status: 400 });
    }
    await attempt.succeeded();

    await prisma.users.update({
      where: { id: session.user.id },
      data: { twoFactorEnabled: true },
    });

    return new Response(JSON.stringify({ success: true }), { status: 200 });
  } catch (error) {
    console.error("Error verifying 2FA:", error);
    return new Response(JSON.stringify({ error: "Internal server error" }), { status: 500 });
  }
}
