import { clientIp, getIp } from "@/lib/ip";
import { hashToken } from "@/lib/crypto";
import { countAttempt } from "@/lib/rate-limit";
import prisma from "@/lib/prisma";
import { createTokenService } from "@/lib/service";
import { log } from "@/services/log.service";
import { LogAction, LogLevel } from "@/types/log.types";

export async function POST(request: Request) {
  try {
    const body = await request.json();
    // Reject non-strings: an object would become a Prisma filter (e.g. { startsWith: "1" }).
    if (typeof body?.code !== "string" || !body.code) {
      return new Response(JSON.stringify({ error: "Missing code" }), {
        status: 400,
      });
    }

    const attempt = await countAttempt(`join-ip:${clientIp(request)}`);
    if (attempt.blocked) return attempt.blocked;

    const findInvitation = await prisma.invites.findFirst({
      where: {
        code: hashToken(body.code),
      },
      include: {
        service: true
      }
    });
    if (!findInvitation) {
      return new Response(JSON.stringify({ error: "Invalid invitation code" }), {
        status: 400,
      });
    }
    await attempt.succeeded(); // A real code, even a used or expired one, is not a guess.

    if (findInvitation.expires_at && findInvitation.expires_at < new Date()) {
      (async () => {
        log({
          level: LogLevel.WARN,
          action: LogAction.SERVICE_INVITE_USED,
          message: `Invitation code has expired for service ${findInvitation.service.name}`,
          meta: {
            serviceId: findInvitation.service.id,
            invitationId: findInvitation.id,
            ip: getIp(request),
          },
        });
      })();

      return new Response(JSON.stringify({ error: "Invitation code has expired" }), {
        status: 400,
      });
    }

    if (findInvitation.uses >= findInvitation.max_uses) {
      (async () => {
        log({
          level: LogLevel.WARN,
          action: LogAction.SERVICE_INVITE_USED,
          message: `Invitation code has reached its maximum uses for service ${findInvitation.service.name}`,
          meta: {
            serviceId: findInvitation.service.id,
            invitationId: findInvitation.id,
            ip: getIp(request),
          },
        });
      })();

      return new Response(JSON.stringify({ error: "Invitation code has reached its maximum uses" }), {
        status: 400,
      });
    }

    // Conditional increment: two concurrent joins cannot both take the last use.
    const consumed = await prisma.invites.updateMany({
      where: {
        id: findInvitation.id,
        uses: { lt: findInvitation.max_uses },
        expires_at: { gt: new Date() },
      },
      data: {
        uses: { increment: 1 },
      },
    });
    if (consumed.count === 0) {
      return new Response(JSON.stringify({ error: "Invitation code has reached its maximum uses" }), {
        status: 400,
      });
    }

    const token = await createTokenService(findInvitation.service_id, findInvitation.service.name, undefined, true);
    if (!token) {
      return new Response(JSON.stringify({ error: "Failed to create token" }), {
        status: 500,
      });
    }

    (async () => {
      log({
        level: LogLevel.INFO,
        action: LogAction.SERVICE_INVITE_USED,
        message: `Invitation code used for service ${findInvitation.service.name}`,
        meta: {
          serviceId: findInvitation.service.id,
          invitationId: findInvitation.id,
          ip: getIp(request),
        },
      });
    })();

    return new Response(
      JSON.stringify({
        token,
        service: {
          uuid: findInvitation.service.uuid,
          name: findInvitation.service.name,
          image: findInvitation.service.image,
          status: findInvitation.service.status,
          quota: Number(findInvitation.service.quota),
        },
      }),
      {
        status: 200,
      }
    );
  } catch (error) {
    (async () => {
      log({
        level: LogLevel.ERROR,
        action: LogAction.SERVICE_INVITE_USED,
        message: `Failed to use invitation: ${error}`,
        meta: {
          ip: getIp(request),
        },
      });
    })();

    console.error(error);
    return new Response(JSON.stringify({ error: "Failed to join service" }), {
      status: 500,
    });
  }
}