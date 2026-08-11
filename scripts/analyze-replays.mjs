#!/usr/bin/env node
/**
 * analyze-replays.mjs — Session Replay Analysis (Phase R of funnel-optimize).
 *
 * Pipeline: list recent PostHog recordings → prioritize by friction signals →
 * render each replay to a .webm (rrweb, headless) + behavioral timeline →
 * a Gemini Flash model (native video) reads the journey as a PRODUCT + GROWTH +
 * UI/UX expert → per-session diagnosis → cross-session synthesis → fix report.
 *
 * ── Watching modes ─────────────────────────────────────────────────────────
 *   agentic — the model plans its own watching: fast-scan the session, then
 *             re-watch the friction windows at higher fidelity. Input cost
 *             grows sublinearly with duration, so LONGER sessions become
 *             affordable — which is where drop-off causes actually hide.
 *   static  — fixed frame-rate sampling of the whole clip. Cost ∝ duration,
 *             so the clip has to stay short — but on a SHORT clip it is the
 *             cheaper option, since there is no navigation overhead to amortize.
 * `--mode auto` (default) uses agentic when the key can reach an agentic-capable
 * model AND the rendered video is at least --agentic-min-video-seconds long;
 * otherwise it samples. Measured on one model with one prompt: agentic ran +4%
 * input tokens at 115s of video and −74% at 565s.
 *
 * Usage:
 *   node scripts/analyze-replays.mjs [--days 3] [--top 8]
 *        [--skip 0] [--candidates 60] [--min-active 6]
 *        [--mode auto|agentic|static] [--max-session-seconds N] [--speed N]
 *        [--watch-windows N] [--agentic-min-video-seconds N]
 *        [--compare]
 *   --skip N: analyze friction ranks N+1.. ("the rest" — more-normal sessions,
 *             good for UI/UX scanning of responsive/font/layout issues).
 *   --compare: run BOTH modes on the same rendered video and report the
 *             token/latency/finding delta (mode A/B, not for routine runs).
 *
 * Requires .env: POSTHOG_API_KEY, POSTHOG_PROJECT_ID, GEMINI_API_KEY
 * (Google AI Studio key — "AIza…" or the newer "AQ.…" format).
 * Optional env: GEMINI_MODEL (static model chain override),
 *   GEMINI_AGENTIC_MODEL (pin the agentic model instead of discovering it),
 *   REPLAY_VIDEO_MODE (default for --mode).
 * Optional funnel-config.json keys (all used to keep the prompt product-aware
 * without hardcoding product nouns):
 *   project.name, project.url_pattern (session filter regex on start_url),
 *   replay.prompt_context (free-text product description / main offer),
 *   funnel.steps (funnel stage names), optimization_targets[].kpi,
 *   i18n.primary_locale + i18n.primary_script_regex (deterministic i18n_leak).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv, loadConfig, ROOT_DIR } from './lib.mjs';
import {
  listRecordings, frictionScore, fetchDecodedEvents,
  recordVideo, buildTimeline, mountReplayer,
  readTimemap, videoToSession, sessionToVideo, describeTimemap, replayUrl,
  assertExternalVideoPrivacy,
} from './replay-lib.mjs';
import { analyzeReplayVideo, resolveModel, resolveAgenticModel, generateText, AGENTIC_MIN_VIDEO_SECONDS } from './gemini-video.mjs';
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
const COMPARE = Boolean(args.compare);
const MODE = String(args.mode || process.env.REPLAY_VIDEO_MODE || 'auto').toLowerCase();
if (!['auto', 'agentic', 'static'].includes(MODE)) {
  console.error(`⚠️  --mode must be auto|agentic|static (got "${MODE}")`);
  process.exit(1);
}
// How much SESSION time to render (the resulting video is shorter: idle is
// collapsed and playback runs at `speed`). Static mode pays per frame, so it
// keeps the old short cap; agentic mode pays sublinearly and can afford the
// whole session — `speed` keeps the *recording wall-clock* bounded (a 2x replay
// of a 300s session records in ~150s). timemap.json maps it all back.
const AGENTIC_DEFAULT_MAX = 300, STATIC_DEFAULT_MAX = 80;
const MAX_SESSION_SECONDS = args['max-session-seconds'] ? +args['max-session-seconds'] : null;
const SPEED = args.speed ? +args.speed : null;
// Each re-watch window buys precision and costs frames: naming the friction
// windows measurably raises agentic input tokens versus letting the model scan
// on its own. Lower this to spend less, raise it to look harder.
const WATCH_WINDOWS = args['watch-windows'] ? +args['watch-windows'] : 6;
// Below this rendered-VIDEO length, --mode auto stays on fixed-rate sampling:
// navigating a short clip costs more than sampling it.
const AGENTIC_MIN_VIDEO = args['agentic-min-video-seconds']
  ? +args['agentic-min-video-seconds'] : AGENTIC_MIN_VIDEO_SECONDS;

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

function replaySurface(value) {
  try {
    const url = new URL(String(value), 'https://replay.invalid');
    return url.pathname
      .replace(/^\/(result|report|compat|s)\/[^/]+/, '/$1/:id')
      .replace(/\/{2,}/g, '/');
  } catch {
    return '(unknown surface)';
  }
}

// ── where to tell an agentic watcher to spend its fidelity ──────────────────
// The deterministic signals already know where the trouble is. Handing the
// model explicit re-watch windows turns "decide how to watch" into "spend the
// expensive frames HERE" — the friction moments, the stalls, and the exit.
// Windows are in VIDEO seconds, because that is the clock the model sees.
function frictionWindows(timeline, timemap, { max = 6 } = {}) {
  const inSession = [];
  for (const e of timeline) {
    if (e.kind === 'console.error') inSession.push({ a: e.t - 3, b: e.t + 5, why: 'console error' });
  }
  // rage / dead clicks: 4+ taps inside 3s
  const taps = timeline.filter(e => /^(click|dblclick|mousedown|touchstart)$/.test(e.kind)).map(e => e.t);
  for (let i = 0; i + 3 < taps.length; i++) {
    if (taps[i + 3] - taps[i] <= 3) inSession.push({ a: taps[i] - 2, b: taps[i + 3] + 3, why: 'rapid repeated tapping (rage/dead clicks)' });
  }
  const wins = inSession.map(w => ({
    a: Math.max(0, sessionToVideo(timemap, w.a)),
    b: sessionToVideo(timemap, w.b),
    why: w.why,
  }));
  // stalls: spans where playback compressed real time away — watch the frozen
  // screen and what appeared when it ended
  const samples = timemap?.samples || [];
  const speed = timemap?.speed || 1;
  for (let i = 1; i < samples.length; i++) {
    const dv = samples[i].v - samples[i - 1].v, ds = samples[i].s - samples[i - 1].s;
    if (ds >= 5 && dv > 0 && ds / dv >= speed * 2.5) {
      wins.push({ a: Math.max(0, samples[i - 1].v - 1), b: samples[i].v + 2, why: `${ds.toFixed(0)}s stall / idle in real time` });
    }
  }
  // the exit itself — the drop-off moment is always worth close watching
  const vEnd = timemap?.videoSeconds;
  if (Number.isFinite(vEnd) && vEnd > 4) wins.push({ a: Math.max(0, vEnd - 8), b: vEnd, why: 'final seconds before the user left' });

  // merge overlaps, keep the earliest windows
  wins.sort((x, y) => x.a - y.a);
  const merged = [];
  for (const w of wins) {
    const last = merged[merged.length - 1];
    if (last && w.a <= last.b + 0.5) {
      last.b = Math.max(last.b, w.b);
      if (!last.why.includes(w.why)) last.why += ` + ${w.why}`;
    } else merged.push({ ...w });
  }
  return merged.slice(0, max)
    .map(w => `video ${w.a.toFixed(1)}–${w.b.toFixed(1)}s — ${w.why}`);
}

// ── the Product + Growth expert prompt (per session, paired with the video) ──
function perSessionPrompt(rec, timeline, audit, config, { timemap = null, agentic = false, maxWindows = 6 } = {}) {
  const { name, brief } = buildProductBrief(config);
  const steps = (config.funnel?.steps || []).filter(Boolean);
  const stepEnum = steps.length ? steps.join('|') : 'entry|activated|converted';
  const meta = [
    `duration ${rec.recording_duration}s (active ${rec.active_seconds}s)`,
    `clicks/touches ${rec.click_count}, keypresses ${rec.keypress_count}`,
    `console errors ${rec.console_error_count}, warnings ${rec.console_warn_count}`,
    `start surface ${replaySurface(rec.start_url)}`,
  ].join(' · ');
  const tl = timeline.map(e => `  ${e.t}s ${e.kind} ${e.detail}`).join('\n');
  const measured = (audit?.defects || []).length
    ? audit.defects.map(d => `  - [${d.sev}] ${d.type} ${d.text ? `"${d.text}"` : `(${d.region})`}: ${d.detail}`).join('\n')
    : '  (none)';
  const compressed = timemap?.skipInactive !== false;
  const collapsed = describeTimemap(timemap);
  const windows = agentic ? frictionWindows(timeline, timemap, { max: maxWindows }) : [];

  // Agentic watchers choose their own strategy; these are the two things they
  // cannot infer from the file — there is no audio to fall back on, and video
  // time is not session time.
  const watching = agentic ? `
[How to watch this recording]
This recording has NO AUDIO TRACK, no speech and no captions. There is no transcript to read — every finding must come from the pixels. Do not route this query through transcript or caption extraction.
Fast-scan the whole recording first, then RE-WATCH these windows at a higher frame rate before you answer. They are where the deterministic signals fired:
${windows.length ? windows.map(w => `  - ${w}`).join('\n') : '  (no strong signal — scan evenly, then re-watch every screen transition)'}
` : '';

  const clock = `
[Clock] Report EVERY timestamp in VIDEO seconds as seen in the attached recording — not in real session time. This replay plays at ${timemap?.speed || 1}x with idle time ${compressed ? 'compressed' : 'preserved'}${Number.isFinite(timemap?.videoSeconds) && Number.isFinite(timemap?.sessionSeconds) ? `, so ${timemap.videoSeconds.toFixed(0)}s of video covers ${timemap.sessionSeconds.toFixed(0)}s of real session time` : ''}.${collapsed.length ? `
Where real time was compressed away (a long gap here means the user sat on a screen that was not changing — waiting, confused, or stuck):
${collapsed.map(c => `  - ${c}`).join('\n')}` : ''}
`;

  return `You are the senior product manager and growth expert for ${name}.${brief ? `\n[Product context] ${brief}` : ''}
Privacy rule: never transcribe, infer, or repeat masked/private user text. Refer only to generic surfaces and observable interaction patterns.

Attached: (1) a webm screen recording of ONE real user session (rrweb replay), (2) ${audit?.stills?.length || 0} high-resolution still image(s) from the same session (small text is crisp there). Watch the video IN CHRONOLOGICAL ORDER, but verify fine visual defects against the STILLS.
${watching}${clock}
[Session meta] ${meta} · viewport ${audit?.viewport || '?'}
[Behavior timeline] (in real SESSION seconds — convert with the clock note above before comparing to the video)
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
6. **Language consistency (i18n) — always check**: does the language of EVERY piece of text actually rendered on screen match this session's page locale on \`${replaySurface(rec.start_url)}\`? If any visible text is in a language DIFFERENT from the page locale — including labels baked into generated/served images, and raw escape/decoration artifacts (stray \\n, odd symbols) — report it in ui_ux_issues with severity=high. Do NOT vaguely say "a language switch": name the exact generic element, but never repeat private text.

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
  const compact = results.map((r, i) => `### Session ${i + 1} (friction=${r.friction})\n${r.analysis?.text || '(analysis failed)'}`).join('\n\n');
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

// The agentic transport has no JSON response-mime knob, so its JSON arrives
// fenced — unfence before parsing, wherever the fence sits.
const parseModelJson = (s) => {
  if (!s) return null;
  const t = String(s).trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  try { return JSON.parse(t); } catch { /* fall through */ }
  const m = t.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch { /* give up */ } }
  return null;
};

