#!/usr/bin/env node
/**
 * analyze-replays.mjs — Session Replay Analysis (Phase R of funnel-optimize).
 *
 * Pipeline: list recent PostHog recordings → prioritize by friction signals →
 * render each replay to a .webm (rrweb, headless) + behavioral timeline →
 * a Gemini Flash model (native video) reads the journey as a PRODUCT + GROWTH +
 * UI/UX expert → per-session diagnosis → cross-session synthesis → fix report.
 *
 * Usage:
 *   node scripts/analyze-replays.mjs [--days 3] [--top 8]
 *        [--skip 0] [--candidates 60] [--min-active 6]
 *   --skip N: analyze friction ranks N+1.. ("the rest" — more-normal sessions,
 *             good for UI/UX scanning of responsive/font/layout issues).
 *
 * Requires .env: POSTHOG_API_KEY, POSTHOG_PROJECT_ID, GEMINI_API_KEY (AIza…).
 * Optional env: GEMINI_MODEL (overrides the model fallback chain).
 * Optional funnel-config.json keys (all used to keep the prompt product-aware
 * without hardcoding product nouns):
 *   project.name, project.url_pattern (session filter regex on start_url),
 *   replay.prompt_context (free-text product description / main offer),
 *   funnel.steps (funnel stage names), optimization_targets[].kpi,
 *   i18n.primary_locale + i18n.primary_script_regex (deterministic i18n_leak).
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadEnv, loadConfig, ROOT_DIR } from './lib.mjs';
import {
  listRecordings, frictionScore, fetchDecodedEvents,
  recordVideo, buildTimeline, mountReplayer,
} from './replay-lib.mjs';
import { analyzeReplayVideo, resolveModel } from './gemini-video.mjs';
import { auditReplayAtOffsets, defectKey } from './layout-audit.mjs';

// Deterministic layout audit + crisp high-DPI stills for one session.
// The audit MEASURES defects (no model guesswork); the stills let the vision
// pass actually read small text (a blurry webm alone is how a real nav bug
// was once missed).
async function auditAndShoot(events, dir, { dpr = 2, i18n = {} } = {}) {
  let mount;
  try {
    fs.mkdirSync(dir, { recursive: true });
    mount = await mountReplayer(events, {}, { dpr });
    const defects = await auditReplayAtOffsets(mount.page, [800, 2500, 5000], i18n);
    const stills = [];
    for (const [n, off] of [900, 3500].entries()) {
      try {
        await mount.page.evaluate(o => { try { window.__rep.pause(o); } catch {} }, off);
        await mount.page.waitForTimeout(420);
        const t = (await mount.page.$('.replayer-wrapper iframe')) || mount.page;
        const f = path.join(dir, `still${n}.png`);
        await t.screenshot({ path: f }).catch(() => {});
        if (fs.existsSync(f)) stills.push(f);
      } catch { /* skip */ }
    }
    return { defects, stills, viewport: `${mount.vw}×${mount.vh}` };
  } catch (e) {
    return { defects: [], stills: [], viewport: '?', error: e.message };
  } finally {
    if (mount?.browser) await mount.browser.close().catch(() => {});
  }
}

const args = Object.fromEntries(process.argv.slice(2).join(' ').split('--').filter(Boolean)
  .map(s => s.trim().split(/\s+/)).map(([k, v]) => [k, v ?? true]));
const DAYS = +(args.days || 3);
const TOP = +(args.top || 8);
const CANDIDATES = +(args.candidates || 60);
const MIN_ACTIVE = +(args['min-active'] || 6);
const SKIP = +(args.skip || 0);  // analyze friction-ranked sessions BEYOND the first SKIP (scan "the rest", incl. UI/UX on more-normal sessions)
const OUT_DIR = path.join(ROOT_DIR, '.funnel-state', 'replays');

