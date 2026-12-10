-- A cancelled project (initiatives.status = 'archived', shown as Cancelled): why, and when (src/initiative-cancel.ts).
-- Both are cleared when the Client restores it.
ALTER TABLE initiatives
  ADD COLUMN cancel_reason VARCHAR(500) NULL,
  ADD COLUMN cancelled_at DATETIME(3) NULL;
