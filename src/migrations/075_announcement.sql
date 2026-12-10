-- A Senior's no-reply announcement (board type `announcement`): its kind (pickup or decision) and the assignment that
-- posted it. The cap of 10 is counted per assignment id (a Senior that registers again on the same assignment keeps its count).
ALTER TABLE messages
  ADD COLUMN announcement_kind VARCHAR(10) NULL,
  ADD COLUMN announcement_assignment VARCHAR(40) NULL,
  ADD KEY idx_messages_announcement (announcement_assignment);