// ── product brief assembled from config (the ONLY source of product nouns) ──
function buildProductBrief(config) {
  const name = config.project?.name || 'this product';
  const parts = [];
  if (config.replay?.prompt_context) parts.push(String(config.replay.prompt_context).trim());
  const steps = (config.funnel?.steps || []).filter(Boolean);
  if (steps.length) parts.push(`Funnel steps, in order: ${steps.join(' → ')}.`);
  const kpis = (config.optimization_targets || []).map(t => t.kpi).filter(Boolean);
  if (kpis.length) parts.push(`Key KPIs: ${kpis.join(', ')}.`);
  return { name, brief: parts.join(' ') };
}

// ── the Product + Growth expert prompt (per session, paired with the video) ──
function perSessionPrompt(rec, timeline, audit, config) {
  const { name, brief } = buildProductBrief(config);
  const steps = (config.funnel?.steps || []).filter(Boolean);
  const stepEnum = steps.length ? steps.join('|') : 'entry|activated|converted';
  const meta = [
    `duration ${rec.recording_duration}s (active ${rec.active_seconds}s)`,
    `clicks/touches ${rec.click_count}, keypresses ${rec.keypress_count}`,
    `console errors ${rec.console_error_count}, warnings ${rec.console_warn_count}`,
    `start URL ${rec.start_url}`,
  ].join(' · ');
  const tl = timeline.map(e => `  ${e.t}s ${e.kind} ${e.detail}`).join('\n');
  const measured = (audit?.defects || []).length
    ? audit.defects.map(d => `  - [${d.sev}] ${d.type} ${d.text ? `"${d.text}"` : `(${d.region})`}: ${d.detail}`).join('\n')
    : '  (none)';
  return `You are the senior product manager and growth expert for ${name}.${brief ? `\n[Product context] ${brief}` : ''}

Attached: (1) a webm screen recording of ONE real user session (rrweb replay, idle time compressed), (2) ${audit?.stills?.length || 0} high-resolution still image(s) from the same session (small text is crisp there). Watch the video IN CHRONOLOGICAL ORDER, but verify fine visual defects against the STILLS.

[Session meta] ${meta} · viewport ${audit?.viewport || '?'}
[Behavior timeline]
${tl || '  (none)'}

[Deterministically MEASURED layout defects — confirmed facts, real DOM measurements]
${measured}
NOTE: the defects above were measured by code and are 100% factual. Do NOT re-judge whether they exist; interpret from the video/stills what friction they cause the user, and ADDITIONALLY find what DOM measurement cannot catch (flow confusion, visual hierarchy, color/contrast, perceived loading, copy).

Do the following:
1. **Reconstruct the flow**: what the user did, in chronological order.
2. **Product diagnosis**: pinpoint friction, confusion, bugs, unresponsive UI in screens/interactions — precisely, with video timestamps as evidence.
3. **Drop-off cause**: where and why the user stalled or left — from signals observed in the video, not bare speculation.
4. **Growth fixes**: for each problem, a concrete, actionable improvement + which growth lever it moves (activation/conversion/retention/virality).
5. **UI/UX (important)**: judge visual problems at the ACTUAL device viewport seen in the video — fonts too large/small on small devices, text wrapping/overflow/clipping, broken layout/misalignment/uneven spacing, tap-target size, duplicate renders/overlapping elements, overall visual polish (anything that just looks bad). For each item name the video timestamp + which screen/element. Empty array if none.
6. **Language consistency (i18n) — always check**: does the language of EVERY piece of text actually rendered on screen match this session's page locale (the locale path segment of the start URL \`${rec.start_url}\`, or the UI language)? If any visible text is in a language DIFFERENT from the page locale — including labels baked into generated/served images, and raw escape/decoration artifacts (stray \\n, odd symbols) — report it in ui_ux_issues with severity=high. Do NOT vaguely say "a language switch": name the exact element and the exact mismatched string.

Output ONLY the JSON below (no prose):
{
  "session_one_liner": "one-line summary",
  "journey": ["t=Xs what happened", "..."],
  "reached_step": "${stepEnum}",
  "drop_off": { "at_step": "...", "at_time_s": 0, "why": "video-evidenced drop-off cause" },
  "problems": [
    { "severity": "high|med|low", "step": "funnel step", "time_s": 0,
      "observation": "what the video shows", "product_diagnosis": "the product problem",
      "growth_fix": "concrete improvement", "lever": "activation|conversion|retention|virality" }
  ],
  "ui_ux_issues": [
    { "severity": "high|med|low", "screen": "which screen", "time_s": 0,
      "issue": "concrete visual problem (font size, wrapping, overflow, clipping, alignment, spacing, overlap, duplicate render, language mismatch, …)",
      "fix": "concrete CSS/layout fix" }
  ]
}`;
}

