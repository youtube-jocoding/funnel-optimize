# Changelog

All notable changes to funnel-optimize will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] — 2026-07-05

Ground-up rework of the operating model, distilled from **15 real operating cycles
(18k+ users)** on the reference deployment. v1 produced one experiment per cycle; the
field data showed most revenue-relevant improvements came from **repairing defects real
users hit** — and forced experiments died unjudgeable (tiny samples, polluted
measurement, absent demand). v2 encodes that.

### Added

- **Two tracks + six gates** (new skill core):
  - Track A — **session-replay repair loop (Phase R)**, always on, no gate
  - Track B — experiments, gated by G0 (analyzed code == deployed code), G1
    (measurement-integrity 6-question audit), G2 (bottleneck router: measurement /
    product defect / demand / funnel mechanics), G3 (method fit — weekly truth-metric
    volume picks randomized A/B vs pre-registered pre/post sequential), G4 (ship on real
    revenue only), G5 (judgment-window discipline)
- **Phase R scripts** (ported from the reference deployment, generalized):
  - `audit-replays.mjs` — deterministic layout audit: renders rrweb sessions at each
    user's recorded viewport, measures the DOM (midword_break, control_wrap,
    viewport_overflow, overlap, clipped_text, tiny_tap_target, i18n_leak,
    heading_multiline), tracks **verified-fixed / regression** across runs. Zero API cost
  - `layout-audit.mjs` — the defect-measurement library (+ promote-to-deterministic rule)
  - `analyze-replays.mjs` — friction-prioritized sessions → video + high-DPI stills →
    Gemini vision analysis, with R-1 measurements injected into the prompt
  - `replay-lib.mjs` (PostHog replay decode/render) + `gemini-video.mjs` (Files API) +
    `vendor/rrweb.min.js`
- **Self-contained skill**: `skills/funnel-optimize/` now ships SKILL.md + 4 reference
  docs (`operate-mode`, `replay-repair-loop`, `experiment-design`, `learnings`) —
  install copies the whole directory
- **45 distilled lessons** (`references/learnings.md`) replacing the 5 field patterns —
  each with evidence and a generalized form
- New optional config keys: `revenue_truth` `{event, source_property, source_value}`
  (server-side truth filtering in decision queries), `i18n.primary_locale` +
  `i18n.primary_script_regex` (i18n-leak detection), `project.url_pattern` (replay
  session filter), `replay.prompt_context` (product context for the vision pass)
- npm scripts: `audit-replays`, `analyze-replays`; `playwright-core` as an
  optionalDependency (Phase R only)

### Changed

- SKILL.md rewritten (English) around the two-track / six-gate model; D-3 interview
  extended (weekly truth-metric volume, revenue streams, deploy model / owner-gated
  actions)
- `docs/operate-mode.md` and `docs/learnings.md` became pointers into the skill's
  reference docs (content moved so it ships with installs)
- `docs/architecture.md` — v2 overview, Phase R section, new state files & modules
- README — v0.2.0 section, Phase R requirements, `cp -r` install for the full skill dir

### Learnings behind the redesign (highlights)

- The strongest proxy ever recorded (+169%, p=0.0006) still shipped $0 — ship gates are
  truth-metric only
- Five consecutive experiments at ~6–10 payments/week were unjudgeable — sample volume
  now picks the method (randomized A/B vs pre/post)
- A vision model watching compressed replay video missed a nav line-break present in
  every mobile session — pixel-deterministic defects are now measured, not watched
- A client-side revenue event polluted P0 by 89%; a zombie flag kept bucketing traffic;
  a pre-flag default fallback fabricated a "control wins" — hence the G1 audit

[0.2.0]: https://github.com/youtube-jocoding/funnel-optimize/releases/tag/v0.2.0

## [0.1.1] — 2026-05-03

Minor release adding **Claude Code plugin marketplace support** for one-line install via `/plugin marketplace add`.

### Added

- `.claude-plugin/plugin.json` — plugin metadata (name, version, description, author, keywords) per Claude Code plugin spec
- `.claude-plugin/marketplace.json` — single-plugin marketplace catalog so users can install with `/plugin marketplace add youtube-jocoding/funnel-optimize` followed by `/plugin install funnel-optimize@funnel-optimize`
- README badges: release version, GitHub stars, PRs Welcome
- README "Install in Claude Code (10 seconds)" prominent section above manual quickstart

### Changed

- Skill location moved from `skill/SKILL.md` → `skills/funnel-optimize/SKILL.md` per Claude Code plugin convention (allows multiple skills per plugin in future)
- Manual install instructions in README updated to reflect new path

