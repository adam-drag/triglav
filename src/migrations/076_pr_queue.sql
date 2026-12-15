-- The PR queue of an initiative (src/pr-queue.ts): one row per sync request for each open pull request of its jobs. A sync
-- replaces the earlier rows of the same PR, so a late output for a replaced row finds nothing to update. Facts only: the
-- Architect's judgement comes in a later change.
CREATE TABLE initiative_pr_facts (
  id VARCHAR(40) PRIMARY KEY,
  initiative_id VARCHAR(40) NOT NULL,
  job_id VARCHAR(40) NOT NULL,
  pr_url VARCHAR(500) NOT NULL,
  requested_at DATETIME(3) NOT NULL,
  read_at DATETIME(3) NULL,
  state VARCHAR(10) NULL,
  draft TINYINT(1) NULL,
  review_decision VARCHAR(40) NULL,
  head_sha CHAR(40) NULL,
  merged_at VARCHAR(40) NULL,
  title VARCHAR(300) NULL,
  ci VARCHAR(10) NULL,
  ci_failed TEXT NULL,
  files_json MEDIUMTEXT NULL,
  error VARCHAR(300) NULL,
  INDEX initiative_pr_facts_initiative (initiative_id, pr_url, requested_at)
);
