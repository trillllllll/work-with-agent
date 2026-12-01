CREATE TABLE "guided_node_reviews" (
  "id" TEXT NOT NULL PRIMARY KEY, "ownerId" TEXT NOT NULL, "mapId" TEXT NOT NULL, "nodeId" TEXT NOT NULL,
  "stage" INTEGER NOT NULL DEFAULT 0, "suggestedDueDay" TEXT, "manualDueDay" TEXT, "paused" BOOLEAN NOT NULL DEFAULT false,
  "lastVerifiedDay" TEXT, "lastAttemptId" TEXT, "lastGradeId" TEXT, "revision" INTEGER NOT NULL DEFAULT 1, "updatedAt" TEXT NOT NULL
);
CREATE UNIQUE INDEX "guided_node_reviews_ownerId_nodeId_key" ON "guided_node_reviews"("ownerId","nodeId");
CREATE INDEX "guided_node_reviews_ownerId_mapId_idx" ON "guided_node_reviews"("ownerId","mapId");

CREATE TABLE "guided_node_review_events" (
  "id" TEXT NOT NULL PRIMARY KEY, "reviewId" TEXT NOT NULL, "eventKey" TEXT NOT NULL,
  "beforeJson" TEXT NOT NULL, "afterJson" TEXT NOT NULL, "createdAt" TEXT NOT NULL
);
CREATE UNIQUE INDEX "guided_node_review_events_reviewId_eventKey_key" ON "guided_node_review_events"("reviewId","eventKey");
CREATE INDEX "guided_node_review_events_reviewId_createdAt_idx" ON "guided_node_review_events"("reviewId","createdAt");

CREATE TABLE "guided_engineering_artifacts" (
  "id" TEXT NOT NULL PRIMARY KEY, "ownerId" TEXT NOT NULL, "sessionId" TEXT NOT NULL, "nodeId" TEXT NOT NULL,
  "title" TEXT NOT NULL, "reference" TEXT NOT NULL, "observedResult" TEXT NOT NULL, "createdAt" TEXT NOT NULL
);
CREATE INDEX "guided_engineering_artifacts_ownerId_sessionId_idx" ON "guided_engineering_artifacts"("ownerId","sessionId");
