# Operate Mode — the full cycle (Phase 0–7 + R)

> The detailed procedure for each `/funnel-optimize` run. The skeleton is the six gates
> (G0–G5) from SKILL.md. Cadence is data-driven, not calendar-driven: run it to advance
> the loop; state decides what happens.
> Principle: **experiments only through gates, repair (Phase R) always, measurement
> integrity before every interpretation.**

## Phase 0 — workspace & sync gate (G0)

Every diagnosis is only valid if the code you analyze is the code that is deployed.
Skipping this caused two real misdiagnoses (reading experiment-hook code on a stale
branch and concluding "the experiment is running" when main had already removed it;
starting a cycle on a checkout 49 commits behind).

1. `git fetch` → if the current branch is behind the deploy branch (usually main), start
   a fresh cycle branch from it. Confirm the deploy platform (Pages/Vercel/…) tracks the
   same commit.
2. Check for leftovers from previous sessions: uncommitted changes are either
   improvements worth salvaging (carry as a patch) or stale state files (the *newer
   content* wins — regardless of which branch it sits on).
3. Credential liveness: PostHog keys are required now; payment/cloud tokens are checked
   right before the phase that uses them (owner tokens expire often — check before
   failing, not after).
4. No stale automation lock in `.funnel-state/`.

## Phase 1 — collect + evaluate + unified P&L

```bash
node scripts/funnel-automation/collect-data.mjs          # --days N; defaults to experiment_window_days
node scripts/funnel-automation/evaluate-experiment.mjs   # manual kill: --kill
```

- `collect-data` is driven by config: `funnel.steps`, `optimization_targets[]`
  (impression/click events per KPI), `value_metrics` (LIR/TTV/health). Adding a KPI to
  config makes it collected automatically.
- If `revenue_truth` is configured (`{event, source_property, source_value}`), decision
  queries only count revenue events emitted by the authoritative source — this is the
  pollution-proofing that G1 relies on.
- `evaluate-experiment` actions:

| action | meaning | next |
|--------|---------|------|
| `none` | no active flag experiment | Phase 2 |
| `continue` | experiment collecting | Phase 2 diagnostics only; skip Phase 3 |
| `winner_test` / `winner_control` | significance reached | Phase 5 → 5-C |
| `killed` | manual kill | Phase 5-C → (gates permitting) Phase 3 |

- **"No flag experiment" ≠ "nothing under observation"**: if a pre/post judgment window
  is open (structural or pricing change), run its monitor script alongside — a small
  per-project script that compares weekly windows on the truth metric with
  segment/tier breakdowns (write one per change; keep it in `scripts/`).
- **Unified P&L**: if the project has more than one revenue stream (payments + ads +
  IAP…), compute the weekly total across all of them. A real project watched one stream
  "win" (+$15/wk) while another silently collapsed (−$50/wk) for weeks — visible only in
  the combined P&L. **Removing something has an opportunity cost that only shows up in
  the total.**
- Chronic measurement failures (e.g. a TTV query timing out for 8 straight weeks) get
  re-recorded as action items every cycle — never silently skipped.

## G1 — measurement integrity gate (6 questions before trusting any number)

Every expensive mistake across 15 reference cycles was a decision made on polluted
numbers (a P0 89% polluted by testers, a 650% conversion rate, a "control wins" that was
a fallback artifact).

| # | Question | Failure case → remedy |
|---|----------|----------------------|
| 1 | Do this KPI's numerator/denominator events **still exist in the code**? | KPI hit 0% and looked like a regression — the surface had been deliberately removed. `git log -S '<event>'`, then **retire the KPI** (remove from config, record why) |
| 2 | Is the revenue event **server-side ground truth** (webhook), filtered from client emissions and internal/tester traffic? | A client-side revenue event fired on free tester runs → 89% pollution. Emit from the server, tag a `source` property, filter in the collector (`revenue_truth`) |
| 3 | Do platform flags match code state? (**zombie-flag sweep**) | A flag with zero code references stayed active and kept bucketing traffic → each cycle, diff enabled `funnel-exp-*` flags against code references |
| 4 | Is variant attribution filtered to **after flag created_at**? | Events before flag creation got tagged 'control' by the hook's default fallback — a fake "control wins" |
| 5 | Are newly added events **verified to arrive in production**? | An impression event fired before the analytics SDK loaded → 100% silent loss. Launch = deploy + confirmed arrival in prod |
| 6 | Are proxies labeled as proxies, separate from truth metrics? | A proxy at +169% (p=0.0006) with $0 actual revenue — proxies diagnose, never judge |

