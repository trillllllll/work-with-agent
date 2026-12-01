CREATE TABLE "learning_guided_events" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "sessionId" TEXT NOT NULL,
  "nodeId" TEXT NOT NULL,
  "sequence" INTEGER NOT NULL,
  "kind" TEXT NOT NULL,
  "itemId" TEXT,
  "attemptId" TEXT,
  "questionVersionId" TEXT,
  "payloadJson" TEXT NOT NULL DEFAULT '{}',
  "createdAt" TEXT NOT NULL
);
CREATE UNIQUE INDEX "learning_guided_events_sessionId_sequence_key" ON "learning_guided_events"("sessionId","sequence");
CREATE INDEX "learning_guided_events_nodeId_kind_createdAt_idx" ON "learning_guided_events"("nodeId","kind","createdAt");
CREATE INDEX "learning_guided_events_itemId_kind_idx" ON "learning_guided_events"("itemId","kind");
