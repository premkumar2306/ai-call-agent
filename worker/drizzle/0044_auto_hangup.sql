-- 1 = hang up about two seconds after our goodbye once the caller is done. On for every business (owner's request,
-- 24 Dec 2026). 0 = wait for the caller, or for the silence goodbye (about 40 s).
ALTER TABLE sectors ADD COLUMN auto_hangup INTEGER NOT NULL DEFAULT 1;
