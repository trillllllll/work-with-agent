BEGIN TRANSACTION;

-- Work keeps reply_style so a legacy client can only update Work after the split.
-- NULL follows the current Study default. An explicitly empty string disables the style.
ALTER TABLE "app_settings" ADD COLUMN "study_reply_style" TEXT;
UPDATE "app_settings" SET "study_reply_style" = "reply_style"
WHERE "id" = 'default' AND "study_reply_style" IS NULL AND "reply_style" <> '结论先行，多用短句。';

COMMIT;
