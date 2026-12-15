-- Unresolved review threads of a PR, counted per person on the PR queue's last read (src/pr-queue-facts.ts openHumanThreads).
-- JSON: { by: [{ login, count }], truncated }. Bots and resolved threads are not counted.
ALTER TABLE initiative_pr_facts ADD COLUMN open_comments TEXT NULL;
