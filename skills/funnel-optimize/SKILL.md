---
name: funnel-optimize
description: >
  PostHog-powered product & funnel optimization operating loop (v2 — distilled from 15
  real operating cycles). Discovery mode (project analysis → KPI/DAU interview →
  funnel-config.json) + Operate mode (collect → measurement-integrity gate → diagnose &
  classify the bottleneck → session-replay REPAIR loop (deterministic layout audit +
  vision video analysis + same-day fix & verify) → experiment design via Triple-Agent
  only when gates pass → implement → judge on real revenue → PR). Use this skill for any
  request about funnels, conversion rates, CTR, A/B tests, experiments, PostHog, KPIs,
  payments/revenue optimization, pricing, share rates, retention, growth, session
  replays, replay analysis, user-facing bugs, drop-off causes, or "auto-improving the
  product" — even when the skill is not named explicitly. Invoked via /funnel-discover
  (install) and /funnel-optimize (operating cycle).
---

# Funnel Optimization Pipeline v2

**Philosophy**: an operating loop that improves the product against ground truth (real
revenue), cycle after cycle. **Experiments run only through gates; repair (the replay
loop) always runs; measurement integrity precedes every interpretation.**

v1 was a machine that produced one experiment per cycle. Fifteen real operating cycles
(18k+ users) taught us otherwise: most of the improvements that actually moved revenue
came from **repairing defects real users hit**, not from experiments — and the
experiments we forced through were unjudgeable due to tiny samples, polluted
measurement, or absent demand. So v2 is **two tracks + six gates**.

```
Phase 0 workspace (G0: analyzed code == deployed code)
  → Phase 1 collect · evaluate · unified P&L
  → G1 measurement integrity (if it fails, fixing measurement IS this cycle's work)
  → Phase 2 diagnose → G2 bottleneck router:
      measurement problem → repair G1 first
      product defect      → [Track A] Phase R replay repair loop (always on, no gate)
      demand/value        → product-value track (stop funnel experiments —
                            build something worth buying first)
      funnel mechanics    → [Track B] G3 method fit → Phase 3 design → Phase 4 implement
  → Phase 5 judgment (G4: real revenue only) → 5-C cleanup → Phase 7 archive · PR
  (G5: while a judgment window is open, no new changes on that surface)
```

There is no fixed calendar cadence — run `/funnel-optimize` to advance the loop; state
decides what happens. Winners apply the moment `min_sample_size + p < significance_level`
is met.

## Two modes

### `/funnel-discover` — install (once per project)

```bash
node scripts/funnel-automation/discover.mjs --phase D-1   # project analysis (framework, payment SDK detection)
node scripts/funnel-automation/discover.mjs --phase D-2   # PostHog event catalog
node scripts/funnel-automation/discover.mjs --phase D-3   # KPI interview prompt
node scripts/funnel-automation/discover.mjs --phase D-4 --interview-result '<JSON>'   # write config
```

What to confirm with the user in the D-3 interview (v2 additions in bold):

1. North Star + **real revenue event** (not a proxy — is it server-emitted? can it carry
   a `source` property for pollution-proof filtering? → `revenue_truth` config keys)
2. **Value-moment event** — this becomes Phase R's P0 bar ("anything that blocks a user
   from reaching this event is a P0")
3. 1–3 P0–P2 KPIs + `allowed_files` + `allowed_domains`
4. Approximate DAU on the impression event (drives
   `experiment_window_days = ceil(min_sample_size / DAU)`) **and the weekly count of the
   truth metric itself** — the input to gate G3 (does a randomized A/B even make sense at
   this volume?)
5. **Revenue streams** (payments, ads, IAP…) — the unified-P&L scope
6. **Deploy model** — which actions are owner-gated (external resources, env vars,
   dashboard settings), so implementation can sequence them safely

Then review `funnel-config.json` and dry-run:
`node scripts/funnel-automation/collect-data.mjs` (uses `experiment_window_days` when
`--days` is omitted).

### `/funnel-optimize` — operating cycle

Full procedure: **`references/operate-mode.md`** (Phase 0–7 + troubleshooting). Below are
the gates and principles in brief.

## Pre-flight checklist

1. `.env`: `POSTHOG_API_KEY`, `POSTHOG_PROJECT_ID` (Phase R-2 additionally needs
   `GEMINI_API_KEY` — a Google AI Studio `AIza…` key; R-1 needs no key)
2. `funnel-config.json` exists (otherwise `/funnel-discover` first)
3. Read the project status file (e.g. `FUNNEL_STATUS.md`) — active changes, open judgment
   windows, next planned decision
4. **G0**: `git fetch` → work from the deploy branch (usually main). The code you analyze
   must be the code that is deployed — stale checkouts caused two real misdiagnoses.
5. No stale automation lock in `.funnel-state/`

## The six gates (the core of v2)

| Gate | Question | On failure |
|------|----------|-----------|
| **G0 sync** | Analyzed code == deployed code? | Sync to main first |
| **G1 measurement integrity** | Events exist in code? Server-side truth? Flags match code? created_at attribution filter? New events verified firing in prod? Proxies labeled as proxies? (6 questions — operate-mode.md) | **Draw no conclusions from that number.** Fixing measurement is usually the highest-ROI work of the cycle |
| **G2 bottleneck router** | Is the problem measurement / product defect / demand / funnel mechanics? | The classification picks the track — a funnel experiment is the right answer to only one of the four |
| **G3 method fit** | Does the weekly truth-metric volume W support a randomized A/B? Is the mechanism even randomizable? | W < ~20 → deterministic structural change + pre-registered pre/post sequential (experiment-design.md) |
| **G4 ship** | Did real revenue move? | A proxy at +169% with p=0.0006 still shipped $0 — it was a Kill |
| **G5 judgment window** | Does this change overlap an open observation window? | Freeze that surface until the window closes (bug fixes & measurement hygiene allowed — but recorded) |

