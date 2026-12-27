-- 1 = when speech recognition can't start, or the AI fails twice in a row, the caller hears an apology and is passed
-- to staff (or asked to call back). Off (0) = as before: the call ends without a word / the caller is asked to repeat
-- each time. On for the owner's test business.
ALTER TABLE sectors ADD COLUMN failure_handoff INTEGER NOT NULL DEFAULT 0;
UPDATE sectors SET failure_handoff = 1 WHERE key = 'jas_dental';
