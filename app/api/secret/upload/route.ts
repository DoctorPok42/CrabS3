import { getSession } from "@/lib/auth"
import prisma from "@/lib/prisma"
import bcrypt from "bcrypt"
import { encrypt } from "@/lib/crypto"
import { log } from "@/services/log.service"
import { LogAction, LogLevel } from "@/types/log.types"
import { getIp } from "@/lib/ip"
import { checkMaintenance, checkPasswordStrength } from "@/lib/upload-policy"
import { Settings } from "@/services/settings.service"

export async function POST(request: Request) {
  const { content, expiresAt, maxViews, password } = await request.json()

  try {
    const session = await getSession()
    if (!session) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 })
    }

    await log({
      level: LogLevel.DEBUG,
      action: LogAction.UPLOAD,
      message: "Secret creation request",
      userId: session.user.id,
      meta: { maxViews, hasPassword: !!password }
    })

    if (!content || typeof content !== "string") {
      return new Response(JSON.stringify({ error: "Content is required and must be a string." }), { status: 400 })
    }

    const maintenance = await checkMaintenance(session.user.isAdmin)
    if (!maintenance.ok) {
      return new Response(JSON.stringify({ error: maintenance.error }), { status: maintenance.status ?? 503 })
    }

    const passwordCheck = await checkPasswordStrength(password)
    if (!passwordCheck.ok) {
      return new Response(JSON.stringify({ error: passwordCheck.error }), { status: passwordCheck.status ?? 400 })
    }

    const viewsCap = await Settings.secretMaxViews() // 0 = unlimited
    const requestedViews = Number.parseInt(String(maxViews ?? (viewsCap || 1)))
    const views = Number.isFinite(requestedViews) ? Math.max(requestedViews, 1) : (viewsCap || 1)
    // max_views is an INT4 column.
    const effectiveMaxViews = Math.min(views, viewsCap > 0 ? viewsCap : 2147483647)

    const id = crypto.randomUUID()

    const secret = await prisma.secrets.create({
      data: {
        id,
        content: encrypt(content),
        expires_at: new Date(expiresAt),
        created_at: new Date(),
        max_views: effectiveMaxViews,
        view_count: 0,
        user_id: session?.user.id,
        password_hash: password ? await bcrypt.hash(password, 12) : null,
      }
    })

    if (!secret) {
      await log({
        level: LogLevel.ERROR,
        action: LogAction.UPLOAD,
        message: "Failed to create secret: database returned null",
        userId: session.user.id,
        meta: { expiresAt, maxViews }
      })
      return new Response(JSON.stringify({ error: "Failed to create secret." }), { status: 500 })
    }

    await log({
      action: LogAction.UPLOAD,
      message: "Secret created",
      userId: session.user.id,
      meta: { secretId: secret.id, expiresAt, maxViews: effectiveMaxViews, requestedViews: maxViews, hasPassword: !!password, ip: getIp(request) },
    })

    return new Response(JSON.stringify({ id: secret.id }), { status: 201 })
  } catch (error) {
    const session = await getSession()
    await log({
      level: LogLevel.ERROR,
      action: LogAction.UPLOAD,
      message: "Failed to create secret: invalid request",
      userId: session?.user.id,
      meta: { error: error instanceof Error ? error.message : String(error) }
    })
    return new Response(JSON.stringify({ error: "Invalid request body.", details: error }), { status: 400 })
  }
}
