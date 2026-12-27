-- Short answers on the turn-taking engine: 1 = while the reply asks something or offers times, one word ("book it",
-- "no", a name) can cut in. Off (0) = it takes two or more. On for the owner's test business.
ALTER TABLE sectors ADD COLUMN short_answers INTEGER NOT NULL DEFAULT 0;
UPDATE sectors SET short_answers = 1 WHERE key = 'jas_dental';
