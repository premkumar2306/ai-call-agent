-- Speculative start (docs/architecture/latency.md): 1 = the LLM and first TTS start when the end-of-turn hold
-- begins, and play only if the hold releases with the same words. Off (0) = today's behaviour.
ALTER TABLE sectors ADD COLUMN speculative_start INTEGER NOT NULL DEFAULT 0;
-- How long the end-of-turn hold lasted for this turn (ms from the end-of-speech signal to the transcript being released).
ALTER TABLE call_turn_metrics ADD COLUMN hold_ms INTEGER;
