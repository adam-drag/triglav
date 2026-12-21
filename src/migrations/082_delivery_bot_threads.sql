-- Bot review threads a Senior accounted for at delivery (Cursor Bugbot, CodeRabbit, Copilot and others). NULL on older deliveries.
ALTER TABLE deliveries ADD COLUMN bot_threads TEXT NULL;
