import prisma from "@/lib/prisma";

/**
 * Creates the folder owned by userId, or confirms userId already owns it.
 * Returns false when the folder belongs to someone else (or to no one): the caller must refuse.
 */
export async function claimFolder(folderId: string, userId: number, name?: string): Promise<boolean> {
  const folder = await prisma.folders
    .upsert({
      where: { id: folderId },
      update: {},
      create: { id: folderId, name: name ?? "", user_id: userId },
      select: { user_id: true },
    })
    .catch((error) => {
      // Concurrent create of the same id: read the winner.
      if (error.code !== "P2002") throw error;
      return prisma.folders.findUnique({ where: { id: folderId }, select: { user_id: true } });
    });

  if (folder?.user_id !== userId) return false;
  if (name !== undefined) {
    await prisma.folders.update({ where: { id: folderId }, data: { name } });
  }
  return true;
}
