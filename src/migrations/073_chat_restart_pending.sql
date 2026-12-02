-- Set when an initiative's repository settings change (its GitHub slug): the next message to that Architect chat carries
-- restart=1, and the runner starts a fresh process for it, so the new process reads the new settings (chat-queue.ts, queueSend).
ALTER TABLE chats ADD COLUMN restart_pending TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE chat_commands ADD COLUMN restart TINYINT(1) NOT NULL DEFAULT 0;
