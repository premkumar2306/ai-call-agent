-- Turn-taking per business (docs/architecture/turn-taking.md): NULL / 'legacy' = today's barge-in and
-- end-of-turn logic; 'engine' = the TurnTakingEngine. Nothing changes until an operator sets 'engine'.
ALTER TABLE sectors ADD COLUMN turn_taking TEXT;  -- legacy | engine
