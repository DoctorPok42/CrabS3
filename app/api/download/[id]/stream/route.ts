import { s3Hot, HOT_BUCKET } from "@/services/s3.service";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import prisma from "@/lib/prisma";
import bcrypt from "bcrypt";
import { countAttempt, linkLimits } from "@/lib/rate-limit";
import { sendDownloadNotificationEmail } from "@/services/mail.service";
import { ZipDeflate, Zip } from "fflate";
import { PassThrough, Readable } from "node:stream";
import { sendAllActiveCommunications } from "@/lib/webhook";
import { log } from "@/services/log.service";
import { LogAction, LogLevel } from "@/types/log.types";
import { getIp } from "@/lib/ip";
import { deleteStorageObjectIfUnreferenced, resolveStorageKey, type StorageKeyed } from "@/lib/storage-key";
import { Settings } from "@/services/settings.service";
import { checkMaintenance } from "@/lib/upload-policy";
import { getSession } from "@/lib/auth";
import { isDownloadLimitReached, isExpired } from "@/lib/files";

const getFileData = async (file: StorageKeyed) => {
  const key = resolveStorageKey(file);
  if (!key) return null;

  try {
    const url = await s3Hot.send(new GetObjectCommand({
      Bucket: HOT_BUCKET,
      Key: key,
    }));

    return url;
  } catch (err: any) {
    if (err?.name !== "NotFound" && err?.name !== "NoSuchKey") {
      throw err;
    }
  }

  return null;
};

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { searchParams } = new URL(request.url)
    const password = searchParams.get("password") || ""
    const folderId = (await params).id
    const fileId = searchParams.get("fileId")
    const allFiles = searchParams.get("allFiles") === "true";

    const viewer = await getSession().catch(() => null);
    const maintenance = await checkMaintenance(viewer?.user.isAdmin);
    if (!maintenance.ok) {
      return Response.json({ error: maintenance.error }, { status: maintenance.status ?? 503 });
    }

    (async () => {
      await log({
        level: LogLevel.DEBUG,
        action: LogAction.DOWNLOAD,
        message: "Download stream request started",
        meta: { folderId, fileId, allFiles, hasPassword: !!password }
      });
    })();

    // Multiple files as ZIP
    if (allFiles) {
      try {
        const folderFiles = await prisma.files.findMany({
          where: { folder_id: folderId },
          select: {
            id: true,
            folder_id: true,
            password_hash: true,
            filename: true,
            size: true,
            email_sender: true,
            email_recipient: true,
            max_downloads: true,
            download_count: true,
            expires_at: true,
            user_id: true,
            infected: true,
            scanned_at: true,
            storage_key: true
          },
        });

        if (folderFiles.length === 0) {
          return Response.json({ error: "No files found" }, { status: 404 });
        }

        // Same all-or-nothing rule as the validation route: one gone file refuses the archive.
        if (folderFiles.some(isExpired)) {
          return Response.json({ error: "One or more files have expired" }, { status: 410 });
        }
        if (folderFiles.some(isDownloadLimitReached)) {
          return Response.json({ error: "Download limit exceeded for one or more files" }, { status: 410 });
        }

        const attempt = password && folderFiles.some(f => f.password_hash) ? await countAttempt(...linkLimits(`folder:${folderId}`, request)) : null;
        if (attempt?.blocked) return attempt.blocked;

        // Each protected file needs its own password: one known password must not unlock the others.
        const files = [];
        for (const file of folderFiles) {
          if (!file.password_hash || (password && await bcrypt.compare(password, file.password_hash))) {
            files.push(file);
          }
        }

        if (files.length < folderFiles.length && !files.some(f => f.password_hash)) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }
        await attempt?.succeeded(); // Past the check above, the password opened at least one file.

        const passThrough = new PassThrough();
        const webStream = Readable.toWeb(passThrough) as ReadableStream<Uint8Array>;

        const response = new Response(webStream, {
          headers: {
            "Content-Type": `application/zip`,
            "Content-Disposition": `attachment; filename="${folderId}.zip"`,
          },
        });

        (async () => {
          const zip = new Zip((err, data, final) => {
            if (err) {
              passThrough.destroy(err);
              return;
            }
            passThrough.write(data);
            if (final) passThrough.end();
          });

          for (const file of files) {
            if (file.infected || !file.scanned_at) {
              await log({
                level: LogLevel.WARN,
                action: LogAction.DOWNLOAD,
                message: `Skipping file during ZIP creation — ${file.infected ? "infected" : "pending scan"}: ${file.filename}`,
                meta: { folderId, fileId: file.id, filename: file.filename, status: file.infected ? "infected" : "pending_scan" }
              });
              continue;
            }

            try {
              const fileData = await getFileData(file);
              if (fileData?.Body) {
                const deflate = new ZipDeflate(file.filename, { level: 9 });
                zip.add(deflate);

                const nodeStream = Readable.fromWeb(
                  await fileData.Body.transformToWebStream() as any
                );

                await new Promise<void>((resolve, reject) => {
                  nodeStream.on("data", (chunk: Buffer) => {
                    deflate.push(chunk);
                  });
                  nodeStream.on("end", () => {
                    deflate.push(new Uint8Array(0), true);
                    resolve();
                  });
                  nodeStream.on("error", reject);
                });
              }
            } catch (err) {
              console.error(`Error adding ${file.filename}:`, err);
              passThrough.destroy(err as Error);
              return;
            }
          }

          zip.end();

          for (const file of files) {
            await prisma.files.update({
              where: { id: file.id },
              data: { download_count: { increment: 1 } },
            }).catch(console.error);

            if (file.max_downloads && file.max_downloads - 1 <= 0) {
              await deleteStorageObjectIfUnreferenced(file).catch(() => { });
            }
          }

          if (files[0].email_sender) {
            await sendDownloadNotificationEmail(files[0].email_sender, folderId).catch(console.error);
          }

          if (files[0].user_id)
            await sendAllActiveCommunications(files[0].user_id, {
              content: "",
              embeds: [{
                title: "Folder downloaded",
                description: `Folder ${folderId} was downloaded.`,
              }],
              text: `Folder ${folderId} was downloaded.`,
              attachments: [
                {
                  contentType: "application/vnd.microsoft.card.adaptive",
                  contentUrl: null,
                  content: {
                    $schema: "https://adaptivecards.io/schemas/adaptive-card.json",
                    type: "AdaptiveCard",
                    version: "1.2",
                    body: [
                      {
                        type: "TextBlock",
                        text: `Folder ${folderId} was downloaded.`,
                      },
                      {
                        type: "TextBlock",
                        text: `Files ID: ${files.map((f) => `\`${f.id}\``).join("\n")}`,
                      },
                    ]
                  }
                }
              ],
              blocks: [
                {
                  type: "section",
                  text: {
                    type: "mrkdwn",
                    text: `*Folder ${folderId} was downloaded.*`,
                  },
                },
                {
                  type: "section",
                  fields: [
                    { type: "mrkdwn", text: `*Folder ID:*\n\`${folderId}\`` },
                    { type: "mrkdwn", text: `*File Count:*\n${files.length}` },
                  ],
                },
              ],
            }).catch(console.error);

          const hash = await bcrypt.hash(`${folderId}/${files.map(f => f.id).join(",")}`, 10);

          await prisma.download_events.createMany({
            data: files.map(file => ({
              file_id: file.id,
              folder_id: folderId,
              ip: getIp(request).split(" |")[0],
              user_agent: getIp(request).split("| ")[1] || "unknown",
              hash,
            })),
          }).catch(console.error);

          await log({
            action: LogAction.DOWNLOAD,
            message: `Folder ${folderId} downloaded with ${files.filter(f => !f.infected && f.scanned_at).length} files`,
            userId: files[0].user_id || undefined,
            meta: {
              folderId,
              fileCount: files.length,
              ip: getIp(request),
              date: new Date().toLocaleString("en-GB", { timeZone: "UTC", hour12: false }),
              ...files[0].email_recipient ? { recipient: files[0].email_recipient } : {},
              sender: files[0].email_sender || undefined,
            },
          });
        })();

        return response;
      } catch (error) {
        console.error(error);
        await log({
          level: LogLevel.ERROR,
          action: LogAction.DOWNLOAD,
          message: "Failed to download folder",
          meta: { error: error instanceof Error ? error.message : String(error), folderId }
        });
        return Response.json(
          { error: error instanceof Error ? error.message : "Internal Server Error" },
          { status: 500 }
        );
      }
    }


    // Single file
    if (!fileId) {
      return Response.json({ error: "File ID required" }, { status: 400 });
    }

    let file;
    try {
      file = await prisma.files.findUnique({
        where: { id: fileId },
        select: {
          folder_id: true,
          password_hash: true,
          filename: true,
          size: true,
          email_sender: true,
          email_recipient: true,
          max_downloads: true,
          download_count: true,
          expires_at: true,
          user_id: true,
          infected: true,
          scanned_at: true,
          storage_key: true
        },
      });

      if (!file) {
        return Response.json({ error: "File not found" }, { status: 404 });
      }

      if (file.folder_id !== folderId) {
        return Response.json({ error: "File not found" }, { status: 404 });
      }

      if (isExpired(file)) {
        return Response.json({ error: "File has expired" }, { status: 410 });
      }
      if (isDownloadLimitReached(file)) {
        return Response.json({ error: "Download limit exceeded" }, { status: 410 });
      }

      if (file.password_hash) {
        if (!password) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }
        const attempt = await countAttempt(...linkLimits(`file:${fileId}`, request));
        if (attempt.blocked) return attempt.blocked;

        const isPasswordValid = await bcrypt.compare(password, file.password_hash);
        if (!isPasswordValid) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }
        await attempt.succeeded();
      }

      if (file.infected) {
        (async () => {
          await log({
            level: LogLevel.WARN,
            action: LogAction.DOWNLOAD,
            message: `Download blocked — infected file: ${file.filename}`,
            meta: { folderId, fileId, ip: getIp(request) }
          });
        })();

        return Response.json(
          { error: "This file has been removed for security reasons." },
          { status: 410 }
        );
      }

      if (!file.scanned_at && !file.infected && (await Settings.clamavBlockUnscanned())) {
        (async () => {
          await log({
            level: LogLevel.WARN,
            action: LogAction.DOWNLOAD,
            message: "Download attempted before security scan completed",
            meta: { folderId, fileId, ip: getIp(request) }
          });
        })();

        return Response.json(
          { error: "File is pending security scan, please retry in a few seconds." },
          { status: 202 }
        );
      }
    } catch (error) {
      if (error instanceof Error && error.name === "NoSuchKey") {
        return Response.json({ error: "File not found" }, { status: 404 });
      }
      throw error;
    }

    const metadata: { filename?: string; contentType?: string; maxDownloads?: string; email_sender?: string, size?: string } = {
      filename: file.filename,
      contentType: "application/octet-stream",
      maxDownloads: file.max_downloads?.toString(),
      email_sender: file.email_sender || undefined,
      size: file.size?.toString() || undefined,
    };

    if (!metadata) {
      return Response.json({ error: "File metadata not found" }, { status: 404 });
    }

    const fileResponse = await getFileData({ id: fileId, folder_id: file.folder_id, storage_key: file.storage_key });

    if (!fileResponse) {
      return Response.json({ error: "File not found" }, { status: 404 });
    }

    if (metadata.maxDownloads) {
      const maxDownloads = Number.parseInt(metadata.maxDownloads);
      if (Number.isNaN(maxDownloads) || maxDownloads <= 0) {
        return Response.json({ error: "Invalid max downloads value" }, { status: 500 });
      }

      const newMaxDownloads = maxDownloads - 1;

      if (newMaxDownloads === 0) {
        await log({
          level: LogLevel.WARN,
          action: LogAction.DOWNLOAD,
          message: "File download limit reached, file will be deleted",
          userId: file.user_id || undefined,
          meta: { folderId, fileId, filename: metadata.filename }
        });
        await deleteStorageObjectIfUnreferenced({ id: fileId, folder_id: file.folder_id, storage_key: file.storage_key });
      }
    }

    await prisma.files.update({
      where: { id: fileId },
      data: {
        download_count: { increment: 1 },
      },
    }).catch(console.error);

    (async () => {
      try {
        if (metadata.email_sender)
          await sendDownloadNotificationEmail(metadata.email_sender || "", folderId);
        if (file.user_id)
          await sendAllActiveCommunications(file.user_id, {
            content: "",
            embeds: [{
              title: "Folder downloaded",
              description: `Folder **${folderId}** was downloaded.`,
            }],
            text: `Folder ${folderId} was downloaded.`,
            attachments: [
              {
                contentType: "application/vnd.microsoft.card.adaptive",
                contentUrl: null,
                content: {
                  $schema: "https://adaptivecards.io/schemas/adaptive-card.json",
                  type: "AdaptiveCard",
                  version: "1.2",
                  body: [
                    {
                      type: "TextBlock",
                      text: `Folder downloaded`,
                    },
                    {
                      type: "TextBlock",
                      text: `Folder ID: \`${folderId}\``,
                    },
                    {
                      type: "TextBlock",
                      text: `File ID: \`${fileId}\``,
                    },
                  ]
                }
              }
            ],
            blocks: [
              {
                type: "section",
                text: {
                  type: "mrkdwn",
                  text: `*Folder ${folderId} was downloaded.*`,
                },
              },
              {
                type: "section",
                fields: [
                  { type: "mrkdwn", text: `*Folder ID:*\n\`${folderId}\`` },
                  { type: "mrkdwn", text: `*File ID:*\n\`${fileId}\`` },
                ],
              },
            ],
            sections: [
              {
                activityTitle: "Folder downloaded",
                activitySubtitle: `Folder ${folderId} was downloaded.`,
                facts: [
                  { title: "Folder ID", value: `\`${folderId}\`` },
                  { title: "File ID", value: `\`${fileId}\`` },
                ],
              },
            ],
          }).catch(console.error);

        await prisma.download_events.create({
          data: {
            file_id: fileId,
            folder_id: folderId,
            ip: getIp(request).split(" |")[0],
            user_agent: getIp(request).split("| ")[1] || "unknown",
            hash: await bcrypt.hash(`${folderId}/${fileId}`, 10),
          }
        }).catch(console.error);

        await log({
          action: LogAction.DOWNLOAD,
          message: `Folder ${folderId} downloaded`,
          userId: file.user_id || undefined,
          meta: {
            folderId,
            fileId,
            ip: getIp(request),
            date: new Date().toLocaleString("en-GB", { timeZone: "UTC", hour12: false }),
            ...file.email_recipient ? { recipient: file.email_recipient } : {},
            sender: metadata.email_sender || undefined,
          },
        });
      } catch (error) {
        console.error("Post-download operations failed:", error);
        await log({
          level: LogLevel.ERROR,
          action: LogAction.DOWNLOAD,
          message: "Post-download operations failed",
          meta: { error: error instanceof Error ? error.message : String(error), folderId, fileId }
        });
      }
    })();

    return new Response(fileResponse.Body?.transformToWebStream(), {
      headers: {
        "Content-Type": metadata.contentType || "application/octet-stream",
        "Content-Disposition": `attachment; filename="${encodeURIComponent(metadata.filename || "download")}"`,
        ...(metadata.size && { "Content-Length": metadata.size }),
      },
    })
  } catch (error) {
    console.error(error);
    await log({
      level: LogLevel.ERROR,
      action: LogAction.DOWNLOAD,
      message: "Download operation failed",
      meta: { error: error instanceof Error ? error.message : String(error) }
    });
    return Response.json(
      { error: error instanceof Error ? error.message : "Internal Server Error" },
      { status: 500 }
    );
  }
}