function aggregationPrompt(results, config) {
  const { name, brief } = buildProductBrief(config);
  const compact = results.map((r, i) => `### Session ${i + 1} (${r.rid}, friction=${r.friction})\n${r.analysis?.text || '(analysis failed)'}`).join('\n\n');
  return `You are the growth lead for ${name}.${brief ? ` [Product context] ${brief}` : ''} Below are per-session product analyses of ${results.length} real user session recordings. SYNTHESIZE them into a complete action plan for improving the product/funnel.

${compact}

Synthesize product/funnel fixes and UI/UX fixes (responsive, typography, layout, visual polish) SEPARATELY. Output ONLY this JSON:
{
  "executive_summary": "3-5 sentences: the most important findings and direction.",
  "drop_off_map": [ { "step": "funnel step", "sessions_affected": 0, "dominant_cause": "...", "evidence": "session numbers" } ],
  "prioritized_fixes": [
    { "rank": 1, "title": "the fix", "problem": "problem it solves", "affected_sessions": 0,
      "lever": "activation|conversion|retention|virality", "effort": "S|M|L",
      "expected_impact": "qualitative/quantitative estimate", "where": "specific screen/component", "hypothesis": "XYZ-form hypothesis" }
  ],
  "ui_ux_fixes": [
    { "rank": 1, "issue": "recurring visual/responsive problem (e.g. oversized fonts on small devices, wrapped titles, misaligned buttons)",
      "where": "screen/element", "sessions_affected": 0, "severity": "high|med|low", "fix": "concrete CSS/layout fix" }
  ],
  "quick_wins": ["1-3 immediately doable items"],
  "deeper_bets": ["1-3 structural bigger bets"]
}`;
}

const j = (s) => { try { return JSON.parse(s.replace(/^```json\s*|\s*```$/g, '').trim()); } catch { return null; } };

