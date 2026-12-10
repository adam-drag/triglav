-- A Senior's no-reply announcement (board type `announcement`): its kind (pickup or decision) and the assignment that
-- posted it, so the cap of 10 per assignment is counted on the row and survives a re-registered Senior.
ALTER TABLE messages
  ADD COLUMN announcement_kind VARCHAR(10) NULL,
  ADD COLUMN announcement_assignment VARCHAR(40) NULL,
  ADD KEY idx_messages_announcement (announcement_assignment);
