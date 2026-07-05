# Phase R — the session-replay repair loop (the product's auto-improvement track)

> Funnel numbers tell you **where** users drop; replays tell you **why**.
> The goal of this track is not an analysis report but a **closed loop**: measure defects
> in real user sessions → fix immediately → verify by rendering → deploy → confirm the
> defect *disappeared* in the next audit (verified-fixed) → watch for regressions.
>
> **Why this track is always-on (no gate)**: the experiment track must pass measurement,
> sample-size and judgment-window gates, but a defect a real user hit is always worth
> fixing. Empirically, across 15 reference cycles the majority of revenue-relevant
> improvements came from this track, not from experiments (upload dead-ends eliminated:
> stuck users 10.6% → 1.0%; a wrong-language value-moment P0; a payer stuck in an
> infinite reload). Before you optimize the funnel with persuasion, remove what
> **breaks** it.

## The triangle at a glance

| Axis | Tool | Catches | Cost | Cadence |
|------|------|---------|------|---------|
| **R-1 deterministic measurement** | rrweb replay render + DOM/CSSOM measurement | Pixel-deterministic defects: layout, tap targets, i18n leaks | 0 (no model) | **every cycle + the day after a deploy** |
| **R-2 vision model** | video + high-DPI stills + multimodal LLM | Flow confusion, perceived loading, copy, visual hierarchy — what the DOM can't measure | API calls | per cycle or after big deploys |
| **R-3 repair execution** | triage → fix → render-verify → deploy → re-audit | Actually closing the loop | dev time | on discovery |

> **The founding lesson**: the first-generation pipeline threw compressed video
> (360px·DPR1 webm) at a vision model and hoped it would notice things → it missed a
> sticky-nav mid-word line break that was present in the first frame of *every* mobile
> session. Vision models are weak on small text and fine visual defects and are at the
> mercy of input resolution. The DOM knows layout *exactly*. **Measure what is
> deterministically measurable; spend the model only on what isn't (context, flow).**

---

## R-1. Deterministic layout audit

```bash
node scripts/funnel-automation/audit-replays.mjs --days 3 --limit 40   # flags: --dpr 2 --shots
```

Renders rrweb sessions headlessly **at each user's recorded viewport** and measures the
DOM/CSSOM (`layout-audit.mjs`). Why the user's viewport: many defects only exist at
specific widths (320/384/landscape) or font scales — a clean desktop repro shows
nothing.

### Defect check catalog (starting set — a living list)

| Check | Definition | Severity |
|-------|-----------|----------|
| `midword_break` | Word broken mid-syllable across lines (visual lines counted via Range.getClientRects(); no whitespace at the break) | always a bug (high) |
| `control_wrap` | nav/button/control label wraps to 2+ lines (word-boundary wraps in body headings are excluded — anti cry-wolf) | high |
| `viewport_overflow` | content wider than viewport → horizontal scroll | high |
| `overlap` / `clipped_text` | element boxes intersecting / text clipped | high/med |
| `tiny_tap_target` | interactive element below tap-size floor | low–med |
| `i18n_leak` | page `lang` ≠ the script of rendered text (e.g. primary-language text on a non-primary page). Config: `i18n.primary_locale` + `i18n.primary_script_regex`; check auto-skips if unset | high |
| `heading_multiline` | h1–h4 at 3+ lines (long locale titles) | low |

**Catalog growth rule (promote-to-deterministic)**: any defect class that a vision model
or a human *missed once and found later* must be promoted to a deterministic check, so
that class never depends on luck again.
- Reference case: a Brazilian user saw primary-language (Korean) fortune labels on the
  English page; the vision model vaguely mentioned "a language switch" → promoted to the
  `i18n_leak` DOM check → the whole class (missing locale content after adding a new
  language) is now caught permanently.
- Promotion test: *"Can this defect be measured from DOM/CSSOM/text?"* If yes, promote.
  (E.g. text painting outside its shrunken box = `scrollWidth > clientWidth` without
  `overflow: hidden`.)

### The regression state machine (the loop's memory)

The state file (`.funnel-state/layout-audit-state.json`) tracks each defect across runs:

```
new → persisting → (fix deployed) → verified-fixed   ← loop closed
                                        ↓ reappears
                                    regression        ← reopened, re-investigate
```

- **verified-fixed** = the defect is absent from real user sessions recorded *after* the
  fix deployed. **"Gone from user screens" is the definition of done** — not "I changed
  the code."
- Regression caveat: the same element+type can reappear in a different context (fixed in
  portrait, re-detected in a landscape session). Check the viewport and record it as a
  separate defect when contexts differ.
- **Cross-session frequency is the priority signal**: a defect in 2+ sessions beats a
  single-session edge case.

Output: `REPLAY_LAYOUT_AUDIT_{date}.md` — 🆕 new / 📊 all open (frequency × severity) /
✅ verified-fixed / 🚨 regression sections.

---

## R-2. Video + stills multimodal (flow & behavior)

```bash
node scripts/funnel-automation/analyze-replays.mjs --days 3 --top 8 [--skip N]
```

1. **Prioritize friction signals**: rage/dead clicks · console errors · quick exits ·
   long stuck periods. Skip no-signal sessions but log the skip (no false sense of
   coverage).
2. Decode rrweb → headless render to **webm** (skipInactive) + **high-DPI (2x) stills** +
   a behavioral timeline.
