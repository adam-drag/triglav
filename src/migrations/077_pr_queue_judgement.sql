-- The Architect's judgement of the PR queue (src/pr-queue.ts), and the facts it is judged against. The judgement is written
-- by update_pr_queue, never by a fact change: it names the head sha it was written at, and the card shows it as stale when
-- the PR's head moves on. A change of the judgement is kept in the history table, with who wrote it.
CREATE TABLE initiative_pr_judgements (
  initiative_id VARCHAR(40) NOT NULL,
  pr_url VARCHAR(500) NOT NULL,
  position INT NOT NULL,
  risk VARCHAR(6) NOT NULL,
  risk_note VARCHAR(500) NOT NULL,
  client_calls TEXT NOT NULL,
  merge_condition VARCHAR(300) NOT NULL,
  checked_at_sha CHAR(40) NOT NULL,
  written_by VARCHAR(40) NOT NULL,
  written_at DATETIME(3) NOT NULL,
  PRIMARY KEY (initiative_id, pr_url)
);

CREATE TABLE initiative_pr_judgement_history (
  id VARCHAR(40) PRIMARY KEY,
  initiative_id VARCHAR(40) NOT NULL,
  pr_url VARCHAR(500) NOT NULL,
  written_by VARCHAR(40) NOT NULL,
  written_at DATETIME(3) NOT NULL,
  before_json TEXT NULL,
  after_json TEXT NOT NULL,
  INDEX initiative_pr_judgement_history_pr (initiative_id, pr_url, written_at)
);

-- The last read of a PR before a sync, copied onto the new row, so a read can be compared with the one before it.
ALTER TABLE initiative_pr_facts
  ADD COLUMN prev_state VARCHAR(10) NULL,
  ADD COLUMN prev_head_sha CHAR(40) NULL,
  ADD COLUMN prev_ci VARCHAR(10) NULL,
  ADD COLUMN prev_files_json MEDIUMTEXT NULL;

-- A change of the queue, waiting for the Architect's wake. The scheduler sends one wake per initiative once its oldest event
-- is two minutes old, and deletes the events it sent.
CREATE TABLE initiative_pr_queue_events (
  id VARCHAR(40) PRIMARY KEY,
  initiative_id VARCHAR(40) NOT NULL,
  pr_number INT NOT NULL,
  kind VARCHAR(20) NOT NULL,
  detail VARCHAR(200) NOT NULL,
  created_at DATETIME(3) NOT NULL,
  INDEX initiative_pr_queue_events_initiative (initiative_id, created_at)
);
