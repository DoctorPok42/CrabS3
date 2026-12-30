# CrabS3 API for scripts and the CLI

How to send a file or a secret without the browser. This is the contract
[`crab`](https://github.com/DoctorPok42/crab) relies on; `tests/cli-contract.test.ts` keeps it honest.

## Auth

Create a personal access token in the web UI (scope `write`), then send it on every call:

```
Authorization: Bearer <token>
```

`GET /api/auth/me` returns `{ id, email, ... }`: use it to check a token.

## Send a file

```
1. dedupe-check   (optional)  same content already uploaded? done, skip to 5
2. start                      open the upload, get a token and a part size
3. part × N                   send the bytes
4. complete                   close the upload, set expiry / max downloads
5. finish                     notify and fire webhooks
→ link: <host>/file/<folderId>
```

Pick the `folderId` yourself (a fresh UUID). It is the share link, and every call needs it.

### 1. `POST /api/upload/dedupe-check`

```json
{ "hash": "<content hash>", "folderId": "<uuid>",
  "metadata": { "filename": "a.zip", "size": "1048576", "expireAfter": "7", "maxDownloads": "3" } }
```

→ `{ "duplicate": false }`, or `{ "duplicate": true, "fileId": "…" }` and you go straight to `finish`.

### 2. `POST /api/upload/multipart/start`

No body; headers only.

| Header | |
| --- | --- |
| `X-Filename` | URL-encoded name |
| `X-File-Size` | bytes |
| `X-Folder-Id` | your UUID |
| `X-Content-Hash` | optional, enables dedupe later |
| `Content-Type` | file type, default `application/octet-stream` |

→ `{ "fileId", "uploadId", "token", "chunkSize" }`

### 3. `POST /api/upload/multipart/part`

Body: the raw bytes of one part (`chunkSize` bytes, the last one may be shorter).
Headers: `X-Upload-Token: <token>` and `X-Part-Number: 1…N`. **No `Authorization` here**: the upload token is enough, and it is valid for 6 h.

→ `{ "etag" }`, which you keep for `complete`.

### 4. `POST /api/upload/multipart/complete`

```json
{ "fileId": "…", "folderId": "…", "uploadId": "…",
  "parts": [{ "PartNumber": 1, "ETag": "…" }],
  "metadata": { "filename": "a.zip", "size": "1048576", "expireAfter": "7", "maxDownloads": "3" } }
```

- `expireAfter` is in **days**. If you leave it or `maxDownloads` out, the instance defaults apply.
- Also optional: `password`, `emailRecipient`, `emailMessage`.

### 5. `POST /api/upload/multipart/finish`

`{ "folderId": "…" }` → `{ "message": "Upload finished successfully" }`. Call it once, after all the folder's files.

### Resume after a cut

`POST /api/upload/multipart/resume` with header `X-File-Id: <fileId>`:

→ `{ "fileId", "folderId", "uploadId", "token", "chunkSize", "uploadedParts": [{ "PartNumber", "ETag", "Size" }] }`

Send the missing parts with the **new** token, then `complete` with all the parts.

| Status | Meaning |
| --- | --- |
| `404` | unknown file, or not yours |
| `409` | already completed |
| `410` | expired on S3, start over |

### Cancel

`POST /api/upload/multipart/abort` with `{ "fileId", "folderId", "uploadId" }`.

## Content hash

This is the hash the web UI computes (`lib/file-hash.ts`). Dedupe only matches if you compute the same one. It is **not** `sha256sum`:

1. Cut the file into 64 MiB blocks.
2. Take the SHA-256 of each block.
3. Take the SHA-256 of the concatenated raw digests, in lowercase hex.

## Send a secret

`POST /api/secret/upload`

```json
{ "content": "hunter2", "expiresAt": "2026-12-31T00:00:00Z", "maxViews": 1, "password": null }
```

- `expiresAt` is **required** (ISO date).
- `maxViews` is capped by the instance setting.

→ `201 { "id" }` · link: `<host>/secret/<id>`

The server encrypts the secret before storing it (AES-256-GCM, `ENCRYPTION_KEY`); it is not encrypted in the browser.

## Errors

Every error is `{ "error": "message" }`. The ones a client should handle:

| Status | Meaning |
| --- | --- |
| `401` | missing or expired token |
| `403` | token lacks the scope, or folder belongs to someone else |
| `413` | quota exceeded |
| `503` | maintenance mode |
