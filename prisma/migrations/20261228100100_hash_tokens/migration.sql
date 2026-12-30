-- C6: keep only the SHA-256 of tokens. Hashing in place keeps every session, token and invitation valid.
UPDATE "session" SET "token" = encode(sha256(convert_to("token", 'UTF8')), 'hex');
UPDATE "user_access_tokens" SET "token" = encode(sha256(convert_to("token", 'UTF8')), 'hex');
UPDATE "invitation" SET "token" = encode(sha256(convert_to("token", 'UTF8')), 'hex');
UPDATE "invites" SET "code" = encode(sha256(convert_to("code", 'UTF8')), 'hex');
UPDATE "services" SET "token" = encode(sha256(convert_to("token", 'UTF8')), 'hex') WHERE "token" <> '';

-- Service invite codes were written into log messages in clear.
UPDATE "logs" SET "message" = regexp_replace("message", '^Invitation code \S+ ', 'Invitation code ')
WHERE "action" IN ('SERVICE_INVITE_CREATED', 'SERVICE_INVITE_USED');

-- The application now generates the value and stores its hash.
ALTER TABLE "session" ALTER COLUMN "token" DROP DEFAULT;
ALTER TABLE "invitation" ALTER COLUMN "token" DROP DEFAULT;
