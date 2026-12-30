// Runs once when the server starts: encrypts 2FA keys and secrets stored in plain text before C6.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { default: prisma } = await import("@/lib/prisma");
    const { encrypt, ENCRYPTED_PREFIX } = await import("@/lib/crypto");
    try {
      encrypt(""); // Throws now, in the startup log, if ENCRYPTION_KEY is missing or malformed.
      const users = await prisma.users.findMany({
        where: { twoFactorSecret: { not: null }, NOT: { twoFactorSecret: { startsWith: ENCRYPTED_PREFIX } } },
        select: { id: true, twoFactorSecret: true },
      });
      for (const { id, twoFactorSecret } of users) {
        // Matching the value read: a second instance starting at the same time cannot encrypt twice.
        await prisma.users.updateMany({ where: { id, twoFactorSecret }, data: { twoFactorSecret: encrypt(twoFactorSecret!) } });
      }
      const secrets = await prisma.secrets.findMany({
        where: { NOT: { content: { startsWith: ENCRYPTED_PREFIX } } },
        select: { id: true, content: true },
      });
      for (const { id, content } of secrets) {
        await prisma.secrets.updateMany({ where: { id, content }, data: { content: encrypt(content) } });
      }
      if (users.length || secrets.length) {
        console.log(`Encrypted ${users.length} 2FA key(s) and ${secrets.length} secret(s) stored in plain text`);
      }
    } catch (error) {
      console.error("Encryption of 2FA keys and secrets is not working:", error);
    }
  }
}
