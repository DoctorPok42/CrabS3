import { getSession } from "@/lib/auth";
import { getIp } from "@/lib/ip";
import prisma from "@/lib/prisma";
import { createTokenService } from "@/lib/service";
import { log } from "@/services/log.service";
import { LogAction, LogLevel } from "@/types/log.types";

export async function PUT(request: Request) {
  try {
    const session = await getSession();
    const body = await request.json();
    if (!body?.id || !session?.user?.id || !session?.user?.isAdmin) {
      return new Response(JSON.stringify({ error: "Missing id, status, or user ID" }), {
        status: 400,
      });
    }
    const { id, status, img, regenerateToken } = body;

    if (regenerateToken) {
      // Bumping the version revokes every token issued so far, invite-issued ones included.
      const service = await prisma.services.update({
        where: { id: Number(id) },
        data: { token_version: { increment: 1 } },
        select: { id: true, name: true },
      });
      const renewed = await createTokenService(service.id, service.name) as { token: string };

      (async () => {
        log({
          level: LogLevel.INFO,
          action: LogAction.UPDATE_SERVICE,
          message: `Service token renewed`,
          userId: session.user.id,
          meta: { serviceId: service.id, ip: getIp(request) },
        })
      })();

      return new Response(JSON.stringify({ token: renewed.token }), { status: 200 });
    }

    await prisma.services.update({
      where: { id: Number(id) },
      data: {
        ...(status ? { status } : {}),
        ...(img ? { image: img } : {})
      },
    });

    (async () => {
      log({
        level: LogLevel.INFO,
        action: LogAction.UPDATE_SERVICE,
        message: `Service status updated`,
        userId: session.user.id,
        meta: { serviceId: Number(id), status, ip: getIp(request) },
      })
    })();

    return new Response(JSON.stringify({ message: "Service status updated" }), {
      status: 200,
    });
  } catch (error) {
    console.error(error);
    return new Response(JSON.stringify({ error: "Internal Server Error" }), {
      status: 500,
    });
  }
}
