-- Named selections can cover everyone today and still exclude tomorrow's members.
-- NULL leaves historical sends untouched. Never requeue their deliveries.
ALTER TABLE messages ADD COLUMN audience TEXT
  CHECK (audience IN ('all','selected','inherited','review'));
