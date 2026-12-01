CREATE TABLE "PluginConnection" (
  "id" TEXT NOT NULL PRIMARY KEY, "workspaceId" TEXT NOT NULL,
  "provider" TEXT NOT NULL, "account" TEXT NOT NULL, "active" BOOLEAN NOT NULL DEFAULT true,
  "binding" TEXT NOT NULL
);
CREATE UNIQUE INDEX "PluginConnection_workspaceId_provider_account_key" ON "PluginConnection"("workspaceId","provider","account");
CREATE TABLE "PluginGrant" (
  "id" TEXT NOT NULL PRIMARY KEY, "connectionId" TEXT NOT NULL REFERENCES "PluginConnection"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "title" TEXT NOT NULL, "tool" TEXT NOT NULL, "subject" TEXT NOT NULL, "argsJson" TEXT NOT NULL, "choicesJson" TEXT NOT NULL DEFAULT '[]',
  "share" BOOLEAN NOT NULL, "fingerprint" TEXT NOT NULL, "active" BOOLEAN NOT NULL DEFAULT true
);
CREATE INDEX "PluginGrant_connectionId_active_subject_idx" ON "PluginGrant"("connectionId","active","subject");
CREATE TABLE "PluginInvocation" (
  "id" TEXT NOT NULL PRIMARY KEY, "grantId" TEXT NOT NULL REFERENCES "PluginGrant"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "requestKey" TEXT NOT NULL, "choice" INTEGER NOT NULL DEFAULT 0, "status" TEXT NOT NULL, "jobId" TEXT, "messageId" TEXT,
  "receipt" TEXT NOT NULL DEFAULT '{}', "revision" INTEGER NOT NULL DEFAULT 1, "createdAt" TEXT NOT NULL
);
CREATE UNIQUE INDEX "PluginInvocation_grantId_requestKey_key" ON "PluginInvocation"("grantId","requestKey");
