BEGIN;

-- Keep all original rows, sequences and source IDs. No old operation is queued.
UPDATE "PersonalTurn"
SET "status" = 'failed', "error" = '旧版回复已中断，已保留收到的内容。',
    "updatedAt" = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE "runtimeTaskId" IS NULL AND "kind" = 'chat' AND "status" = 'running';

UPDATE "PersonalTurn"
SET "status" = 'failed', "error" = '回执未收到，执行结果未知',
    "updatedAt" = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE "runtimeTaskId" IS NULL AND "kind" = 'device' AND "status" = 'pending' AND EXISTS (
  SELECT 1 FROM "PersonalDeviceRead" AS read
  WHERE read."timelineId" = "PersonalTurn"."timelineId" AND read."seq" = "PersonalTurn"."seq"
    AND read."runtimeTaskId" IS NULL AND read."status" IN ('dispatched', 'unknown')
);

UPDATE "PersonalTurn"
SET "status" = 'revoked', "error" = '旧版读取已结束', "deviceOptions" = '',
    "updatedAt" = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE "runtimeTaskId" IS NULL AND "kind" = 'device' AND "status" IN ('choosing', 'awaiting_approval', 'pending');

UPDATE "PersonalDeviceRead" SET "status" = 'unknown'
WHERE "runtimeTaskId" IS NULL AND "status" = 'dispatched';

UPDATE "PersonalDeviceRead" SET "status" = 'revoked'
WHERE "runtimeTaskId" IS NULL AND "status" IN ('pending', 'awaiting_approval');

INSERT OR IGNORE INTO "PersonalRuntimeAuthority" ("workspaceId", "contractVersion")
SELECT "workspaceId", 2 FROM "PersonalTimeline"
UNION SELECT "workspace_id", 2 FROM "sync_workspace";

UPDATE "PersonalRuntimeAuthority" SET "contractVersion" = 2 WHERE "contractVersion" = 1;

COMMIT;