## Phase R — session-replay repair loop (always-on track)

> Funnel numbers tell you **where** users drop; replays tell you **why**.
> Full guide: **`references/replay-repair-loop.md`**

```bash
node scripts/funnel-automation/audit-replays.mjs --days 3 --limit 40    # R-1 deterministic audit (zero API cost, every cycle)
node scripts/funnel-automation/analyze-replays.mjs --days 3 --top 8    # R-2 vision video+stills (per cycle / after deploys)
```

- **R-1 deterministic measurement**: render rrweb sessions at each user's actual recorded
  viewport → measure the DOM (midword_break, control_wrap, overflow, tiny_tap_target,
  i18n_leak…). Pixel-deterministic defects must be **measured, not watched** — the
  first-generation pipeline let a vision model watch compressed video and missed a nav
  line-break present in the first frame of every mobile session. A state file tracks
  **verified-fixed / regression** across runs — "the defect disappeared from real user
  screens" is the definition of done, not "I changed the code."
- **R-2 vision analysis**: prioritize sessions with friction signals (rage clicks,
  console errors, quick exits) → video + high-DPI stills → ask the model only for what
  the DOM cannot measure (flow confusion, perceived loading, copy problems). Inject R-1's
  measured defects into the prompt — the model interprets them, never re-adjudicates.
- **R-3 repair execution**: artifact triage first (**probe production before fixing** —
  replays render fakes: uncaptured blobs, missing fonts, pre-hydration snapshots) → P0 =
  anything blocking the value moment, fixed same day → **render verification**
  (320/360/384px + the discovered viewport + locale matrix; screenshots eyeballed
  alongside measurements) → deploy → confirm disappearance in the next audit.
- **Promote-to-deterministic rule**: any defect class that a model or human missed once
  gets promoted to a deterministic check — so that class never depends on luck again.

## Track B — Triple-Agent experiment design (gates permitting)

Design spec (G3 method choice, XYZ hypotheses, 2+ psychology effects, deception
auto-disqualify, plan schema, measurement wiring): **`references/experiment-design.md`**

- Claude's own analysis (opportunity tree, assumption mapping, 3 perspectives) + any
  available CLI agents in parallel — Codex (`codex exec --full-auto`), Gemini CLI or
  Antigravity (`agy -p … --dangerously-skip-permissions`) — 30-min timeout, auto-skip
  when not installed → each writes to `.funnel-state/proposals/{agent}/`
- 2-layer evaluation: `compare-proposals.mjs` (structural auto-scoring) →
  `synthesize-winner.sh` (PM-level strategic judgment with **veto power over the auto
  score**; hybrid synthesis allowed). Losing agents' good ideas are preserved in
  `next-candidate.json`.
- Implementation: `implement-experiment.mjs` (old_code uniqueness, security scan,
  auto-rollback) + **deploy gates** (owner-gated ordering, post-deploy E2E, prod
  verification of new events — operate-mode.md Phase 4)

## Principles (distilled)

1. **Real revenue over vanity** — Ship/Kill on the truth metric only; proxies are diagnostic.
2. **No conclusions on doubtful measurement** — G1. Every expensive mistake in 15 cycles
   was a decision made on polluted numbers.
3. **Fix the product before persuading users** — remove what breaks the funnel before
   optimizing what decorates it (a stuck-user fix out-earned every experiment: 10.6% → 1.0%).
4. **No conversion optimization where there is no demand** — would-pay ≈ 0 and bottom
   ratings mean stop experimenting and improve the product.
5. **Sample size picks the method** — weekly truth-metric volume decides randomized A/B
   vs pre/post. A forced pricing A/B died unjudged in two days.
6. **Structure > copy** — copy-only experiments are a repeat-failure pattern. Require 2+
   psychology effects, auto-disqualify deceptive patterns, and back every factual copy
   claim with a code invariant.
7. **Nothing is "done" without verification** — builds passing ≠ done. UI: real-viewport
   renders + screenshots. Deploys: immediate E2E. Replay defects: prod probe. New events:
   verified arriving in prod.
8. **Accumulated learning** — `references/learnings.md` (45 distilled meta-priors) +
   `feedback-loop.mjs --ingest` (project-specific patterns auto-injected into future
   design prompts). Never retry a recorded repeat-failure pattern.

## Reference files (all inside this skill — copy the whole skill directory on install)

- **`references/operate-mode.md`** — full cycle procedure (Phase 0–7, the 6-question G1
  audit, deploy gates, troubleshooting)
- **`references/replay-repair-loop.md`** — Phase R in depth (R-1/R-2/R-3, artifact table,
  defect catalog, regression state machine)
- **`references/experiment-design.md`** — G3 decision tree, pre/post rules, hypothesis
  spec, plan schema, measurement wiring
- **`references/learnings.md`** — 45 distilled lessons (evidence + generalized form)
- Project side: your status file (`FUNNEL_STATUS.md`), cumulative report
  (`FUNNEL_OPTIMIZATION_REPORT.md`), `funnel-config.json` — including the v2 optional
  keys: `revenue_truth`, `i18n.primary_locale` / `i18n.primary_script_regex`,
  `project.url_pattern`, `replay.prompt_context`
- Repo docs: `docs/architecture.md`, `docs/customization.md`, `docs/faq.md`, demo
  dashboard at `examples/demo/dashboard.html`
