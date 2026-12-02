-- AlterTable
ALTER TABLE "PersonalTurn" ADD COLUMN "runtimeTaskId" TEXT;
ALTER TABLE "AgentNode" ADD COLUMN "pairingRevision" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "AgentNode" ADD COLUMN "connectionEpoch" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "PersonalDeviceRead" ADD COLUMN "grantRevision" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "PersonalDeviceRead" ADD COLUMN "runtimeTaskId" TEXT;
ALTER TABLE "PersonalDeviceRead" ADD COLUMN "grantJson" TEXT;
ALTER TABLE "NodeJob" ADD COLUMN "personalAdmissionId" TEXT;
ALTER TABLE "NodeJob" ADD COLUMN "personalReceiptHash" TEXT;

-- CreateTable
CREATE TABLE "PersonalRuntimeAuthority" (
    "workspaceId" TEXT NOT NULL PRIMARY KEY,
    "contractVersion" INTEGER NOT NULL DEFAULT 1
);

-- CreateTable
CREATE TABLE "PersonalInbox" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ownerId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "timelineId" TEXT NOT NULL,
    "taskId" TEXT,
    "version" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "inputHash" TEXT NOT NULL,
    "producer" TEXT NOT NULL,
    "producerId" TEXT NOT NULL,
    "payloadJson" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "acceptedAt" TEXT NOT NULL,
    "availableAt" TEXT NOT NULL,
    "leaseUntil" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "errorCode" TEXT
);

-- CreateTable
CREATE TABLE "PersonalRuntimeTask" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ownerId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "timelineId" TEXT NOT NULL,
    "rootEventId" TEXT NOT NULL,
    "originSeq" INTEGER,
    "inputKind" TEXT NOT NULL,
    "inputJson" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "reasonCode" TEXT,
    "checkpointJson" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "activityRevision" INTEGER NOT NULL DEFAULT 1,
    "waitId" TEXT,
    "waitDeadlineAt" TEXT,
    "timeoutEventRevision" INTEGER,
    "scheduleId" TEXT,
    "leaseEpoch" INTEGER NOT NULL DEFAULT 0,
    "leaseUntil" TEXT,
    "leaseEventId" TEXT
);

-- CreateTable
CREATE TABLE "PersonalRuntimeRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "taskId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "leaseEpoch" INTEGER NOT NULL,
    "leaseUntil" TEXT NOT NULL,
    "startedAt" TEXT NOT NULL,
    "finishedAt" TEXT,
    "waitId" TEXT,
    "waitResolution" TEXT,
    "status" TEXT NOT NULL,
    "errorCode" TEXT
);

-- CreateTable
CREATE TABLE "PersonalSchedule" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ownerId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "timelineId" TEXT NOT NULL,
    "requestKey" TEXT NOT NULL,
    "inputHash" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "firstAt" TEXT NOT NULL,
    "timeZone" TEXT NOT NULL,
    "wallTime" TEXT NOT NULL,
    "nextDate" TEXT,
    "repeatJson" TEXT NOT NULL,
    "intentJson" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "nextDueAt" TEXT,
    "lastDueAt" TEXT,
    "createdAt" TEXT NOT NULL
);

-- CreateIndex
CREATE INDEX "PersonalInbox_ownerId_workspaceId_timelineId_status_availableAt_acceptedAt_id_idx" ON "PersonalInbox"("ownerId", "workspaceId", "timelineId", "status", "availableAt", "acceptedAt", "id");

-- CreateIndex
CREATE INDEX "PersonalInbox_taskId_status_idx" ON "PersonalInbox"("taskId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "PersonalInbox_ownerId_workspaceId_timelineId_key_key" ON "PersonalInbox"("ownerId", "workspaceId", "timelineId", "key");

-- CreateIndex
CREATE UNIQUE INDEX "PersonalRuntimeTask_rootEventId_key" ON "PersonalRuntimeTask"("rootEventId");

-- CreateIndex
CREATE INDEX "PersonalRuntimeTask_ownerId_workspaceId_timelineId_state_inputKind_originSeq_idx" ON "PersonalRuntimeTask"("ownerId", "workspaceId", "timelineId", "state", "inputKind", "originSeq");

-- CreateIndex
CREATE INDEX "PersonalRuntimeTask_ownerId_workspaceId_timelineId_state_waitDeadlineAt_idx" ON "PersonalRuntimeTask"("ownerId", "workspaceId", "timelineId", "state", "waitDeadlineAt");

-- CreateIndex
CREATE INDEX "PersonalRuntimeTask_scheduleId_state_idx" ON "PersonalRuntimeTask"("scheduleId", "state");

-- CreateIndex
CREATE INDEX "PersonalRuntimeTask_workspaceId_state_idx" ON "PersonalRuntimeTask"("workspaceId", "state");

-- CreateIndex
CREATE UNIQUE INDEX "PersonalRuntimeTask_timelineId_originSeq_key" ON "PersonalRuntimeTask"("timelineId", "originSeq");

-- CreateIndex
CREATE UNIQUE INDEX "PersonalRuntimeRun_taskId_leaseEpoch_key" ON "PersonalRuntimeRun"("taskId", "leaseEpoch");

-- CreateIndex
CREATE UNIQUE INDEX "PersonalRuntimeRun_eventId_attempt_key" ON "PersonalRuntimeRun"("eventId", "attempt");

-- CreateIndex
CREATE INDEX "PersonalSchedule_ownerId_workspaceId_timelineId_status_nextDueAt_idx" ON "PersonalSchedule"("ownerId", "workspaceId", "timelineId", "status", "nextDueAt");

-- CreateIndex
CREATE INDEX "PersonalSchedule_workspaceId_status_idx" ON "PersonalSchedule"("workspaceId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "PersonalSchedule_ownerId_workspaceId_timelineId_requestKey_key" ON "PersonalSchedule"("ownerId", "workspaceId", "timelineId", "requestKey");