If any fails: **draw no conclusions from that number — fix the measurement instead.**
That fix is often the highest-ROI work of the cycle.

## Phase 2 — diagnosis + G2 bottleneck router

From `.funnel-state/latest-snapshot.json` (or your snapshot file):

1. Step-by-step funnel conversion + the biggest drop
2. Cohorts: device / language / referrer
3. Value metrics: LIR, TTV, health rollup (**Stuck** is the tech-defect indicator)
4. KPI dashboard (current/target/trend) + guardrails (error rate, refunds/disputes)
5. **Surface matrix — reach × conversion** for every surface leading to the same goal.
   When one surface reaches 99% of users and converts 0.08%, and another reaches 3% and
   converts 4.7%, the next lever is obvious (expand the high-converting surface's reach).

Append findings to the cumulative report (exact numbers, revenue-denominated impact).

**G2 — classify the bottleneck.** The diagnosis output is a classification, and the
classification picks the track:

| Signal | Classification | Route |
|--------|---------------|-------|
| KPI looks impossible, event/flag hygiene fails | **Measurement** | Fix G1 first. No experiments |
| Stuck ↑, error events, rage clicks, replay defects, one cohort collapsed | **Product defect** | **Track A: Phase R repair loop** (no gate, immediately) |
| Clean measurement but conversion ≈ 0 for weeks, bottom ratings, would-pay ≈ 0 | **Demand / product value** | Stop funnel experiments. Product-value track (quality work, user-feedback engine). Optimize conversion only after there's something worth buying |
| Measurement clean + product works + a specific step converts asymmetrically | **Funnel mechanics** | **Track B: G3 → Phase 3 design** |

> Reference case: after 7 weeks of ~$0 revenue on clean measurement, the team finally
> reclassified the bottleneck as "would-pay ≈ 0 at 2.2★" — paused all monetization
> experiments, built a review/quality engine, and only then did paid relaunch produce
> revenue. **Funnel optimization only works on products people want.**

## Track A — Phase R repair loop

Always on. Full guide: `references/replay-repair-loop.md`. Summary: R-1 deterministic
audit (every cycle, zero cost) → R-2 vision analysis (per cycle / after deploys) → R-3
triage · fix · render-verify · deploy · confirm verified-fixed.

## Track B — G3 → Phase 3 experiment design

**Skip Phase 3 this cycle if any of these hold:**
- Phase 1 returned `continue` (an experiment is running)
- **G5: a judgment window is open** — overlapping a new change contaminates the
  measurement
- G2 classified the bottleneck as anything other than funnel mechanics
- G3 says the sample can't support a valid experiment (→ `references/experiment-design.md`
  for the pre/post alternative)
- G1 failed

> "One experiment per cycle" is not a goal. In the reference deployment, more cycles
> were spent on repair/measurement/observation than on experiments — and that was
> correct.

**Triple-Agent design** (when gates pass): Claude's own analysis (opportunity solution
tree, assumption mapping, PM/designer/engineer perspectives) + optional CLI agents in
parallel (Codex, Gemini CLI or Antigravity; 30-min timeout; auto-skip when missing),
each writing `analysis-report.md`, `discovery.md`, `experiment-plan.json` to
`.funnel-state/proposals/{agent}/`. Then two-layer evaluation:

```bash
node scripts/funnel-automation/compare-proposals.mjs      # Layer 1: structural auto-score (100 pts)
bash scripts/funnel-automation/synthesize-winner.sh       # Layer 2: strategic PM judgment (can veto/synthesize)
```

Layer 2 can flip Layer 1's ranking — auto-scores validate form, not strategy (Layer 2
has disqualified top-scored proposals for deception gray zones and unmeasurable designs
multiple times). Hybrid synthesis is allowed. Losing agents' good ideas go to
`next-candidate.json`.

Hypothesis requirements (2+ psychology effects, deception gate, XYZ, schema):
`references/experiment-design.md`.

## Phase 4 — implement + deploy gates

```bash
node scripts/funnel-automation/implement-experiment.mjs   # old_code uniqueness, security scan, auto-rollback
npm run build   # your project's build command
```

Deployments mix in dependencies outside the code. Order matters:

1. **Owner-gated ordering**: external resources (e.g. a payment Price object) → backend
   env/deploy → **then** frontend display. Reversed order shows users a price/feature
   that doesn't exist — deception by accident.