[0.1.1]: https://github.com/youtube-jocoding/funnel-optimize/releases/tag/v0.1.1

## [0.1.0] — 2026-05-03

First public release. Extracted from animalface.site's funnel automation, generalized for any PostHog + Claude Code project.

### Added

- **Discovery mode** (`scripts/discover.mjs`) — 4-phase first-time setup:
  - D-1: Project analysis (framework / language / payment libraries / active components)
  - D-2: PostHog event catalog dump (top by volume / revenue-related / activation-related)
  - D-3: KPI interview prompt generation (for Claude Code to ask user 6 questions)
  - D-4: `funnel-config.json` auto-generation from interview answers
- **Operate mode** — 7-Phase weekly pipeline:
  - Phase 1: `collect-data.mjs` + `evaluate-experiment.mjs`
  - Phase 2: Diagnostic analysis (Claude reads snapshot, writes report)
  - Phase 3: Triple-Agent experiment design (Claude + Codex + Gemini in parallel)
    - Layer 1: `compare-proposals.mjs` automated scoring (100 points across 8 dimensions)
    - Layer 2: `synthesize-winner.sh` AI PM judgment (6 dimensions, can flip Layer 1)
  - Phase 4: `implement-experiment.mjs` (apply code + create PostHog flag + auto-rollback)
  - Phase 5/5-C: Result analysis + code cleanup (remove `useExperiment()`)
  - Phase 7: `archive.mjs` + git commit + PR
- **Triple-Agent orchestration** with optional CLI fallback:
  - Claude required (orchestrator hard-fails without it)
  - Codex/Gemini optional — auto-skipped with `[INFO]` log if not installed
- **Security scanner** in `lib.mjs` `scanForSecurityIssues()`:
  - Detects eval/Function/innerHTML/document.cookie/script-tag/Stripe-key patterns
  - Domain whitelist configurable via `funnel-config.json` `guardrails.allowed_domains_for_redirects`
- **Guardrail validator** in `lib.mjs` `validateGuardrails()`:
  - File whitelist with **glob pattern support** (`src/components/*.tsx`, `src/**/*.tsx`)
  - Dark pattern detection (fake urgency, fake social proof, deceptive buttons)
  - Max code changes limit
- **Cumulative learning** via `feedback-loop.mjs --ingest`:
  - Records Kill/Ship outcomes to `.funnel-state/patterns.json`
  - Past patterns auto-injected into next week's agent prompts
- **Skill packaging** for Claude Code (`skill/SKILL.md`)
  - `/funnel-discover` and `/funnel-optimize` slash commands
- **Docs** — README, architecture, discovery-mode, operate-mode, customization, learnings, FAQ, CONTRIBUTING
- **Case study** — `examples/animalface/` with 7-week retrospective (18,000 users, 5 experiments killed, 1 ship-and-revert, 1 success signal)

### Validated by dogfood

Three rounds of validation against the original animalface.site project caught and fixed real bugs before public release:

- **`collect-data.mjs` healthRollup heuristic** — `funnel.steps.slice(4)` fallback misclassified `offerwall_redirect` (auto-redirect) as user activation, inflating "activated" rate to 73% instead of correct 1.7%. Fix: prefer `value_metrics.lir.events` (activation events by definition) as fallback.
- **`compare-proposals.mjs` i18n coverage check** — Hardcoded ko/en/ja language patterns caused false "Limited i18n coverage" warnings for OSS users with different language sets. Fix: read `config.project.languages` from `funnel-config.json`; skip check entirely for unconfigured projects.
- **`discover.mjs` payment library detection** — Only inspected frontend `package.json`, missing payment SDKs in backend Cloud Run / API services. Fix: scan `backend/`, `server/`, `api/`, `cloudrun/`, `functions/` directories + `.env.example` / `Dockerfile` / `cloudrun.yaml` for STRIPE_/IAMPORT_/TOSS_/PORTONE_/PAYPAL_ prefixes.
- **Layer 2 AI PM judgment validated** — caught a Skip-the-Wait dark pattern that Layer 1 (automated scoring 85/100) missed, demonstrating the strategic value of two-stage evaluation.

### Limitations

- **PostHog only** — Mixpanel / Amplitude / GA4 adapters not yet implemented (v0.2 candidate)
- **No npm package** — install via `git clone` + `cp scripts/`
- **No GitHub Action** — automation triggered manually via Claude Code or cron

### Roadmap

- v0.2: Plugin interface for data sources (Mixpanel, Amplitude, GA4)
- v0.3: npm package + CLI installer
- v0.4: GitHub Action for scheduled automation

[0.1.0]: https://github.com/youtube-jocoding/funnel-optimize/releases/tag/v0.1.0
