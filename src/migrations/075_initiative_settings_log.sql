-- The settings log of a project (card project-settings, decision D14): one append-only row for each change the Client makes to a
-- started project's title, running-card limit or repositories, written in the same transaction as the change. A settings change
-- writes no design version, so this log is its trace, and History lists it beside the versions. field is title, cap, repo_added,
-- repo_removed, repo_base, repo_github or repo_deploy. repo_slug names the repository of a repo_* row. before_json and after_json
-- hold the value before and after (null when there was none). Rows are never updated or deleted: the slugs of repo_removed rows
-- are what a later repository added must not reuse. seq gives the order of the writes.
CREATE TABLE initiative_settings_log (
  seq BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  initiative_id VARCHAR(40) NOT NULL,
  field VARCHAR(20) NOT NULL,
  repo_slug VARCHAR(40) NULL,
  before_json JSON NULL,
  after_json JSON NULL,
  created_at DATETIME(3) NOT NULL,
  INDEX initiative_settings_log_initiative (initiative_id, seq)
);
