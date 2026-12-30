import prisma from "@/lib/prisma";
import bcrypt from "bcrypt";
import { decrypt } from "@/lib/crypto";
import { countAttempt, linkLimits } from "@/lib/rate-limit";
import { log } from "@/services/log.service";
import { LogAction, LogLevel } from "@/types/log.types";

export async function POST(request: Request) {
  const { secretId, password } = await request.json();

  if (!secretId || typeof secretId !== 'string') {
    return new Response(JSON.stringify({ error: 'Invalid input' }), { status: 400 });
  }

  await log({
    level: LogLevel.DEBUG,
    action: LogAction.UPLOAD,
    message: "Secret retrieval request",
    meta: { secretId, hasPassword: !!password }
  });

  try {
    const secret = await prisma.secrets.findUnique({
      where: { id: secretId },
    });
    if (!secret) {
      return new Response(JSON.stringify({ error: 'Secret not found' }), { status: 404 });
    }

    if (secret.expires_at! < new Date()) {
      return new Response(JSON.stringify({ error: 'Secret has expired' }), { status: 410 });
    }

    if (secret.view_count! > secret.max_views!) {
      return new Response(JSON.stringify({ error: 'Secret has been viewed too many times' }), { status: 410 });
    }

    if (secret.password_hash) {
      if (!password || typeof password !== 'string') {
        return new Response(JSON.stringify({ error: 'Password is required' }), { status: 400 });
      }
      const attempt = await countAttempt(...linkLimits(`secret:${secretId}`, request));
      if (attempt.blocked) return attempt.blocked;

      const isPasswordValid = await bcrypt.compare(password, secret.password_hash);
      if (!isPasswordValid) {
        return new Response(JSON.stringify({ error: 'Incorrect password' }), { status: 401 });
      }
      await attempt.succeeded();
    }

    // Before consuming the view: a decryption error must not destroy a secret nobody saw.
    const content = decrypt(secret.content);

    // Conditional increment: concurrent reads cannot exceed max_views.
    const consumed = await prisma.secrets.updateMany({
      where: { id: secretId, view_count: { lt: secret.max_views } },
      data: { view_count: { increment: 1 } },
    });
    if (consumed.count === 0) {
      return new Response(JSON.stringify({ error: 'Secret has been viewed too many times' }), { status: 410 });
    }

    await prisma.secrets.deleteMany({
      where: { id: secretId, view_count: { gte: secret.max_views } },
    });

    return new Response(JSON.stringify({ content }), { status: 200 });
  } catch (error) {
    console.error('Error retrieving secret:', error);
    await log({
      level: LogLevel.ERROR,
      action: LogAction.UPLOAD,
      message: 'Failed to retrieve secret',
      meta: { error: error instanceof Error ? error.message : String(error) }
    });
    return new Response(JSON.stringify({ error: 'Internal server error' }), { status: 500 });
  }
}
