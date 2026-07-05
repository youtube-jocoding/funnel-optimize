# Distilled Learnings (15 operating cycles · 18,000+ real users)

> These are **priors, not laws** — treat each as a hypothesis in a new project and
> re-validate against your own data. But every one of them was paid for with real money
> and time, so don't ignore them without counter-evidence.
> Project-specific patterns accumulate separately via `feedback-loop.mjs --ingest` and
> are auto-injected into design prompts. This file is the **meta-learning** layer above
> that.
>
> Format: **lesson** | evidence | generalized form

## A. Measurement integrity

1. **Never promote a "conversion-looking" event to KPI before auditing where it fires in code** | A checkout event was treated as "payment" for 4 weeks — it actually fired right before the payment-page redirect; a Ship decision was made on it, then reverted | Open the emitting line and document the semantics of every conversion-ish event before using it as a KPI.
2. **P0 (revenue) fires from the server-side authoritative source only** | A client-side revenue event fired on free tester runs too — 89% pollution | Treat client-side revenue events as redundant + polluting; the webhook is the truth.
3. **Tag every trusted event with a `source` property** | Source decomposition later recovered 1 real payment out of 39 polluted events | Pollution will happen; tagging makes retroactive clean aggregation possible.
4. **Alert on arithmetically impossible values** | A 650% checkout→paid rate (numerator > denominator) was the first pollution signal | Have collectors flag invariant violations (rates ≤ 100%, subset ≤ superset).
5. **Lint config event names against the live event catalog** | A retention metric referenced a non-existent event name (typo'd from a rename) and silently under-counted | One typo can silently kill a metric.
6. **Sweep zombie flags; never reuse attribution fields** | A flag with zero code references stayed active and kept bucketing traffic; an experiment-variant field was later reused as a price-tier label, confusing analysis | Diff platform flags against code references every cycle; never overload experiment attribution fields with non-experiment semantics.
7. **Fossil events create false lore** | An event kept firing after its feature was removed — a "98.8% absorption" narrative survived for months on a dead event | Retire or re-document events when their feature dies; don't let an event name drive the story.
8. **KPIs share a lifespan with their surface** | A KPI at 0% was almost misread as a regression — the surface had been deliberately removed | Before panicking at 0%, `git log -S '<event>'`; retire the KPI with a recorded reason.
9. **Instrumentation that fires before the analytics SDK loads is 100% silently lost** | A banner impression fired one-shot from a body-top inline script before the SDK (idle-loaded) existed — verified in prod as never arriving → fixed with a retry helper | Queue/retry until SDK-ready; a new event counts as launched only when confirmed arriving in prod.
10. **Structurally exclude internal traffic (QA/E2E/testers) from P0 aggregates** | During a 100%-tester cohort period, P0 was structurally dark — "zero revenue" wasn't a signal | Separate internal cohorts by flag/source; your own traffic polluting your own metrics is the most common trap.

## B. Experiment design

11. **Never ship on a proxy — the strongest proxy ever recorded still shipped $0** | Proxy +169%, p=0.0006, while real revenue was Control 3 / Test 0; all 40 test-side checkout entrants paid nothing (P≈0.004, not noise). A separate +521% CTR "win" was shipped and reverted | The ship gate is the truth metric alone; proxies explain mechanisms.
12. **If the terminal event is rare, a randomized A/B at that level is impossible — compute power first** | At ~6–10 payments/week, five consecutive experiments were unjudgeable (0/N floors, n=1 noise) | Needed n ≈ 16·p(1−p)/MDE². If the answer is "months", change the method (structural change + pre/post).
13. **Randomizability decides the method** | A deterministic modal drove the price ladder, so a randomized price A/B was retired after two days as unjudgeable; pre/post weekly windows replaced it | If the mechanism can't randomly assign the variable, an A/B is waste by construction.
14. **Copy-only changes are a repeat-failure pattern; escalate to structure — but watch new surfaces for cannibalization** | Three consecutive CTA-copy failures (codified thereafter); a new premium surface absorbed the share surface (−50%) and was killed | After N copy failures on a metric, switch to position/timing/surface/flow; register existing-surface metrics as guardrails for any new surface.
15. **Hypotheses need 2+ psychology effects and an automatic deception disqualifier** | Single-effect hypotheses failed five weeks straight; competing agents' proposals were disqualified twice for fake discounts/fake locks | Enforce effect-combination and an ethics checklist (fake urgency/scarcity/discounts/misdirection) as auto-fail rules in scoring.
16. **Measure price elasticity before discounting — if demand is inelastic, price is not the lever** | A −40% discount shown to 3,506 users produced 3 clicks (0.086%); the bottleneck was purchase consideration (~0.3%), not price | If demand ignores price, the lever is value-proof; also compute unit economics under fixed payment fees before going ultra-low.
17. **Stage-gated cohorts are self-selected — never read population effects from them** | "Users who reached the discount stage" were, by construction, exactly the users who rejected the full price — useless for population elasticity | Don't infer population parameters from cohorts filtered by a funnel stage.
18. **Judgment-window discipline: one change per window** | With six live changes inside one judgment window, all new experiments were frozen — correctly | If an unresolved change is being measured, no new experiments on that surface; bug fixes/measurement hygiene allowed but recorded.
19. **Preserve the price anchor — discount secondary tiers, not the headline price** | Cutting only win-back/repeat tiers kept full-price sales intact with no cannibalization signal | Without verified elasticity, cutting the headline price is voluntarily donated margin.
20. **Prefer boolean rollouts for cohort gates; filter attribution to after flag creation** | A 90/10 multivariate flag misfired and sent everyone to control; the hook's 'control' default fallback tagged pre-flag events and fabricated a "control wins" | Multivariate flags fail in surprising ways; created_at filtering kills the fallback artifact.

## C. Replay → repair loop

21. **Vision models miss pixel-deterministic defects — pair them with measurement** | The video-only first generation missed a nav mid-word line break present in the first frame of every mobile session → deterministic DOM audit was born | Qualitative review (model) + deterministic audit (real-viewport render + DOM measurement), always as a pair; the latter is the regression gate.
22. **Replays render artifacts — probe production before fixing** | Broken images = uncaptured data-URLs; □ glyphs = renderer font gaps; wrong selector values = pre-restoration snapshots. All looked like real defects | Never start a fix before reproducing on production.
23. **Any real defect that slipped past qualitative review gets a deterministic detector** | A wrong-language value-moment P0 was found *by luck* during screenshot eyeballing → promoted to an `i18n_leak` DOM check | Defects caught by luck must become defects caught by measurement.
24. **Persist audit state across runs to judge verified-fixed / regression** | State-file diffing distinguishes "fixed and gone from real sessions" (loop closed) from "fixed but back" (regression alarm) | Done = disappeared from user screens, not "code changed".
25. **Fallback UI gated on the failed value renders nothing** | The spinner/error panel lived inside an `imageUrl &&` container, so onerror had nothing to draw — one user retried for 35 minutes | Drive the failure path for real and watch the fallback render; never condition the fallback on the thing that failed.

## D. Deploy & operations safety

26. **Optional features on critical paths must fail open (try → degrade)** | One optional checkout parameter, dependent on an unaccepted dashboard ToS, turned every checkout into a 500 for 10 minutes | An add-on's failure must never kill the main flow; drop the parameter and retry.
27. **Post-deploy E2E is part of the pipeline — it saved production twice** | Self-E2E caught the outage above within minutes (zero real-user damage); a separate pre-launch E2E caught a missing backend whitelist for a new locale | A passing build is not deploy verification.
28. **Roll back first, fix second** | Traffic rolled to the previous revision in 30 seconds, then the graceful fallback was coded, redeployed, verified | Keep an instant-rollback path and use it without hesitation.
29. **Order multi-step deploys so every intermediate state is safe for users** | External price object → backend env → frontend display. Reversed, users see a price that doesn't exist (bait) | Write down *why* the reverse order is forbidden (which intermediate state is deceptive).
30. **Ultra-fast CI failures are infra until proven otherwise** | A ~40s fail; a clean reproduction build passed; re-push passed | Reproduce cleanly before blaming the code.
31. **Validators need precise signatures for the bad state** | An ad SDK inserts helper elements regardless of the setting being checked — the detector false-alarmed until given precise signatures | Detect violations by signatures that distinguish them from harmless byproducts.

## E. Strategy

32. **If funnel experiments move proxies but revenue stays ~0 for weeks, the bottleneck isn't the funnel** | Six straight weeks of result-page experiments all failed on revenue; reclassifying to demand/product-quality (and pausing monetization A/Bs) was the correct move | Repeated failure means re-classify the problem upstream, not push harder on the same surface.
33. **With would-pay ≈ 0, every conversion optimization has a ceiling of zero** | All monetization A/Bs during a 2.2★, would-pay≈0 period were void; revenue only appeared after quality work and relaunch | Build something worth buying first; resume monetization levers after quality metrics recover.
34. **Unify revenue accounting — a local win can hide a bigger loss** | Payments revived (+$15/wk) while ads collapsed (−$50/wk): total −69%, visible only in the first unified P&L | All streams in one weekly P&L; removal decisions have opportunity costs that only the total reveals.
35. **In the surface matrix (reach × conversion), high-conversion·low-exposure surfaces are the biggest untapped lever** | A sample-report surface converted 4.69% to paid vs a modal's 0.08% — but reached only 3.3% of users → became the top lever | Lay every surface leading to the same goal side by side as reach × conversion.
36. **Viral has two separate metrics: recipient conversion and share initiation** | Recipient CTA clicks ran 56–70% (strong) while share initiation stayed ~1% (five failed experiments) | Diagnose K-loops on both; the weak one is the bottleneck.
37. **Build retention on observed behavior, not assumptions** | "75% of returning users re-upload" (measured) → a local-history strip + buyer email ladder instead of a signup gate | Amplify the repeat behavior users already exhibit.

## F. Process & agent operations

38. **Verify local == origin before diagnosing — stale checkouts create ghost work** | Twice, a behind checkout led to re-discovering already-fixed problems (once 49 commits behind) | Cycle start = fetch + branch from the deploy branch. "Analyzed code == deployed code" underpins every diagnosis.
39. **Reconcile documents/lore against live behavior — unverified narratives don't get to drive decisions** | A status doc said a feature was "awaiting deploy" when it was live; a core "absorption" narrative was wrong for months | Periodically test the status file's key claims against reality.
40. **"Done" requires evidence rendered under real conditions** | A build passed while the nav painted over menu links (invisible to box measurements, caught by screenshot); an earlier "done" report had fixed the hero while the nav stayed broken | UI: render at 320/360/384px (+locale/font-scale) and eyeball screenshots; measurement and eyes cover each other's blind spots.
41. **After fixing a bug, sweep sibling files/layers for the same class** | A new locale's missing content recurred in a *different* content file after the translation file reached parity — same class as an earlier backend whitelist near-miss | Partial parity is a trap; grep the class, then checklist it.
42. **i18n fallbacks default to the shared base locale, not the author's native language** | Unsupported locales fell back to Korean in three places — non-Korean users got Korean content | Fallback = base (usually en); include fallback paths in locale tests.
43. **Back every factual claim in copy with a code invariant — otherwise it's a dark pattern** | "Won't show again today" became true only when a 24h frequency cap was coded; the prior copy implied urgency nothing enforced | Behind every urgency/scarcity claim there must be code that makes it true.
44. **For LLM-backed features, fix the examples, not just the rules** | A fake-statistics line inside the prompt's example JSON taught violations that the rules forbade | Few-shot examples beat instructions; audit examples first when violations persist.
45. **Synthesize multi-agent designs by strategic judgment, not by top score** | Auto-score winners were disqualified more than once for deception gray zones or unmeasurable designs; hybrid synthesis often won | Separate structural scoring (automatic) from strategic judgment (qualitative) and give the latter veto power; preserve losers' good ideas.
