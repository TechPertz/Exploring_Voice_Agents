# To do

Tick items off and add new ones as they come up. Job folders in `.work/` hold the detail; this is the list.

## Next job
- [ ] VA-3: make call tags visible and searchable. The Sessions list shows `tags: []` and the tag filter returns nothing (VA-2 AC10). Check whether the SDK upload or an eval tag filter is the way in. `slow_turn`, `stt_no_text` and `provider_error` have never been seen anywhere.
- [ ] Reword the outcome labels. The "Left frustrated" label did not match; the complaint call was labelled Other (VA-2 AC11).

## Decisions waiting on the human
- [ ] Eval "Sticks to real product facts" (EVAL_8kyEDCY5xSSe) is a draft and not live. Decide whether to promote it. Judging cost not checked.

## Agent behaviour (one prompt job)
- [ ] The prompt names no product, so the agent invents one.
- [ ] It keeps asking permission to demo.
- [ ] It repeated one answer word for word in one call.
- [ ] One call (RM_VKLNsbtpBQg3) looked like echo: the transcript repeats the agent's own words.
- [ ] Replies averaged about 1.8 s in one call, against a p50 of about 1 s before.

## Not verified on a live call
- [ ] `job_shutdown` and `max_duration` outcomes: unit tests only.
- Accepted gap: stopping the agent mid-call (Ctrl+C in dev) leaves that call with no outcome, transcript or audio.

## Housekeeping
- [ ] Delete the merged branches `feat/VA-2-S0` and `fix/VA-1` (local and GitHub).
- [ ] Decide what to do with `.claude/` and `skills-lock.json` (untracked): commit or ignore.
- [ ] Commit or drop the uncommitted edits in `CLAUDE.md` and `docs/brainstorm-notes.md` (the human's).

## Done
- [x] VA-1: turn logs show the end-of-speech wait (PR #1).
- [x] VA-2: each call gets an outcome (`lk.success` / `lk.fail` with a reason) and problem tags on the SDK tagger (PR #2). Live checks passed for leaving normally, silence, hanging up during the goodbye, and a dead browser.
