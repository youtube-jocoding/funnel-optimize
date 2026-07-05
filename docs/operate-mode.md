# Operate Mode

> **Moved (v0.2.0)**: the full operate-mode runbook now lives inside the skill so it
> ships with every install:
> **[`skills/funnel-optimize/references/operate-mode.md`](../skills/funnel-optimize/references/operate-mode.md)**
>
> It covers the complete cycle — Phase 0 (workspace/sync gate) through Phase 7, the
> six gates (G0–G5), the 6-question measurement-integrity audit, the bottleneck router,
> deploy gates, and troubleshooting.

Quick reminders that haven't changed:

- **No fixed cadence.** Run `/funnel-optimize` to advance the loop; state decides what
  happens. Winners apply the moment `min_sample_size + p < significance_level` is met
  (window sized by `automation.experiment_window_days`, computed from your DAU during
  Discovery).
- Manual command-line equivalents:

```bash
node scripts/funnel-automation/collect-data.mjs            # Phase 1 (uses experiment_window_days)
node scripts/funnel-automation/evaluate-experiment.mjs     # Phase 1 decision (--kill to stop manually)
node scripts/funnel-automation/audit-replays.mjs           # Phase R-1 deterministic audit (zero API cost)
node scripts/funnel-automation/analyze-replays.mjs         # Phase R-2 vision analysis (needs GEMINI_API_KEY)
bash scripts/funnel-automation/orchestrate-triple-agent.sh # Phase 3 (only when gates pass)
node scripts/funnel-automation/implement-experiment.mjs    # Phase 4
node scripts/funnel-automation/archive.mjs                 # Phase 7 (also re-renders dashboard.html)
```
