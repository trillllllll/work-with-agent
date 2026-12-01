-- Private full reasoning for the official DeepSeek tool-turn replay contract.
-- Kept out of messages.parts_json so normal snapshots, APIs and exports never
-- include it. Cascades with the message/conversation.
CREATE TABLE "message_reasoning_replay" (
    "message_id" TEXT NOT NULL PRIMARY KEY,
    "conversation_id" TEXT NOT NULL,
    "identity_id" TEXT NOT NULL,
    "route" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "created_at" TEXT NOT NULL,
    "updated_at" TEXT NOT NULL,
    CONSTRAINT "message_reasoning_replay_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "message_reasoning_replay_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "message_reasoning_replay_conversation_id_idx" ON "message_reasoning_replay"("conversation_id");
