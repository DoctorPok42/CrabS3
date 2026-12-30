import { generateTwoFactorSecret } from "@/lib/2fa";
import { getSession } from "@/lib/auth";
import prisma from "@/lib/prisma";
import { encrypt } from "@/lib/crypto";

// Stores a pending secret for the session's own account; 2fa/verify turns it on once a first code is valid.
export async function POST() {
  try {
    const session = await getSession();
    if (!session?.user) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
    }
    if (session.user.twoFactorEnabled) {
      return new Response(JSON.stringify({ error: '2FA is already enabled' }), { status: 409 });
    }

    const { secret, uri } = generateTwoFactorSecret(session.user.email);
    if (!secret || !uri) {
      return new Response(JSON.stringify({ error: 'Failed to generate 2FA secret' }), { status: 500 });
    }

    await prisma.users.update({
      where: { id: session.user.id },
      data: { twoFactorSecret: encrypt(secret) },
    });

    return new Response(JSON.stringify({ message: '2FA secret generated, confirm it with a code', secret, uri }), { status: 200 });
  } catch (error) {
    console.error('Error in 2FA creation route:', error);
    return new Response(JSON.stringify({ error: 'Internal Server Error' }), { status: 500 });
  }
}
