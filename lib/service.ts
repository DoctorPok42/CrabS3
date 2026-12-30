import jsonwebtoken from "jsonwebtoken";
import prisma from "./prisma";
import { hashToken } from "./crypto";

export const createTokenService = async (id: number, name: string, maxDuration?: number, tokenOnly: boolean = false) => {
  try {
    const { token_version } = await prisma.services.findUniqueOrThrow({
      where: { id },
      select: { token_version: true },
    });
    const token = jsonwebtoken.sign(
      {
        id: id,
        name: name,
        v: token_version,
      },
      process.env["JWT_SECRET"] as string,
      {
        audience: "service",
        algorithm: "HS256",
        ...(maxDuration ? { expiresIn: maxDuration } : {}),
      }
    );

    if (tokenOnly) {
      return token;
    }

    const response = await prisma.services.update({
      where: {
        id,
      },
      data: {
        token: hashToken(token),
      },
      include: {
        files: true,
        secrets: true,
      }
    });

    return {
      id: response.id,
      uuid: response.uuid,
      name: response.name,
      token,
      created_at: response.created_at,
      quota: response.quota,
      files: response.files,
      secrets: response.secrets,
      status: response.status,
    };
  } catch (error) {
    console.error(error);
    throw new Error("Failed to create token");
  }
}

export const checkTokenService = async (token: string) => {
  try {
    if (!token) return null;

    const decoded = jsonwebtoken.verify(
      token,
      process.env["JWT_SECRET"] as string,
      {
        audience: "service",
      }
    ) as { id: string; name: string; v?: number };

    const service = await prisma.services.findUnique({
      where: { id: Number(decoded.id) },
      select: { token_version: true, status: true },
    });
    // Tokens issued before versioning carry no v: they count as version 0 until the first renewal.
    if (!service || service.status !== "ACTIVE" || (decoded.v ?? 0) !== service.token_version) {
      return null;
    }
    return decoded;
  } catch (error) {
    console.error(error);
    return null;
  }
}

export const getServiceByUUID = async (uuid: string) => {
  try {
    const service = await prisma.services.findUnique({
      where: {
        uuid,
      },
      select: {
        uuid: true,
        name: true,
        image: true,
        status: true,
        created_at: true,
        folder_id: true,
      }
    });
    return service;
  } catch (error) {
    console.error(error);
    return null;
  }
}

export const deleteService = async (id: number) => {
  try {
    const response = await prisma.services.delete({
      where: {
        id,
      },
    });
    return response;
  } catch (error) {
    console.error(error);
    return null;
  }
}
