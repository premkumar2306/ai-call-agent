-- Speaker lock on the turn-taking engine: 1 = only the main caller can cut the reply off; people talking near them
-- can't (Deepgram speaker labels). Off (0) = anyone's words can. On for the owner's test business.
ALTER TABLE sectors ADD COLUMN speaker_lock INTEGER NOT NULL DEFAULT 0;
UPDATE sectors SET speaker_lock = 1 WHERE key = 'jas_dental';
