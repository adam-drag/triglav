-- A runner-started Senior (senior_start): the start prompt is stored with the launch until the runner takes it, then cleared.
ALTER TABLE launches ADD COLUMN prompt TEXT NULL;
