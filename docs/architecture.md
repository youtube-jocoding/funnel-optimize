# Architecture

## v2: Two tracks + six gates

Since v0.2.0 the pipeline is organized as **two tracks** guarded by **six gates**
(distilled from 15 real operating cycles — see
[`skills/funnel-optimize/references/learnings.md`](../skills/funnel-optimize/references/learnings.md)):

- **Track A — replay repair loop (Phase R)**: always on, no gate. Deterministic layout
  audit + vision analysis + same-day fix & verify. Defects real users hit are always
  worth fixing — and empirically out-earned experiments.
- **Track B — experiments (Phases 3–5)**: run only through the gates — G0 sync
  (analyzed code == deployed code), G1 measurement integrity, G2 bottleneck router
  (measurement / product defect / demand / funnel mechanics), G3 method fit (sample
  volume picks randomized A/B vs pre-registered pre/post), G4 ship on real revenue only,
  G5 judgment-window discipline.

Full procedure: [`skills/funnel-optimize/references/operate-mode.md`](../skills/funnel-optimize/references/operate-mode.md).

## 7-Phase Pipeline

The pipeline is run on demand (no fixed cadence). Discovery sizes a per-project `experiment_window_days` from your DAU; significance can fire earlier. Each phase has a clear input, output, and decision rule.

### Phase 1: Data Collection + Experiment Evaluation
- **Inputs**: PostHog API, last `experiment_window_days` of events (from config), current `state.json`
- **Outputs**: `weekly-snapshot-{date}.json` (filename retained for backwards compat), `evaluation-result.json`
- **Decision**: `none` / `continue` / `winner_test|control` / `killed`

### Phase 2: Diagnostic Analysis
- **Inputs**: snapshot.json
- **Outputs**: appended section in `FUNNEL_OPTIMIZATION_REPORT.md`
- **Done by**: Claude Code reading snapshot + writing structured analysis

### Phase 3: Triple-Agent Experiment Design
- **Inputs**: snapshot, evaluation, history, config
- **Outputs**: 3 proposals (claude/codex/gemini), 1 selected experiment plan
- **Decision**: 2-Layer evaluation (Layer 1 auto-score + Layer 2 AI PM)

### Phase 4: Experiment Implementation
- **Inputs**: experiment-plan.json
- **Outputs**: code changes applied, PostHog feature flag created
- **Safety**: build validation + auto-rollback on failure

### Phase 5: Result Analysis (only when experiment ends)
- **Inputs**: variant CTRs, statistical test
- **Outputs**: Ship / Extend / Kill decision in report
- **Critical rule**: judge by **real revenue**, not proxy CTR

### Phase 5-C: Code Cleanup (Kill or Ship)
- Remove `useExperiment()` calls
- Keep only the winning variant code
- Disable PostHog flag

### Phase 6: Growth Loop (quarterly)
- Evaluate Viral / UGC / Usage / Referral / Collaboration loops

### Phase 7: Archive + Commit
- archive.mjs writes a per-cycle report + re-renders dashboard.html
- git commit + PR (branch `funnel/{flag-key}`)

### Phase R: Session-Replay Repair Loop (always on)
- **R-1** `audit-replays.mjs`: renders rrweb sessions at each user's recorded viewport,
  measures the DOM for deterministic defects (midword breaks, control wraps, overflow,
  tiny tap targets, i18n leaks), tracks **verified-fixed / regression** across runs in
  `.funnel-state/layout-audit-state.json`. Zero API cost.
- **R-2** `analyze-replays.mjs`: friction-prioritized sessions → video + high-DPI stills
  → multimodal LLM (Gemini) for what the DOM can't measure. R-1's measurements are
  injected into the prompt.
- **R-3**: triage (artifact table, prod-probe-before-fix) → P0 same-day fix →
  render-verification matrix → deploy → confirm disappearance next audit.
- Guide: [`skills/funnel-optimize/references/replay-repair-loop.md`](../skills/funnel-optimize/references/replay-repair-loop.md)

## Triple-Agent Architecture