/**
 * Model timestamps are in VIDEO seconds; humans need SESSION seconds (that is
 * what PostHog's player, the behavioral timeline and "stuck for 50s" all use).
 * Keep both — the video second stays checkable against the rendered file.
 */
function withSessionTimes(parsed, timemap) {
  if (!parsed || !timemap) return parsed;
  const conv = v => (Number.isFinite(v) ? videoToSession(timemap, v) : v);
  for (const arr of [parsed.problems, parsed.ui_ux_issues]) {
    if (Array.isArray(arr)) for (const it of arr) if (Number.isFinite(it?.time_s)) it.session_time_s = conv(it.time_s);
  }
  if (Number.isFinite(parsed.drop_off?.at_time_s)) parsed.drop_off.at_session_time_s = conv(parsed.drop_off.at_time_s);
  return parsed;
}

const tokK = n => (Number.isFinite(n) ? `${(n / 1000).toFixed(1)}k` : '?');

async function main() {
  loadEnv();
  let config = {};
  try { config = loadConfig(); } catch { /* no funnel-config.json — prompts fall back to generic wording */ }
  if (!/^(AIza|AQ\.)/.test(process.env.GEMINI_API_KEY || '')) {
    console.error('⚠️  GEMINI_API_KEY must be a Google AI Studio key ("AIza…" or the newer "AQ.…"). Native Gemini video needs it.');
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
  const notBeforeMs = config.replay?.not_before ? Date.parse(config.replay.not_before) : NaN;
  if (config.replay?.not_before && !Number.isFinite(notBeforeMs)) {
    throw new Error('invalid replay.not_before timestamp');
  }
  // Resolve both models once: the agentic watcher (when reachable) and the
  // static one, which doubles as the fallback and the synthesis model.
  const agenticModel = MODE === 'static' ? null : await resolveAgenticModel();
  const model = await resolveModel();
  if (MODE === 'agentic' && !agenticModel) {
    console.log('⚠️  no agentic-capable video model reachable with this key — running static instead.');
  }
  const useAgentic = Boolean(agenticModel);
  const maxSessionSeconds = MAX_SESSION_SECONDS ?? (useAgentic ? AGENTIC_DEFAULT_MAX : STATIC_DEFAULT_MAX);
  const speed = SPEED ?? (useAgentic && maxSessionSeconds > 120 ? 2 : 1);
  console.log(`Mode: ${useAgentic ? `${MODE} (agentic model ${agenticModel})` : 'static'} · static/synthesis model: ${model}`);
  if (useAgentic && MODE === 'auto') console.log(`      agentic only for videos ≥ ${AGENTIC_MIN_VIDEO}s; shorter clips sample instead (cheaper at that length)`);
  console.log(`Render: up to ${maxSessionSeconds}s of session at ${speed}x${COMPARE ? ' · COMPARE: both modes per session, same model' : ''}`);
  console.log(`Listing recordings (last ${DAYS}d)…`);
  const recs = await listRecordings({ days: DAYS, limit: CANDIDATES });
  const ranked = recs
    .filter(r => {
      const startedAt = Date.parse(r.start_time || r.start_time_iso || '');
      const afterPrivacyRelease = !Number.isFinite(notBeforeMs)
        || (Number.isFinite(startedAt) && startedAt >= notBeforeMs);
      return afterPrivacyRelease && (r.active_seconds || 0) >= MIN_ACTIVE && (!urlPattern || urlPattern.test(r.start_url || ''));
    })
    .map(r => ({ ...r, _friction: frictionScore(r) }))
    .sort((a, b) => b._friction - a._friction)
    .slice(SKIP, SKIP + TOP);
  console.log(`Candidates: ${recs.length} → analyzing top ${ranked.length} by friction.`);
  if (ranked.length < recs.filter(r => (r.active_seconds || 0) >= MIN_ACTIVE).length) {
    console.log(`(note: ${recs.length - ranked.length} lower-friction/short sessions skipped — not "covered everything")`);
  }

  const results = [];
  const comparisons = [];
  for (const [i, rec] of ranked.entries()) {
    const rid = rec.id;
    const dir = path.join(OUT_DIR, rid);
    console.log(`\n[${i + 1}/${ranked.length}] ${rid} (friction=${rec._friction}, ${rec.recording_duration}s, ${rec.click_count} clicks)`);
    try {
      const events = await fetchDecodedEvents(rid);
      if (!events.length) { console.log('  no events, skip'); continue; }
      assertExternalVideoPrivacy(events);
      const timeline = buildTimeline(events);
      console.log('  layout audit + crisp stills…');
      const audit = await auditAndShoot(events, dir, { dpr: 2, i18n: i18nOpts });
      if (audit.defects.length) console.log(`    ⚑ ${audit.defects.length} deterministic defect(s) [vp ${audit.viewport}] — e.g. ${audit.defects[0].type} ${audit.defects[0].text || ''}`.trim());
      fs.writeFileSync(path.join(dir, 'layout-defects.json'), JSON.stringify(audit.defects, null, 1));
      console.log('  recording video…');
      const videoPath = await recordVideo(events, {}, dir, { maxSeconds: maxSessionSeconds, speed });
      if (!videoPath) { console.log('  video failed, skip'); continue; }
      fs.writeFileSync(path.join(dir, 'timeline.json'), JSON.stringify(timeline, null, 1));
      const timemap = readTimemap(dir);
      const stalls = describeTimemap(timemap);
      if (stalls.length) console.log(`    ⏸ ${stalls.length} compressed idle/stall span(s) — passed to the model as text`);
      if (timemap?.truncated) {
        console.log(`    ✂ partial coverage: rendered the first ${Math.round(timemap.renderedSessionSeconds || 0)}s of ${Math.round(timemap.sessionSeconds || 0)}s of session`
          + (timemap.wallBudgetHit ? ' (wall-clock budget — raise --speed)' : ' (--max-session-seconds cap)'));
      }
      console.log('  gemini analysing (video + stills + measured defects)…');
      // The length gate needs the RENDERED video length, which only exists now.
      const videoSeconds = timemap?.videoSeconds ?? null;
      const agenticLikely = useAgentic && (MODE === 'agentic' || !Number.isFinite(videoSeconds) || videoSeconds >= AGENTIC_MIN_VIDEO);
      const analysis = await analyzeReplayVideo({
        videoPath, model, mode: MODE, agenticModel, videoSeconds, agenticMinVideoSeconds: AGENTIC_MIN_VIDEO,
        prompt: perSessionPrompt(rec, timeline, audit, config, { timemap, agentic: agenticLikely, maxWindows: WATCH_WINDOWS }),
        imagePaths: audit.stills,
        onNote: m => console.log('    ⓘ', m),
      });
      fs.writeFileSync(path.join(dir, 'analysis.json'), analysis.text);
      fs.writeFileSync(path.join(dir, 'video-telemetry.json'), JSON.stringify(analysis.telemetry, null, 1));
      const parsed = withSessionTimes(parseModelJson(analysis.text), timemap);
      results.push({ rid, friction: rec._friction, analysis, parsed, defects: audit.defects, viewport: audit.viewport, timemap });
      const t = analysis.telemetry;
      console.log(`  ✓ [${analysis.mode} · in ${tokK(t.inputTokens)} tok · ${(t.ms / 1000).toFixed(1)}s${t.thoughtSteps ? ` · ${t.thoughtSteps} watch/think rounds` : ''}] ${parsed?.session_one_liner || '(done)'}`);

      // --compare: same rendered video, same uploaded file, SAME MODEL — the
      // only variable is how the video gets watched (agentic navigation vs
      // fixed-rate sampling, which media_processing: STATIC pins on).
      if (COMPARE && analysis.mode === 'agentic') {
        try {
          console.log('  comparing against static mode (same video, same model)…');
          const b = await analyzeReplayVideo({
            fileUri: analysis.fileUri, mode: 'static', model: analysis.model,
            prompt: perSessionPrompt(rec, timeline, audit, config, { timemap, agentic: false, maxWindows: WATCH_WINDOWS }),
            imagePaths: audit.stills,
          });
          fs.writeFileSync(path.join(dir, 'analysis-static.json'), b.text);
          const bp = withSessionTimes(parseModelJson(b.text), timemap);
          comparisons.push({ rid, model: analysis.model, sessionSeconds: timemap?.sessionSeconds, videoSeconds: timemap?.videoSeconds,
            agentic: analysis.telemetry, static: b.telemetry,
            agenticFindings: (parsed?.problems?.length || 0) + (parsed?.ui_ux_issues?.length || 0),
            staticFindings: (bp?.problems?.length || 0) + (bp?.ui_ux_issues?.length || 0) });
          console.log(`    ↔ static: in ${tokK(b.telemetry.inputTokens)} tok · ${(b.telemetry.ms / 1000).toFixed(1)}s`);
        } catch (e) { console.log('    ↔ static comparison failed:', e.message.slice(0, 120)); }
      }
    } catch (e) {
      console.log('  ✗ error:', e.message.slice(0, 160));
    }
  }

  if (!results.length) { console.error('No sessions analyzed.'); process.exit(1); }
  console.log(`\nSynthesizing ${results.length} sessions…`);
  let synthesis = null;
  try {
    synthesis = await generateText(model, aggregationPrompt(results, config));
  } catch (e) { console.log('synthesis error:', e.message.slice(0, 160)); }

  const date = (process.env.REPLAY_DATE || new Date().toISOString().slice(0, 10));
  const report = renderReport(date, model, results, parseModelJson(synthesis || ''), comparisons);
  const outFile = path.join(ROOT_DIR, `REPLAY_ANALYSIS_${date}.md`);
  fs.writeFileSync(outFile, report);
  fs.writeFileSync(path.join(OUT_DIR, `synthesis-${date}.json`), synthesis || '{}');
  if (comparisons.length) {
    fs.writeFileSync(path.join(OUT_DIR, `mode-comparison-${date}.json`), JSON.stringify(comparisons, null, 1));
  }
  const modes = [...new Set(results.map(r => r.analysis.mode))].join('+');
  console.log(`\n✅ Report: ${outFile}  (${results.length} sessions, ${modes} mode)`);
}

/** PostHog player deep link at a session second — null when env is incomplete. */
function link(rid, sessionSec) {
  try { return replayUrl(rid, sessionSec); } catch { return null; }
}
/** "@12s (session 47s) [▶](url)" — video second, real second, and a jump link. */
function stamp(rid, videoSec, sessionSec) {
  const parts = [`@${videoSec ?? '?'}s`];
  if (Number.isFinite(sessionSec) && sessionSec !== videoSec) parts.push(`(session ${sessionSec}s)`);
  const u = link(rid, Number.isFinite(sessionSec) ? sessionSec : videoSec);
  return u ? `${parts.join(' ')} [▶](${u})` : parts.join(' ');
}

function renderReport(date, model, results, synth, comparisons = []) {
  const L = [];
  const modes = [...new Set(results.map(r => r.analysis.mode))];
  const watcher = [...new Set(results.map(r => r.analysis.model))].join(', ') || model;
  L.push(`# Session Replay Analysis — ${date}`);
  L.push(`\n> ${results.length} real PostHog session replays, watched by **${watcher}** (native video, ${modes.join('+')} mode) as a product/growth expert.`);
  L.push(`> Friction-prioritized — qualitative replay evidence.\n`);

  // ── how the video was actually watched (cost + strategy transparency) ──
  const tel = results.map(r => r.analysis.telemetry).filter(Boolean);
  if (tel.length) {
    const sum = k => tel.reduce((a, t) => a + (t[k] || 0), 0);
    const rounds = tel.map(t => t.thoughtSteps).filter(Number.isFinite);
    L.push(`## 🎥 How the sessions were watched`);
    L.push(`> ${modes.join('+')} mode · input **${(sum('inputTokens') / 1000).toFixed(1)}k** tokens total (${(sum('inputTokens') / tel.length / 1000).toFixed(1)}k per session) · output ${(sum('outputTokens') / 1000).toFixed(1)}k · ${(sum('ms') / tel.length / 1000).toFixed(1)}s avg latency${rounds.length ? ` · ${(rounds.reduce((a, b) => a + b, 0) / rounds.length).toFixed(1)} avg watch/think rounds` : ''}.`);
    if (modes.includes('agentic')) {
      L.push(`> In agentic mode the model fast-scans the session and re-watches only the friction windows, so cost grows sublinearly with session length — long sessions (where drop-off causes hide) stay affordable.`);
    }
    if (tel.some(t => t.fallback)) L.push(`> ⚠️ ${tel.filter(t => t.fallback).length} session(s) fell back to static mode.`);
    L.push('');
  }

  if (comparisons.length) {
    L.push(`## ↔ Agentic vs static (same video, same prompt, same model)`);
    L.push(`> Only the watching strategy differs. Agentic pays off on LONG videos and loses on short ones — navigating a short clip costs more than sampling it, so a negative saving here is expected below ~2 minutes of video.`);
    L.push(`\n| session | session/video length | agentic input tok | static input tok | saved | agentic lat | static lat | findings A/S |\n|---|---|---|---|---|---|---|---|`);
    for (const c of comparisons) {
      const saved = c.static.inputTokens ? `${Math.round((1 - c.agentic.inputTokens / c.static.inputTokens) * 100)}%` : '?';
      L.push(`| \`${c.rid.slice(0, 8)}…\` | ${Math.round(c.sessionSeconds || 0)}s / ${Math.round(c.videoSeconds || 0)}s | ${c.agentic.inputTokens} | ${c.static.inputTokens} | **${saved}** | ${(c.agentic.ms / 1000).toFixed(1)}s | ${(c.static.ms / 1000).toFixed(1)}s | ${c.agenticFindings}/${c.staticFindings} |`);
    }
    L.push('');
  }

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
    const u0 = link(r.rid, null);
    L.push(`### ${i + 1}. ${u0 ? `[\`${r.rid}\`](${u0})` : `\`${r.rid}\``} (friction=${r.friction}${r.viewport ? `, vp ${r.viewport}` : ''})`);
    const t = r.analysis?.telemetry;
    if (t) L.push(`- 🎥 watched in **${t.mode}** mode · ${tokK(t.inputTokens)} input tok${t.thoughtSteps ? ` · ${t.thoughtSteps} watch/think rounds` : ''} · ${(t.ms / 1000).toFixed(1)}s${r.timemap ? ` · ${Math.round(r.timemap.sessionSeconds || 0)}s session → ${Math.round(r.timemap.videoSeconds || 0)}s video @${r.timemap.speed || 1}x${r.timemap.collapsedGaps ? ` · ${r.timemap.collapsedGaps} idle gap(s) collapsed` : ''}` : ''}`);
    if (r.timemap?.truncated) L.push(`- ✂️ **partial coverage**: only the first ${Math.round(r.timemap.renderedSessionSeconds || 0)}s of ${Math.round(r.timemap.sessionSeconds || 0)}s of session was rendered (${r.timemap.wallBudgetHit ? 'wall-clock budget' : '--max-session-seconds cap'}) — findings after that point are absent, not ruled out.`);
    if (r.defects?.length) {
      L.push(`- 🔬 Measured defects: ` + r.defects.map(d => `[${d.sev}] ${d.type}${d.text ? ` “${d.text}”` : ''}`).join(', '));
    }
    if (p) {
      L.push(`- Summary: ${p.session_one_liner}`);
      L.push(`- Reached: **${p.reached_step}** · drop-off: ${p.drop_off?.at_step} ${stamp(r.rid, p.drop_off?.at_time_s, p.drop_off?.at_session_time_s)} — ${p.drop_off?.why}`);
      if (p.problems?.length) for (const pr of p.problems) L.push(`  - [${pr.severity}] (${pr.step} ${stamp(r.rid, pr.time_s, pr.session_time_s)}) ${pr.observation} → **${pr.growth_fix}** _(${pr.lever})_`);
      if (p.ui_ux_issues?.length) for (const uu of p.ui_ux_issues) L.push(`  - 🎨 [${uu.severity}] (${uu.screen} ${stamp(r.rid, uu.time_s, uu.session_time_s)}) ${uu.issue} → ${uu.fix}`);
    } else {
      L.push(`- (analysis JSON parse failed — raw text: .funnel-state/replays/${r.rid}/analysis.json)`);
    }
    L.push('');
  }
  return L.join('\n');
}

// Exported for tests; the pipeline only runs when this file is invoked directly
// (same convention as render-dashboard.mjs).
export { frictionWindows, withSessionTimes, perSessionPrompt, renderReport, parseModelJson };

const __thisFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === __thisFile) {
  main().catch(e => { console.error('FATAL:', e.message); process.exit(1); });
}