async function main() {
  loadEnv();
  let config = {};
  try { config = loadConfig(); } catch { /* no funnel-config.json — prompts fall back to generic wording */ }
  if (!process.env.GEMINI_API_KEY?.startsWith('AIza')) {
    console.error('⚠️  GEMINI_API_KEY must be a Google AI Studio key (starts with "AIza"). Native Gemini video needs it.');
    process.exit(1);
  }
  // Optional session filter: config.project.url_pattern (string, case-insensitive
  // regex on start_url) keeps only your product's sessions — useful when one
  // PostHog project captures several sites. No pattern → no filter.
  let urlPattern = null;
  if (config.project?.url_pattern) {
    try { urlPattern = new RegExp(config.project.url_pattern, 'i'); }
    catch { console.error(`⚠️  invalid config.project.url_pattern "${config.project.url_pattern}" — ignoring.`); }
  }
  const i18nOpts = {
    primaryLocale: config.i18n?.primary_locale || null,
    primaryScriptRegex: config.i18n?.primary_script_regex || null,
  };
  const model = await resolveModel();
  console.log(`Model: ${model}\nListing recordings (last ${DAYS}d)…`);
  const recs = await listRecordings({ days: DAYS, limit: CANDIDATES });
  const ranked = recs
    .filter(r => (r.active_seconds || 0) >= MIN_ACTIVE && (!urlPattern || urlPattern.test(r.start_url || '')))
    .map(r => ({ ...r, _friction: frictionScore(r) }))
    .sort((a, b) => b._friction - a._friction)
    .slice(SKIP, SKIP + TOP);
  console.log(`Candidates: ${recs.length} → analyzing top ${ranked.length} by friction.`);
  if (ranked.length < recs.filter(r => (r.active_seconds || 0) >= MIN_ACTIVE).length) {
    console.log(`(note: ${recs.length - ranked.length} lower-friction/short sessions skipped — not "covered everything")`);
  }

  const results = [];
  for (const [i, rec] of ranked.entries()) {
    const rid = rec.id;
    const dir = path.join(OUT_DIR, rid);
    console.log(`\n[${i + 1}/${ranked.length}] ${rid} (friction=${rec._friction}, ${rec.recording_duration}s, ${rec.click_count} clicks)`);
    try {
      const events = await fetchDecodedEvents(rid);
      if (!events.length) { console.log('  no events, skip'); continue; }
      const timeline = buildTimeline(events);
      console.log('  layout audit + crisp stills…');
      const audit = await auditAndShoot(events, dir, { dpr: 2, i18n: i18nOpts });
      if (audit.defects.length) console.log(`    ⚑ ${audit.defects.length} deterministic defect(s) [vp ${audit.viewport}] — e.g. ${audit.defects[0].type} ${audit.defects[0].text || ''}`.trim());
      fs.writeFileSync(path.join(dir, 'layout-defects.json'), JSON.stringify(audit.defects, null, 1));
      console.log('  recording video…');
      const videoPath = await recordVideo(events, {}, dir, { maxSeconds: 80 });
      if (!videoPath) { console.log('  video failed, skip'); continue; }
      fs.writeFileSync(path.join(dir, 'timeline.json'), JSON.stringify(timeline, null, 1));
      console.log('  gemini analysing (video + stills + measured defects)…');
      const analysis = await analyzeReplayVideo({ videoPath, prompt: perSessionPrompt(rec, timeline, audit, config), model, imagePaths: audit.stills });
      fs.writeFileSync(path.join(dir, 'analysis.json'), analysis.text);
      results.push({ rid, friction: rec._friction, analysis, parsed: j(analysis.text), defects: audit.defects, viewport: audit.viewport });
      console.log('  ✓', results[results.length - 1].parsed?.session_one_liner || '(done)');
    } catch (e) {
      console.log('  ✗ error:', e.message.slice(0, 160));
    }
  }

  if (!results.length) { console.error('No sessions analyzed.'); process.exit(1); }
  console.log(`\nSynthesizing ${results.length} sessions…`);
  let synthesis = null;
  try {
    synthesis = await textOnly(model, aggregationPrompt(results, config));
  } catch (e) { console.log('synthesis error:', e.message.slice(0, 160)); }

  const date = (process.env.REPLAY_DATE || new Date().toISOString().slice(0, 10));
  const report = renderReport(date, model, results, j(synthesis || ''));
  const outFile = path.join(ROOT_DIR, `REPLAY_ANALYSIS_${date}.md`);
  fs.writeFileSync(outFile, report);
  fs.writeFileSync(path.join(OUT_DIR, `synthesis-${date}.json`), synthesis || '{}');
  console.log(`\n✅ Report: ${outFile}  (${results.length} sessions, model ${model})`);
}

