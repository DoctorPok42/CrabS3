-- C7: service token version, bumped to revoke every token issued before.
ALTER TABLE "services" ADD COLUMN "token_version" INTEGER NOT NULL DEFAULT 0;
