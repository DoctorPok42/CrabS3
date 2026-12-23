-- C11: with the default cap (0), secrets were stored with max_views = 0 and behaved as single-read.
-- Keep that behavior: the atomic read now requires view_count < max_views.
UPDATE "secrets" SET "max_views" = 1 WHERE "max_views" < 1;
