-- Figma links of an initiative (the triglav-initiatives skill, "Figma"). The Client sets figma_url; the server fills the rest.
-- figma_synced_day is the local day of the last morning check that succeeded: a check that is due and not done runs
-- when the server next runs. figma_last_modified is the last change a check or read_figma recorded; a change found by a
-- morning check wakes the Architect once. figma_changed_at is when that change was seen. figma_error is the last failed try.
ALTER TABLE initiatives
  ADD COLUMN figma_url VARCHAR(2000) NULL,
  ADD COLUMN figma_file_key VARCHAR(64) NULL,
  ADD COLUMN figma_node_id VARCHAR(24) NULL,
  ADD COLUMN figma_name VARCHAR(300) NULL,
  ADD COLUMN figma_last_modified VARCHAR(40) NULL,
  ADD COLUMN figma_synced_day VARCHAR(10) NULL,
  ADD COLUMN figma_checked_at DATETIME(3) NULL,
  ADD COLUMN figma_changed_at DATETIME(3) NULL,
  ADD COLUMN figma_error VARCHAR(500) NULL;

-- The Figma file a design revision drew on: {file_key, name, last_modified}, the last change Triglav recorded when the
-- Architect proposed it. The Confirm card lists it as an unverified design source, as it lists a research report.
ALTER TABLE initiative_revisions ADD COLUMN figma_source JSON NULL;
