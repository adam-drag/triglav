-- Set when an initiative's repository settings change (its GitHub slug): the next message to that Architect chat stops its
-- idle process first, so the new process reads the new settings (chat-queue.ts, queueSend).
ALTER TABLE chats ADD COLUMN restart_pending TINYINT(1) NOT NULL DEFAULT 0;
