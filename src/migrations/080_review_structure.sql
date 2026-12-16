-- The structure lens (structure.ts). A finding that a structure seat reported is marked, so a debatable answer to it stands until
-- the Client accepts it (blocks). accepted_by is set only by the Client's accept route; a new answer by the Senior clears it.
-- Rows stored before this migration are not structure findings and keep their verdicts.
ALTER TABLE code_review_findings
  ADD COLUMN structure TINYINT NOT NULL DEFAULT 0,
  ADD COLUMN accepted_by VARCHAR(20) NULL,
  ADD COLUMN accepted_at DATETIME(3) NULL,
  ADD COLUMN accepted_reason VARCHAR(2000) NULL;
