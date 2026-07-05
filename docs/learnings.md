# Patterns From the Field

> **Moved & expanded (v0.2.0)**: this document grew from 5 patterns into **45 distilled
> lessons** (measurement integrity, experiment design, the replay repair loop,
> deploy/ops safety, strategy, process) and now lives inside the skill so it ships with
> every install:
> **[`skills/funnel-optimize/references/learnings.md`](../skills/funnel-optimize/references/learnings.md)**

The original five patterns map to the new numbering:

| Old pattern | Now |
|-------------|-----|
| 1. Vanity metrics will lie to you | Lesson 11 (never ship on a proxy) + 1 (audit where events fire) |
| 2. Copy changes alone don't move conversion | Lesson 14 (structure > copy, cannibalization watch) |
| 3. Real revenue baseline can be tiny | Lesson 12 (power math) + the G3 method-fit tree in `references/experiment-design.md` |

Your project accumulates its own patterns in `.funnel-state/patterns.json` via
`feedback-loop.mjs --ingest`; the lessons file is the meta-layer above that.
