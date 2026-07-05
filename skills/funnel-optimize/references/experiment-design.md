# Experiment Design — method choice · hypothesis spec · measurement wiring

> Rules for Track B (experiments). The order matters: **① the sample size picks the
> method → ② the hypothesis must pass mechanism + ethics gates → ③ measurement wiring is
> finished before launch.**

## G3 — method-fit decision tree (the sample picks the method)

Start from the **weekly volume of the truth metric** you will judge on (usually real
revenue) — not proxy volume. Discovery already computed
`experiment_window_days = ceil(min_sample_size / DAU)` for impression-level power; G3
adds the judgment-level reality check:

```
W = weekly truth-metric count
  W ≥ ~100   → randomized A/B is viable (1–3 weeks for medium effects)
  20 ≤ W <100 → randomized A/B only for LARGE effects over 2–4 weeks;
                a structural change + pre/post is usually superior
  W < ~20    → randomized A/B effectively impossible at the judgment level.
               Deterministic structural change + pre-registered pre/post sequential
               (or a learning-only experiment judged on direction + guardrails, never shipped on proxies)
  W ≈ 0      → not an experiment problem: reroute via G2 (demand/product track)
```

- The math: needed n per group ≈ 16·p(1−p)/MDE². At p=0.1% and a +50% relative effect,
  that's ~640k impressions per group. **Five consecutive experiments died unjudgeable at
  a ~6–10 payments/week scale** — that's why this tree exists.
- **Randomizability check**: can the mechanism actually assign the variable per-user at
  random? If a deterministic flow drives the variable (e.g. a decline-then-discount
  ladder decides who sees which price), an A/B is invalid by construction — a real
  pricing A/B was retired after two days for exactly this. Design it as pre/post.

### Pre/post sequential rules (the low-traffic workhorse)

