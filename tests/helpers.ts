import prisma from "@/lib/prisma";

export async function resetDb() {
  // Background writes from routes can deadlock the TRUNCATE: retry.
  for (let attempt = 1; ; attempt++) {
    try {
      await prisma.$executeRawUnsafe(
        `TRUNCATE "files", "folders", "multipart_uploads", "secrets", "invites", "services", "users", "logs", "rate_limits" RESTART IDENTITY CASCADE`
      );
      return;
    } catch (error) {
      const deadlock = String(error).includes("40P01");
      if (!deadlock || attempt >= 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
    }
  }
}

export async function createUser(email: string) {
  return prisma.users.create({ data: { name: email, email, passwordHash: "x" } });
}

/** Shape read by the routes from getSession(). */
export function sessionFor(user: { id: number; email: string }, extra: Record<string, unknown> = {}) {
  return { id: `s-${user.id}`, user: { ...user, isAdmin: false }, ...extra };
}

export function jsonRequest(url: string, body: unknown, init: RequestInit = {}) {
  return new Request(`http://localhost${url}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(init.headers ?? {}) },
    body: JSON.stringify(body),
    ...init,
  });
}
