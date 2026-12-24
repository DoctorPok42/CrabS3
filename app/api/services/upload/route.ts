import prisma from "@/lib/prisma";
import { checkTokenService } from "@/lib/service";
import { log } from "@/services/log.service";
import { LogAction, LogLevel } from "@/types/log.types";
import { randomUUID } from "node:crypto";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { HOT_BUCKET, HOT_STORAGE_CLASS, s3Hot } from "@/services/s3.service";
import { getIp } from "@/lib/ip";
import { checkUploadPolicy, resolveUploadDefaults } from "@/lib/upload-policy";

export async function POST(request: Request) {
  try {
    const filename = decodeURIComponent(request.headers.get("X-Filename") || "").trim();
    const folderId = request.headers.get("X-Folder-Id") || randomUUID();
    const folderName = request.headers.get("X-Folder-Name")?.trim() || folderId;
    const fileSize = request.headers.get("X-File-Size");
    const contentType = request.headers.get("Content-Type") || "application/octet-stream";

    const token = request.headers.get("Authorization")?.replace("Bearer ", "");
    const verifiedToken = await checkTokenService(token || "");
    if (!verifiedToken) {
      (async () => {
        log({
          level: LogLevel.WARN,
          action: LogAction.SERVICE_UPLOAD,
          message: `Unauthorized upload attempt`,
          meta: { ip: getIp(request) }
        })
      })();

      return new Response("Unauthorized", { status: 401 });
    }

    if (!filename || !fileSize) {
      return new Response("No file or filename provided", { status: 400 });
    }
    if (!/^\d+$/.test(fileSize)) {
      return new Response("Invalid X-File-Size", { status: 400 });
    }

    const fileSizeBytes = BigInt(fileSize);

    const policy = await checkUploadPolicy({
      filename,
      size: fileSizeBytes,
      folderId,
    });

    if (!policy.ok) {
      (async () => {
        log({
          level: LogLevel.WARN,
          action: LogAction.SERVICE_UPLOAD,
          message: `Upload rejected: ${policy.error}`,
          userId: Number.parseInt(verifiedToken.id),
          meta: { filename, folderId, size: fileSize, status: policy.status, ip: getIp(request) },
        });
      })();

      return new Response(policy.error, { status: policy.status ?? 400 });
    }

    const service = await prisma.services.findUnique({
      where: { id: Number.parseInt(verifiedToken.id) },
      select: { quota: true, id: true },
    });
    if (!service) {
      return new Response("Service not found", { status: 404 });
    }

    // A service may only write to a new folder or to one holding nothing but its own files.
    const foreignFolder = await prisma.folders.findFirst({
      where: {
        id: folderId,
        OR: [
          { user_id: { not: null } },
          { files: { some: { OR: [{ service_id: null }, { service_id: { not: service.id } }] } } },
          { services: { some: { id: { not: service.id } } } }, // another service's main folder, even empty
        ],
      },
      select: { id: true },
    });
    if (foreignFolder) {
      return new Response("Folder not found or unauthorized", { status: 403 });
    }

    await prisma.folders.upsert({
      where: { id: folderId },
      update: {},
      create: { id: folderId, name: folderName },
    });

    const serviceFiles = await prisma.files.aggregate({
      where: { service_id: Number.parseInt(verifiedToken.id) },
      _sum: { size: true },
    });

    const currentUsage = serviceFiles._sum.size || BigInt(0);
    const totalUsage = currentUsage + fileSizeBytes;

    if (service?.quota !== BigInt(-1) && totalUsage > service.quota) {
      const quotaGB = Number(service?.quota) / (1024 * 1024 * 1024);
      const usedGB = Number(currentUsage) / (1024 * 1024 * 1024);
      const fileGB = Number(fileSizeBytes) / (1024 * 1024 * 1024);
      (async () => {
        log({
          level: LogLevel.WARN,
          action: LogAction.SERVICE_UPLOAD,
          message: `Service ${verifiedToken.id} exceeded quota. Used: ${usedGB.toFixed(2)} GB, Quota: ${quotaGB.toFixed(2)} GB, File Size: ${fileGB.toFixed(2)} GB`,
          userId: Number.parseInt(verifiedToken.id),
          meta: { ip: getIp(request) }
        });
      })();

      return new Response(
        `Exceeded quota. You have used ${usedGB.toFixed(2)} GB / ${quotaGB.toFixed(2)} GB. This file is ${fileGB.toFixed(2)} GB.`,
        { status: 413 }
      );
    }

    const fileId = randomUUID();
    const defaults = await resolveUploadDefaults({
      expireAfter: request.headers.get("X-Expire-After"),
      maxDownloads: request.headers.get("X-Max-Downloads"),
    });

    const url = await getSignedUrl(
      s3Hot,
      new PutObjectCommand({
        Bucket: HOT_BUCKET,
        Key: `${folderId}/${fileId}`,
        StorageClass: HOT_STORAGE_CLASS,
        // Signed into the URL: storage rejects a body of any other size, so the quota check above holds.
        ContentLength: Number(fileSizeBytes),
      }), {
      expiresIn: 3600,
    }
    );

    await prisma.files.create({
      data: {
        id: fileId,
        folder_id: folderId,
        filename: filename,
        size: fileSizeBytes,
        service_id: Number.parseInt(verifiedToken.id),
        type: "SERVICE",
        content_type: contentType,
        download_count: 0,
        max_downloads: defaults.maxDownloads,
        expires_at: defaults.expiresAt,
      },
    });

    (async () => {
      log({
        level: LogLevel.INFO,
        action: LogAction.SERVICE_UPLOAD,
        message: `Uploading file(s): ${filename}`,
        userId: Number.parseInt(verifiedToken.id),
      });
    })();

    return new Response(
      JSON.stringify({
        url,
        fileId,
        folderId,
      }),
      { status: 200 }
    );
  } catch (error) {
    (async () => {
      log({
        level: LogLevel.ERROR,
        action: LogAction.SERVICE_UPLOAD,
        message: `Failed to upload file: ${error}`,
        meta: { ip: getIp(request) }
      })
    })();

    console.error(error);
    return new Response("Internal Server Error", { status: 500 });
  }
}
