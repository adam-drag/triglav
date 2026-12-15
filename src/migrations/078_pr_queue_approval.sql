-- Who approved, and who asked for changes, on the PR queue's last read (src/pr-queue-facts.ts reviewOf). Only people count:
-- the review_decision column holds the approval state the read computed (approved, changes_requested or none), not GitHub's field.
ALTER TABLE initiative_pr_facts
  ADD COLUMN approvers VARCHAR(300) NULL,
  ADD COLUMN changers VARCHAR(300) NULL;