```
                    ┌────────────────┐
                    │ funnel-config  │
                    │ + snapshot     │
                    │ + state        │
                    └────────┬───────┘
                             │
        ┌────────────────────┼────────────────────┐
        ▼                    ▼                    ▼
  ┌──────────┐         ┌──────────┐         ┌──────────┐
  │ Claude   │         │ Codex    │         │ Gemini   │
  │ (req'd)  │         │ (opt)    │         │ (opt)    │
  └────┬─────┘         └────┬─────┘         └────┬─────┘
       │                    │                    │
       ▼                    ▼                    ▼
  proposal/claude/    proposal/codex/    proposal/gemini/
  (analysis,          (analysis,          (analysis,
   discovery,          discovery,          discovery,
   plan.json)          plan.json)          plan.json)
       │                    │                    │
       └────────────────────┼────────────────────┘
                            ▼
              ┌──────────────────────────┐
              │ Layer 1: auto-scoring    │
              │ (compare-proposals.mjs)  │
              │ — 100 points across      │
              │   completeness, schema,  │
              │   code, guardrails, etc. │
              └────────┬─────────────────┘
                       ▼
              ┌──────────────────────────┐
              │ Layer 2: AI PM judgment  │
              │ (synthesize-winner.sh)   │
              │ — 6 dimensions, can      │
              │   flip Layer 1 ranking   │
              └────────┬─────────────────┘
                       ▼
                  experiment-plan.json
                  (selected winner)
```

## Why Triple-Agent?

- **Single agent has blind spots**. Claude tends toward conservative structural changes; Codex toward bold UX redesigns; Gemini toward copy/framing variations.
- **Competition exposes mistakes**. Layer 2 has historically caught dark-pattern proposals (e.g. fake discounts) that Layer 1's automated scoring rated highly.
- **Optional fallback**. If only Claude is installed, the pipeline runs single-agent (Layer 2 still applies).

## State Files

```
.funnel-state/
├── state.json                    # active experiment + history
├── latest-snapshot.json          # most recent collection
├── weekly-snapshot-YYYY-MM-DD.json
├── evaluation-result.json        # Phase 1 output
├── experiment-plan.json          # Phase 3 winner
├── implementation-summary.json   # Phase 4 output
├── patterns.json                 # accumulated learning
├── layout-audit-state.json       # Phase R-1 regression memory (verified-fixed / regression)
├── replays/{id}/                 # Phase R artifacts (webm, stills, timeline, defects, analysis)
└── proposals/
    ├── claude/
    ├── codex/
    ├── gemini/                   # (or antigravity/ — any installed CLI agent)
    ├── comparison-result.json    # Layer 1 scores
    └── next-candidate.json       # 2nd place (preserved for the next cycle)
```

## Code Modules

| File | Responsibility |
|------|----------------|
| `lib.mjs` | PostHog client, env, state, security scanner, guardrail validator |
| `discover.mjs` | Discovery mode (D-1~D-4) |
| `collect-data.mjs` | Phase 1 data |
| `evaluate-experiment.mjs` | Phase 1 decision |
| `compare-proposals.mjs` | Phase 3-D Layer 1 |
| `implement-experiment.mjs` | Phase 4 |
| `archive.mjs` | Phase 7 |
| `feedback-loop.mjs` | Pattern accumulation |
| `orchestrate-triple-agent.sh` | Phase 3 orchestrator + CLI fallback |
| `run-{claude,codex,gemini}-agent.sh` | Per-agent runners |
| `synthesize-winner.sh` | Layer 2 |
| `render-dashboard.mjs` | Visual funnel dashboard (HTML output) |
| `audit-replays.mjs` | Phase R-1 deterministic replay audit + regression tracking |
| `layout-audit.mjs` | DOM/CSSOM defect measurement library (defect catalog) |
| `analyze-replays.mjs` | Phase R-2 vision analysis (video + stills → Gemini) |
| `replay-lib.mjs` | PostHog replay listing/decoding/rendering (rrweb + headless Chromium) |
| `gemini-video.mjs` | Gemini Files API video-understanding helper |
