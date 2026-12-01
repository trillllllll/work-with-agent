CREATE TABLE "PersonalTimeline" (
    "contextAfterSeq" INTEGER NOT NULL DEFAULT 0,
    "id" TEXT NOT NULL PRIMARY KEY,
    "ownerId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL
);

-- CreateTable
CREATE TABLE "PersonalTurn" (
    "choices" TEXT NOT NULL DEFAULT '[]',
    "seq" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "timelineId" TEXT NOT NULL,
    "requestKey" TEXT NOT NULL,
    "inputHash" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "answer" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL,
    "error" TEXT NOT NULL DEFAULT '',
    "updatedAt" TEXT NOT NULL,
    "createdAt" TEXT NOT NULL
);

-- CreateTable
CREATE TABLE "PersonalTerm" (
    "timelineId" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,

    PRIMARY KEY ("timelineId", "token", "seq")
);

-- CreateTable
CREATE TABLE "PersonalFactAccess" (
    "memoryId" TEXT NOT NULL PRIMARY KEY,
    "timelineId" TEXT NOT NULL,
    "sourceSeq" INTEGER NOT NULL,
    "work" BOOLEAN NOT NULL DEFAULT false,
    "study" BOOLEAN NOT NULL DEFAULT false
);

-- CreateTable
CREATE TABLE "PersonalDeviceRead" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "timelineId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "nodeId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "projectRoot" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "selection" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "expiresAt" TEXT NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "PersonalTimeline_ownerId_workspaceId_key" ON "PersonalTimeline"("ownerId", "workspaceId");

-- CreateIndex
CREATE INDEX "PersonalTurn_timelineId_seq_idx" ON "PersonalTurn"("timelineId", "seq");

-- CreateIndex
CREATE INDEX "PersonalTurn_timelineId_topic_kind_status_seq_idx" ON "PersonalTurn"("timelineId", "topic", "kind", "status", "seq");

-- CreateIndex
CREATE INDEX "PersonalTurn_timelineId_kind_createdAt_seq_idx" ON "PersonalTurn"("timelineId", "kind", "createdAt", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "PersonalTurn_timelineId_requestKey_key" ON "PersonalTurn"("timelineId", "requestKey");

-- CreateIndex
CREATE INDEX "PersonalFactAccess_timelineId_sourceSeq_idx" ON "PersonalFactAccess"("timelineId", "sourceSeq");

-- CreateIndex
CREATE UNIQUE INDEX "PersonalDeviceRead_seq_key" ON "PersonalDeviceRead"("seq");

-- CreateIndex
CREATE INDEX "PersonalDeviceRead_nodeId_status_expiresAt_idx" ON "PersonalDeviceRead"("nodeId", "status", "expiresAt");

CREATE UNIQUE INDEX "PersonalTurn_one_running" ON "PersonalTurn"("timelineId") WHERE kind='chat' AND status='running';
CREATE INDEX "PersonalTurn_status_updated" ON "PersonalTurn"("timelineId","status","updatedAt");

CREATE TABLE "PersonalTopicState" ("firstSeq" INTEGER NOT NULL, "factsJson" TEXT NOT NULL DEFAULT '[]', "timelineId" TEXT NOT NULL, "topic" TEXT NOT NULL, "sourceSeq" INTEGER NOT NULL, "summary" TEXT NOT NULL, PRIMARY KEY ("timelineId","topic"));
CREATE INDEX "PersonalTopicState_timelineId_sourceSeq_idx" ON "PersonalTopicState"("timelineId","sourceSeq");
CREATE INDEX "PersonalDeviceRead_timelineId_status_expiresAt_idx" ON "PersonalDeviceRead"("timelineId","status","expiresAt");

CREATE TABLE "PersonalProjectDirectory" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "timelineId" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "name" TEXT NOT NULL
);
CREATE UNIQUE INDEX "PersonalProjectDirectory_timelineId_nodeId_path_key" ON "PersonalProjectDirectory"("timelineId","nodeId","path");
