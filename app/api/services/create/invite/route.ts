import { randomBytes } from "crypto";
import { getSession } from "@/lib/auth";
import { requireAdmin } from "@/lib/admin";
import { getIp } from "@/lib/ip";
import prisma from "@/lib/prisma";
import { hashToken } from "@/lib/crypto";
import { log } from "@/services/log.service";
import { LogAction, LogLevel } from "@/types/log.types";

export async function POST(request: Request) {
  try {
    const { session, error } = await requireAdmin();
    if (error) return error;

    const body = await request.json();
    if (!body?.serviceId) {
      return new Response(JSON.stringify({ error: "Missing serviceId or email" }), {
        status: 400,
      });
    }

    const service = await prisma.services.findUnique({
      where: { id: Number(body.serviceId) },
    });
    if (!service) {
      return new Response(JSON.stringify({ error: "Service not found" }), {
        status: 404,
      });
    }

    const code = randomBytes(16).toString("base64url"); // 128 bits
    const invitation = await prisma.invites.create({
      data: {
        service_id: service.id,
        max_uses: 1,
        expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // Expires in 7 days
        created_at: new Date(),
        code: hashToken(code),
        uses: 0,
      },
    });
    if (!invitation) {
      (async () => {
        log({
          level: LogLevel.ERROR,
          action: LogAction.SERVICE_INVITE_CREATED,
          message: `Failed to create invitation for service ${service.name}`,
          userId: session.user.id,
          meta: {
            serviceId: service.id,
            ip: getIp(request),
          },
        });
      })();

      return new Response(JSON.stringify({ error: "Failed to create invitation" }), {
        status: 500,
      });
    }

    (async () => {
      log({
        level: LogLevel.INFO,
        action: LogAction.SERVICE_INVITE_CREATED,
        message: `Invitation code created for service ${service.name}`,
        userId: session.user.id,
        meta: {
          serviceId: service.id,
          invitationId: invitation.id,
          ip: getIp(request),
        },
      });
    })();

    return new Response(JSON.stringify({ invitationCode: code }), {
      status: 201,
    });
  } catch (error) {
    (async () => {
      log({
        level: LogLevel.ERROR,
        action: LogAction.SERVICE_INVITE_CREATED,
        message: `Failed to create invitation: ${error}`,
        userId: (await getSession())?.user?.id,
        meta: {
          ip: getIp(request),
        },
      });
    })();

    console.error(error);
    return new Response(JSON.stringify({ error: "Failed to create invitation" }), {
      status: 500,
    });
  }
}
