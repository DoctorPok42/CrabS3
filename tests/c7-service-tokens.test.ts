import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import prisma from "@/lib/prisma";
import { createUser, jsonRequest, resetDb, sessionFor } from "./helpers";

const getSession = vi.fn();
vi.mock("@/lib/auth", () => ({ getSession: () => getSession() }));
vi.mock("@/services/s3.service", async () => {
  const { S3Client } = await import("@aws-sdk/client-s3");
  return {
    HOT_BUCKET: "hot",
    HOT_STORAGE_CLASS: "STANDARD",
    s3Hot: new S3Client({ region: "us-east-1", endpoint: "http://s3.test", forcePathStyle: true, credentials: { accessKeyId: "a", secretAccessKey: "b" } }),
  };
});

const { createTokenService, checkTokenService } = await import("@/lib/service");
const { PUT: update } = await import("@/app/api/services/update/route");
const { POST: serviceUpload } = await import("@/app/api/services/upload/route");
const { proxy, config } = await import("@/proxy");

async function newService(name = "svc") {
  const created = await prisma.services.create({ data: { name, token: `placeholder-${name}` } });
  const { token } = (await createTokenService(created.id, name)) as { token: string };
  return { id: created.id, token };
}

function uploadRequest(token: string, headers: Record<string, string>) {
  return new Request("http://localhost/api/services/upload", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "X-Filename": "a.bin", "X-File-Size": "100", ...headers },
  });
}

describe("C7: service tokens", () => {
  beforeEach(resetDb);

  it("renewing a token cuts the old one immediately", async () => {
    const { id, token: oldToken } = await newService();
    expect(await checkTokenService(oldToken)).not.toBeNull();

    const admin = await createUser("admin@test");
    getSession.mockResolvedValue(sessionFor(admin, { user: { ...admin, isAdmin: true } }));
    const res = await update(jsonRequest("/api/services/update", { id, regenerateToken: true }, { method: "PUT" }));
    expect(res.status).toBe(200);
    const { token: newToken } = await res.json();

    expect(await checkTokenService(oldToken)).toBeNull();
    expect(await checkTokenService(newToken)).not.toBeNull();
  });

  it("refuses the token of a suspended service (download included)", async () => {
    const { id, token } = await newService();
    await prisma.services.update({ where: { id }, data: { status: "SUSPENDED" } });
    expect(await checkTokenService(token)).toBeNull();
  });

  it("refuses a service upload into a user's or another service's folder", async () => {
    const user = await createUser("u@test");
    await prisma.folders.create({ data: { id: "user-folder", name: "", user_id: user.id } });
    const other = await newService("other");
    await prisma.folders.create({ data: { id: "other-folder", name: "" } });
    await prisma.files.create({
      data: { id: "of", folder_id: "other-folder", filename: "x", content_type: "x", size: 1, service_id: other.id },
    });
    await prisma.folders.create({ data: { id: "other-main", name: "" } });
    await prisma.services.update({ where: { id: other.id }, data: { folder_id: "other-main" } });
    const { token } = await newService();

    expect((await serviceUpload(uploadRequest(token, { "X-Folder-Id": "user-folder" }))).status).toBe(403);
    expect((await serviceUpload(uploadRequest(token, { "X-Folder-Id": "other-main" }))).status).toBe(403);
    expect((await serviceUpload(uploadRequest(token, { "X-Folder-Id": "other-folder" }))).status).toBe(403);
    expect((await serviceUpload(uploadRequest(token, { "X-Folder-Id": "fresh" }))).status).toBe(200);
  });

  it("binds the upload URL to the declared size, which counts against the quota", async () => {
    const { token } = await newService();
    expect((await serviceUpload(uploadRequest(token, { "X-File-Size": "-5" }))).status).toBe(400);
    expect((await serviceUpload(uploadRequest(token, { "X-File-Size": "0" }))).status).toBe(200);

    const res = await serviceUpload(uploadRequest(token, {}));
    const { url } = await res.json();
    expect(new URL(url).searchParams.get("X-Amz-SignedHeaders")).toContain("content-length");
  });

  it("puts upload routes behind the proxy scope check, except the chunk route", async () => {
    const matches = (url: string) => unstable_doesMiddlewareMatch({ config, url });
    expect(matches("/api/upload/multipart/start")).toBe(true);
    expect(matches("/api/upload/dedupe-check")).toBe(true);
    expect(matches("/api/upload/multipart/part")).toBe(false);

    getSession.mockResolvedValue({ id: "t", isHeaderToken: true, scopes: ["READ"] });
    const res = await proxy(new NextRequest("http://localhost/api/upload/multipart/start", { method: "POST" }));
    expect(res.status).toBe(403);
  });
});
