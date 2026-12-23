-- Ducking on the turn-taking engine: 1 = the reply drops in volume when a sound comes in, instead of going
-- silent, until it is clear whether the caller is talking. Off (0) = today's pause.
ALTER TABLE sectors ADD COLUMN ducking INTEGER NOT NULL DEFAULT 0;
