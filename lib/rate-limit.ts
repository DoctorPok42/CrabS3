import prisma from "@/lib/prisma";
import { clientIp } from "@/lib/ip";

const MAX_ATTEMPTS = 10;
const WINDOW_SECONDS = 60;

type Limit = string | { key: string; max: number; windowSeconds: number };

/**
 * For a password on a shared link (file, folder, secret): strict per IP, looser for the resource itself,
 * so someone holding the link cannot lock every other recipient out.
 */
export const linkLimits = (key: string, request: Request): Limit[] =>
  [`${key}@${clientIp(request)}`, { key, max: 100, windowSeconds: 60 }];

/**
 * Counts one attempt on each limit; a bare key (an account, a resource or an IP) allows MAX_ATTEMPTS per
 * WINDOW_SECONDS. `blocked` is the 429 to send once a limit is reached. Attempts count before the check,
 * so parallel guesses cannot all slip through; call `succeeded()` after a right answer to give the
 * attempt back, so legitimate use never piles up.
 */
export async function countAttempt(...limits: Limit[]) {
  const now = Date.now();
  const keys: string[] = [];
  let retryAfter = 0;
  for (const limit of limits) {
    const { key, max, windowSeconds } =
      typeof limit === "string" ? { key: limit, max: MAX_ATTEMPTS, windowSeconds: WINDOW_SECONDS } : limit;
    // One row per key and window: a new window starts at zero, the cron purges past ones.
    const window = Math.floor(now / (windowSeconds * 1000));
    const resetAt = (window + 1) * windowSeconds * 1000;
    const row = await prisma.rate_limits.upsert({
      where: { key: `${key}:${window}` },
      create: { key: `${key}:${window}`, count: 1, reset_at: new Date(resetAt) },
      update: { count: { increment: 1 } },
    });
    keys.push(row.key);
    if (row.count >= max) retryAfter = Math.max(retryAfter, Math.ceil((resetAt - now) / 1000));
  }
  return {
    blocked: retryAfter
      ? Response.json({ error: "Too many attempts, try again later" }, { status: 429, headers: { "Retry-After": String(retryAfter) } })
      : null,
    succeeded: () => prisma.rate_limits.updateMany({ where: { key: { in: keys } }, data: { count: { decrement: 1 } } }),
  };
}