2. **Post-deploy E2E is part of the pipeline**: run the critical-path E2E immediately
   after deploying. A reference incident: one optional checkout parameter that depended
   on an unaccepted dashboard ToS turned every checkout into a 500 — self-E2E caught it
   in minutes; traffic was rolled back in 30 seconds.
3. **Optional features on critical paths must fail open** (try → degrade). Never let an
   add-on kill the main flow; never assume external account state.
4. **New events count as launched only when verified arriving in prod** (G1-5).
5. **Render verification before claiming done**: UI changes are checked at
   320/360/384px (+ discovered viewports/locales), headless render + screenshot
   eyeballing. A passing build is not "done".

## Phase 5 — analysis → Ship / Extend / Kill

1. Statistics: power (needed n ≈ 16·p(1−p)/MDE²), confidence intervals, per-segment
   effects (Simpson's paradox), external factors (traffic anomalies)
2. Re-check attribution traps: created_at filter (G1-4), truth events joined to variants
   via pre-wired metadata pass-through
3. **G4 ship gate: judge on the truth metric (real revenue) only.** However significant
   the proxy is, zero revenue is a Kill. Proxies explain mechanisms.
4. Extend only within `max_experiment_days`; at expiry, force the judgment on the truth
   metric.

Record learnings in the cumulative report, then:
```bash
node scripts/funnel-automation/feedback-loop.mjs --ingest    # accumulate patterns (--format prompt to extract for agents)
```

## Phase 5-C — code/flag cleanup (mandatory after Kill/Ship)

1. **Verify** flag deactivation (dashboard/API — don't trust automation): zombie flags
   keep splitting traffic and polluting analysis
2. Remove `useExperiment()` branches: Kill → keep control; Ship → keep test. Delete
   experiment-isolated files or merge them into the main source
3. Build + update state (`active_experiment: null`, history entry with result & reason)
4. **KPI lifecycle check**: if the experiment removed a surface, retire its KPI (G1-1)

## G5 — judgment-window discipline

While a pre/post observation window is open (structural/pricing change awaiting
judgment):
- No new changes to the same surface/metric (bug fixes & measurement hygiene allowed —
  but **recorded**, so the judgment can account for them as confounds)
- The judgment date and criteria are **pre-registered at change time**. Never move the
  goalposts mid-window
- Interim checks observe only; intervene early only on guardrail violations
  (refunds/errors/cannibalization)

## Phase 6 — growth loops (quarterly)

Evaluate the five loop types (viral / UGC / usage / referral / collaboration). Start
from cohort asymmetries — e.g. if viral *recipients* convert at 50–70% while share
*initiation* sits near 1%, the lever is the initiation trigger, not the landing.

## Phase 7 — archive + status + commit/PR

```bash
node scripts/funnel-automation/archive.mjs    # writes docs/funnel-archive/{date}.md + index,
                                              # and re-renders dashboard.html as its final step
```

1. Update the status file: last run / phase / active changes / next planned decision
   (with pre-registered judgment dates) / North Star & KPI tables / one run-log row
2. Commit hygiene: **selective adds** — exclude snapshots, logs, screenshots, scratch.
   Avoid `git add -A` (a committed worktree symlink once caused `npm ci` to wipe the
   main tree's node_modules; note `dir/` gitignore patterns don't match symlinks — add
   `/dir` too)
3. PR: cycle branch → main. Body: summary / measurements / decisions / next. Separate
   product fixes from docs/state commits where practical

## Troubleshooting

| Problem | Fix |
|---------|-----|
| PostHog API errors | `.env` `POSTHOG_API_KEY` / `POSTHOG_PROJECT_ID`. The query API (`POSTHOG_HOST`) and the replay API (`POSTHOG_APP_HOST`) are **separate envs** |
| old_code match failure | Re-read the target file; match the exact string incl. whitespace |
| Build failure | Auto-rolled back. Fix `new_code` in the plan and re-run |
| Experiment stuck on `continue` | Check `min_sample_size` / window in config + revisit G3 (the randomized A/B may be underpowered by design) |
| Agent timeouts | `multi_agent.timeout_seconds` (default 1800s). 10–20 min per agent is normal |
| Headless Claude write permissions | `run-claude-agent.sh` needs `--permission-mode bypassPermissions` |
| CLI agents can't read `.funnel-state/` | `.gitignore`-based access blocks — use cat fallbacks or ignore exceptions |
| Replay renders garble non-Latin text | Install system fonts (e.g. Noto CJK) — without them line-break measurement itself is wrong |
| CI fails ultra-fast (~40s) | Suspect infra/transient first: reproduce with a clean build, then re-push |