// text-only generateContent (synthesis) — no video part
async function textOnly(model, prompt) {
  const k = process.env.GEMINI_API_KEY;
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${k}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { temperature: 0.3, responseMimeType: 'application/json' } }),
  });
  if (!r.ok) throw new Error(`synthesis ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return ((await r.json()).candidates?.[0]?.content?.parts || []).map(p => p.text).filter(Boolean).join('\n');
}

function renderReport(date, model, results, synth) {
  const L = [];
  L.push(`# Session Replay Analysis — ${date}`);
  L.push(`\n> ${results.length} real PostHog session replays, watched by **${model}** (native video) as a product/growth expert.`);
  L.push(`> Friction-prioritized — qualitative replay evidence.\n`);

  // ── DETERMINISTIC layout defects, aggregated across sessions (measured, not model-judged) ──
  const SEVW = { high: 5, med: 2, low: 1 };
  const dmap = new Map();
  for (const r of results) for (const d of (r.defects || [])) {
    const k = defectKey(d);
    if (!dmap.has(k)) dmap.set(k, { type: d.type, text: d.text || '', region: d.region || '', sev: d.sev, sessions: new Set(), example: d.detail });
    const a = dmap.get(k); a.sessions.add(r.rid); if (SEVW[d.sev] > SEVW[a.sev]) a.sev = d.sev;
  }
  const dlist = [...dmap.values()].map(a => ({ ...a, n: a.sessions.size })).sort((x, y) => y.n * SEVW[y.sev] - x.n * SEVW[x.sev]);
  if (dlist.length) {
    L.push(`## 🚨 Deterministic layout defects (DOM-measured · 100% factual · not model judgment)`);
    L.push(`> Measured by code — caught even when the vision model misses them. Track/regression-guard every session with \`audit-replays.mjs\`.`);
    L.push(`\n| severity | type | element | sessions | measurement |\n|---|---|---|---|---|`);
    for (const d of dlist) L.push(`| ${d.sev.toUpperCase()} | ${d.type} | ${d.text ? '“' + d.text + '”' : d.region} | ${d.n} | ${d.example} |`);
    L.push('');
  }

  if (synth) {
    L.push(`## Executive Summary\n${synth.executive_summary || ''}\n`);
    if (synth.drop_off_map?.length) {
      L.push(`### Drop-off Map\n| step | sessions affected | dominant cause | evidence |\n|---|---|---|---|`);
      for (const d of synth.drop_off_map) L.push(`| ${d.step} | ${d.sessions_affected} | ${d.dominant_cause} | ${d.evidence} |`);
      L.push('');
    }
    if (synth.prioritized_fixes?.length) {
      L.push(`### Prioritized Fixes`);
      for (const f of synth.prioritized_fixes) {
        L.push(`\n**#${f.rank} ${f.title}** _(lever: ${f.lever} · effort: ${f.effort} · sessions affected ${f.affected_sessions})_`);
        L.push(`- Problem: ${f.problem}`);
        L.push(`- Where: ${f.where}`);
        L.push(`- Expected impact: ${f.expected_impact}`);
        if (f.hypothesis) L.push(`- Hypothesis: ${f.hypothesis}`);
      }
      L.push('');
    }
    if (synth.ui_ux_fixes?.length) {
      L.push(`### 🎨 UI/UX Fixes (responsive · typography · layout)`);
      for (const f of synth.ui_ux_fixes) L.push(`- **[${f.severity || 'med'}] ${f.issue}** _(${f.where} · sessions ${f.sessions_affected ?? '?'})_ → ${f.fix}`);
      L.push('');
    }
    if (synth.quick_wins?.length) L.push(`### Quick wins\n` + synth.quick_wins.map(q => `- ${q}`).join('\n') + '\n');
    if (synth.deeper_bets?.length) L.push(`### Deeper bets\n` + synth.deeper_bets.map(q => `- ${q}`).join('\n') + '\n');
  }
  L.push(`\n---\n## Per-session analysis\n`);
  for (const [i, r] of results.entries()) {
    const p = r.parsed;
    L.push(`### ${i + 1}. \`${r.rid}\` (friction=${r.friction}${r.viewport ? `, vp ${r.viewport}` : ''})`);
    if (r.defects?.length) {
      L.push(`- 🔬 Measured defects: ` + r.defects.map(d => `[${d.sev}] ${d.type}${d.text ? ` “${d.text}”` : ''}`).join(', '));
    }
    if (p) {
      L.push(`- Summary: ${p.session_one_liner}`);
      L.push(`- Reached: **${p.reached_step}** · drop-off: ${p.drop_off?.at_step} @${p.drop_off?.at_time_s}s — ${p.drop_off?.why}`);
      if (p.problems?.length) for (const pr of p.problems) L.push(`  - [${pr.severity}] (${pr.step} @${pr.time_s}s) ${pr.observation} → **${pr.growth_fix}** _(${pr.lever})_`);
      if (p.ui_ux_issues?.length) for (const u of p.ui_ux_issues) L.push(`  - 🎨 [${u.severity}] (${u.screen}) ${u.issue} → ${u.fix}`);
    } else {
      L.push(`- (analysis JSON parse failed — raw text: .funnel-state/replays/${r.rid}/analysis.json)`);
    }
    L.push('');
  }
  return L.join('\n');
}

main().catch(e => { console.error('FATAL:', e.message); process.exit(1); });
