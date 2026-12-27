# Conversation test with the real AI

`npm run e2e` scripts the AI's replies, so it cannot notice the assistant asking for the same thing twice, repeating
itself or never finishing a booking. This test can: Claude answers the phone as it does in production (same Worker,
prompt, tools and model) and another Claude plays the caller. The phone line, speech recognition and voice are the
simulator's, and the clinic is fictional, so nobody is called or messaged.

## The callers

| Caller | What they do |
|---|---|
| books an appointment | knows what they want |
| changes their mind | asks for one day, then switches to another before giving a name |
| interrupts | cuts in on two of the assistant's longer replies |
| gives unclear answers | answers each question vaguely the first time |

## What fails a call

- The database does not hold exactly one active booking with the right service, name, day and part of the day.
- The assistant asks for the name, age, first visit or reason after the caller has said it.
- The assistant says the same sentence in two replies, unless the caller asked to hear it again.
- A reviewer (Claude) finds something asked or told twice in other words. It must quote both passages; a quote that is
  not in the call is thrown out.

The model's answers vary from run to run, so read the printed transcript before deciding that a failure is a bug.

## Running it

It needs an Anthropic API key. Never put the key in a chat, a file in the repository or a command you share.

**On GitHub.** Add the key once: repository **Settings → Secrets and variables → Actions → New repository secret**, name
`ANTHROPIC_API_KEY`. Then either add the label `real-ai-test` to a pull request (remove and re-add it to run again), or, once the
workflow is on `main`, use **Actions → Conversation test (real AI) → Run workflow** and pick a branch.

The weekly synthetic voice tests use the same secret. They start running (and costing) once `SYNTHETIC_ADMIN_KEY` and
`DEEPGRAM_API_KEY` are set too.

**On a computer**, with `ANTHROPIC_API_KEY` set in the shell:

```bash
cd worker
npm run conversation-test              # all callers
npm run conversation-test -- changes   # one caller
npm run conversation-test -- --dry     # no key, no cost: checks the test itself with scripted stand-ins
```

## Cost

An estimate, not yet measured: $0.05 to $0.15 for all four callers, most of it the reviewer. Every run prints what it
used. Models: the assistant uses whatever production uses; the caller is `claude-haiku-5-5` and the reviewer
`claude-sonnet-5-5` (change them with `CONVERSATION_CALLER_MODEL` and `CONVERSATION_REVIEW_MODEL`).

## What it does not test

Real speech recognition, noise, voices and phone networks. Early replies (`speculative_start`) are off here.
