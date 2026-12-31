import { getSession } from "@/lib/auth";
import prisma from "@/lib/prisma";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    if (!session) {
      return new Response("Unauthorized", { status: 401 });
    }

    const { id } = await params;
    const type = new URL(request.url).searchParams.get("type");
    if (type !== "file" && type !== "folder") {
      return new Response("Invalid type. Must be 'file' or 'folder'.", { status: 400 });
    }

    // IPs and user agents are personal data: only the owner reads them. Anyone else gets the same 404 as an unknown id.
    const owned = type === "file"
      ? await prisma.files.findFirst({ where: { id, user_id: session.user.id }, select: { id: true } })
      : await prisma.folders.findFirst({ where: { id, user_id: session.user.id }, select: { id: true } });
    if (!owned) {
      return new Response("Report not found", { status: 404 });
    }

    const events = await prisma.download_events.findMany({
      where: type === "file" ? { file_id: id } : { folder_id: id },
      select: {
        folder: { select: { name: true } },
        folder_id: true,
        file_id: true,
        hash: true,
        ip: true,
        user_agent: true,
        created_at: true,
      },
      orderBy: { created_at: "desc" },
    });

    const report = events.map(({ folder, created_at, ...event }) => ({
      folder_name: folder?.name || null,
      ...event,
      downloaded_at: created_at,
    }));

    return new Response(JSON.stringify(report), { status: 200 });
  } catch (error) {
    console.error("Error fetching download report:", error);
    return new Response("Internal Server Error", { status: 500 });
  }
}
