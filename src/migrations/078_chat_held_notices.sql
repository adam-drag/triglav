-- Results an Architect need not act on at once (a confirmed request that ran), kept for its next message instead of a turn of
-- their own: a JSON list of texts, cleared when that message is queued (chat-queue.ts, queueSend and holdForNextSend).
ALTER TABLE chats ADD COLUMN held_notices TEXT NULL;