3. **Inject R-1's measured defects into the prompt** — give the model measurements, not
   the job of re-adjudicating; ask it only for what the DOM can't measure: flow
   confusion, visual hierarchy, perceived loading, copy problems.
4. Multimodal LLM call (video + stills + measured defects) → flow → problems → drop-off
   causes → growth/UX recommendations, as JSON.
5. Synthesis report `REPLAY_ANALYSIS_{date}.md` — deterministic defects (100% trust) on
   top, model synthesis below.

Product context comes from config: `project.name`, `funnel.steps`, KPI names, and the
free-text `replay.prompt_context` (describe your product, key offers, and anything the
model should check — e.g. language consistency of text baked into generated images).

**Grow the prompt like the catalog**: any observation class the model missed once
becomes an explicit checklist item in the prompt. Only classes that *can't* be promoted
to R-1 belong here.

---

## R-3. Repair execution (the discipline that turns analysis into improvement)

### 1) Triage — "is it real?" before any fix

Replay renders contain **artifacts** (fake defects). Verify before touching code:

| Observation | Likely artifact | How to tell |
|-------------|----------------|-------------|
| Broken/missing images | rrweb doesn't capture data:URLs/blobs | Check the src type; if the error-badge/fallback didn't render, real users saw the image fine |
| Emoji as □ (tofu) | renderer lacks emoji fonts | confirm on a real device / prod |
| Weird selector/form values | rrweb's initial snapshot misses browser form restoration | probe prod for the actual state |
| A defect "still" visible | **the session predates the fix deploy** | compare session timestamp vs deploy time — always first |
| Subtle font/wrap differences | headless font metrics differ | judge by measured px, not by eye |

**Rule: probe production before fixing.** "Fixing" an artifact damages healthy code and
hides the real cause.

### 2) Severity routing

| Level | Definition | SLA |
|-------|-----------|-----|
| **P0** | **Blocks the value moment** (the config value-moment event): upload/core-action dead ends, infinite loading, wrong-language core content, payment-path blocks | **fix & deploy same day** |
| P1 | Friction: broken controls, confusing states, missing feedback (user perceives "broken") | this cycle |
| P2 | Cosmetic/edge (landscape tap targets…) | backlog; promote if frequency rises |

Record rejected findings **with reasons** (model suggestions that are dark patterns or
previously disproven levers get explicit rejections) — unrecorded rejections come back
next cycle.

### 3) Fix → verification protocol (what "done" requires)

1. A passing **build** is only the start.
2. Headless render at **the discovered viewport + the standard matrix** (320/360/384px;
   landscape and font-scale variants when relevant).
3. **Measurements and screenshot eyeballing together** — box measurements miss paint
   overflow (nowrap text drawn beyond a shrunken min-width box); screenshots catch what
   measurement can't, measurement corrects what headless fonts fake.
4. **Locale matrix for i18n projects**: at least the longest-title locale + one
   non-default-script locale.
5. Post-deploy prod verification is **timeline-based** — prod may finish intermediate
   states faster than assertions can see them; verify event order, not state snapshots.

### 4) Closing the loop

- Confirm **verified-fixed** in the next R-1 run. If it didn't disappear, the fix didn't
  cover the user's actual conditions — reopen.
- Re-audit the day after big deploys — same-day loops (find → fix → deploy → re-audit,
  even ×3 in one day) are a proven pattern.
- Fix **measurement gaps found during repair** on the spot (an impression event that
  fired before the analytics SDK loaded lost 100% of data — a retry helper fixed it).
  **A new surface counts as launched only when its events are confirmed arriving in
  prod.**

---

## Requirements / environment

- `.env`: `POSTHOG_API_KEY`, `POSTHOG_PROJECT_ID` (R-1). R-2 additionally needs
  `GEMINI_API_KEY` (Google AI Studio key, `AIza…` — an OpenAI `sk-` key will not work).
- Dependencies: `playwright-core` + a cached headless Chromium
  (`npm i -D playwright-core && npx playwright install chromium`; override the binary
  with `REPLAY_CHROME`). Non-Latin-script projects need system fonts (e.g. Noto CJK) —
  without them, line-break measurement itself is wrong.
- Session data: PostHog Session Replay enabled (rrweb blobs). The replay API host is a
  **separate env** (`POSTHOG_APP_HOST`) from the query API. Porting to another replay
  vendor only requires swapping the decoder (replay-lib); the audit/analysis logic is
  vendor-agnostic.
- Outputs: `.funnel-state/replays/{id}/…` + two root reports + the audit state file.

## Adapting to your project

1. The defect catalog's **starting set is valid as-is** (midword/wrap/overflow/tap/i18n
   are web-universal). Add project-specific defect classes as deterministic checks the
   moment you discover them.
2. Configure `i18n.primary_locale` + `i18n.primary_script_regex` if your product has a
   dominant locale whose text must never leak into other locales.
3. Set `project.url_pattern` so session listing filters to your product, and write
   `replay.prompt_context` so R-2 knows what your product is and what to scrutinize.
4. **Define the value moment first** (the funnel-config value-moment event) — it *is*
   the P0 bar: "P0 = anything that prevents reaching this event."
5. The scarcer your traffic, the higher this track's ROI — experiments need samples;
   repair needs a handful of sessions.
