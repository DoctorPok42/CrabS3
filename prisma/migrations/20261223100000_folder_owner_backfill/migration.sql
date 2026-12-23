-- C4: folders created before this fix have no owner. Give each one to the owner of its oldest file.
-- Folders with no user file (service folders, empty folders) stay ownerless: no account can claim them.
UPDATE "folders" f
SET "user_id" = (
  SELECT fi."user_id" FROM "files" fi
  WHERE fi."folder_id" = f."id" AND fi."user_id" IS NOT NULL
  ORDER BY fi."uploaded_at" ASC NULLS LAST
  LIMIT 1
)
WHERE f."user_id" IS NULL;
