// Reverse proxies in front of CrabS3 that append to X-Forwarded-For. Entries left of theirs come
// from the client, which can write anything there. Next.js does not expose the TCP peer address,
// but fills X-Forwarded-For with it when the request has none.
const trustedProxies = Math.max(1, Number(process.env.TRUSTED_PROXY_COUNT) || 1);

export function clientIp(request: Request): string {
  const hops = request.headers.get("x-forwarded-for")?.split(",").map(h => h.trim()).filter(Boolean) ?? [];
  return hops[Math.max(0, hops.length - trustedProxies)] || "unknown";
}

export function getIp(request: Request): string {
  return clientIp(request) + " | " + (request.headers.get("user-agent") || "unknown");
}
