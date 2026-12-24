import { getSession } from "@/lib/auth";

/** Session of an admin account, or the 401/403 response to return. getSession() loads the user row, so isAdmin is current. */
export async function requireAdmin() {
  const session = await getSession();
  if (!session?.user) return { error: Response.json({ error: "Unauthorized" }, { status: 401 }) };
  if (!session.user.isAdmin) return { error: Response.json({ error: "Forbidden" }, { status: 403 }) };
  return { session };
}