1. **Pre-register at deploy time**: ① judgment date (typically a 2-week window) ②
   judgment metric (weekly truth metric, buyers) ③ KEEP/REVERT thresholds (e.g. "net
   revenue ≥ baseline AND buyers up") ④ the baseline numbers — written into the status
   file. Never change criteria mid-window.
2. **A monitor script per change**: automate the weekly window comparison
   (tier/segment breakdowns included). Interim checks observe only; intervene early only
   on guardrail violations (refunds/errors/cannibalization of existing tiers).
3. **One change per window** (G5). Overlap means you'll never know which change did it.
4. **Document the revert procedure with the change** (env swap, one display line…) —
   easy reversal is good design.
5. Cross-check seasonality/traffic anomalies against daily trends.

### Randomized A/B rules

- Flag naming `funnel-exp-YYYYMMDD-name`, even traffic split,
  `max_concurrent_experiments: 1`.
- **Variant attribution wiring (required before launch)**:
  - `experiment_key` / `experiment_variant` properties on client events.
  - **The variant must reach the server-side truth event** — pass it through checkout
    metadata (client → payment session metadata → webhook → server event). Without this
    you cannot split checkout→paid by variant, and the judgment is impossible (real
    case).
  - Filter analysis to **after flag created_at** — the hook's 'control' default fallback
    tags pre-flag events as control and fabricates a "control wins".
  - For cohort-gating flags prefer **boolean rollouts** over multivariate (a 90/10
    multivariate flag once broke and sent everyone to control).
- Early stopping per config (min days + sample + significance). At
  `max_experiment_days`, force the judgment on the truth metric.

## Hypothesis spec

**XYZ form**: "We believe [change X] will move [metric Y] from [current → target Z],
because [data/mechanism]."

Required elements:

1. **2+ psychology effects combined, explicitly** — single-effect hypotheses were a
   repeat-failure pattern. Record each effect's mechanism + where it lands in the
   surface. (Use the project's psychology playbook if present; otherwise standard
   catalog: curiosity gap, loss aversion, anchoring, social proof, Von Restorff,
   Zeigarnik, identity consistency, authority…)
2. **Deception gate (auto-disqualify)** — four principles: ① users can judge for
   themselves ② no forced abandonment ③ complete, unbiased information ④ no pressure.
   Auto-disqualify patterns (17-item checklist, KFTC-derived, universally applicable):
   fake discounts (fabricated strikethrough prices), fake countdowns/time limits, fake
   stock/demand, fake other-customer activity, disguising paid results as free,
   confirmshaming. The structural validator (`validateGuardrails`) detects fake-discount
   patterns automatically; violations = DISQUALIFY in Layer 2.
   - Boundary rule: **every factual claim in copy must be backed by a code invariant**
     ("won't show again today" = an actual frequency cap). Maximize persuasion within
     honesty — deception buys short-term clicks and sells your ratings and revenue
     (measured: a dark-pattern era bottomed at 2.2★ and $0).
3. **Structure > copy** — no copy-only changes (repeat failure). Pair with
   position/timing/new-surface/flow changes. New surfaces must register existing-surface
   metrics as guardrails (cannibalization watch).
4. **Guardrails, explicit** — at minimum: adjacent metrics non-inferior (e.g. share CTR
   ≥ −30%), error rate 0, refunds/disputes.
5. **Consult accumulated learnings** — read `references/learnings.md` and
   `feedback-loop.mjs --format prompt` before designing; never retry recorded
   repeat-failure patterns.

## experiment-plan.json schema

```json
{
  "action": "implement",
  "hypothesis": "full XYZ hypothesis",
  "opportunity": "the opportunity chosen from the tree",
  "assumption_category": "Value|Usability|Viability|Feasibility|Ethics",
  "assumption_risk": "High|Medium|Low",
  "target_kpi": "<a kpi key from funnel-config optimization_targets>",
  "flag_key": "funnel-exp-YYYYMMDD-short-name",
  "experiment_name": "name",
  "description": "description",
  "variant_description": { "control": "...", "test": "..." },
  "code_changes": [
    { "file": "<one of guardrails.allowed_files>", "description": "...",
      "old_code": "exact unique string in the file", "new_code": "valid code" }
  ],
  "success_metric": {
    "event_numerator": ["<truth-metric event>"],
    "event_denominator": "<impression event>",
    "target_lift": 30
  },
  "estimated_duration_days": 7,
  "measurement_wiring": {
    "server_truth_attribution": "how the variant reaches the server truth event (metadata pass-through…)",
    "flag_created_at_filter": true,
    "new_events_prod_verified": "plan for confirming new events arrive in prod"
  },
  "discovery_context": {
    "cohort_insight": "the Phase 2 data this is grounded in",
    "psychology_effects": [
      { "effect": "name", "mechanism": "one line", "surface_application": "where/how in code" }
    ],
    "dark_pattern_check": {
      "principle_1_user_judgment": "...", "principle_2_no_forced_abandonment": "...",
      "principle_3_unbiased_info": "...", "principle_4_no_pressure": "...",
      "specific_patterns_checked": ["no fake discount", "no fake time limit", "no fake social activity"],
      "copy_claims_backed_by_code": "list of factual copy claims ↔ the code invariants backing them"
    }
  }
}
```

(For pre/post changes, replace `flag_key` with a pre-registered
`judgment: {date, metric, keep_threshold, revert_procedure, baseline}`.)

## Ship / Extend / Kill

| Condition | Decision |
|-----------|----------|
| **Truth metric** (real revenue) significantly up + guardrails pass | Ship |
| Not significant + underpowered + within max days | Extend |
| Proxy up, truth metric flat/zero | **Kill** (no matter how significant the proxy) |
| Guardrail violation (adjacent metric collapse, errors, refunds) | Kill |

Cleanup after Kill/Ship (5-C) is in `references/operate-mode.md` — notably: verify flag
deactivation (no zombies), remove branches, retire KPIs of removed surfaces, record
learnings + `feedback-loop.mjs --ingest`.

## Prioritization

- Impact × Risk matrix for assumptions (High × High = test first).
- In the **surface matrix (reach × conversion)**, expanding a high-conversion,
  low-exposure surface is usually the best expected-value lever.
- Preserve losing proposals' good ideas in `next-candidate.json` — the starting point of
  the next cycle.
