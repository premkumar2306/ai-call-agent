-- 1 = on a near-silent phone line, faint sounds no longer count as the caller still talking (they held the first reply
-- for up to 2.8 s, 25 Dec 2026). Off (0) = as before. On for the owner's test business.
ALTER TABLE sectors ADD COLUMN quiet_line INTEGER NOT NULL DEFAULT 0;
UPDATE sectors SET quiet_line = 1 WHERE key = 'jas_dental';
