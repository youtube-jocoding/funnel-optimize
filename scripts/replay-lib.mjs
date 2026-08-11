/**
 * replay-lib.mjs — PostHog Session Replay → rrweb decode → headless render → frames.
 *
 * Powers the funnel-optimize "Session Replay Analysis" capability: it turns
 * auth-gated, rrweb-based PostHog recordings into real video/PNG frames that a
 * multimodal vision model can actually "watch".
 *
 * Deterministic work lives here (fetch / decode / render); the multimodal
 * analysis is delegated to the vision model in analyze-replays.mjs (see
 * gemini-video.mjs), and the model-free layout audit lives in layout-audit.mjs.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VENDOR_RRWEB = path.join(__dirname, 'vendor', 'rrweb.min.js');

// ── headless Chromium resolution ─────────────────────────────────────────────
// The headless-shell build ships all its own libs (works on minimal containers
// and WSL2). Resolution order:
//   1. $REPLAY_CHROME — explicit executable path
//   2. shallow scan of ~/.cache/ms-playwright for a `chrome-headless-shell` or
//      `chrome-linux/chrome` executable (whatever `npx playwright install
//      chromium` put there)
//   3. fail with a clear install hint.
const CHROME_HINT = 'playwright-core Chromium이 필요합니다: npm i -D playwright-core && npx playwright install chromium';

function scanForChrome(dir, depth) {
  if (depth < 0) return null;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  // newest-looking build dirs first → deterministic pick
  entries.sort((a, b) => b.name.localeCompare(a.name));
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isFile() || e.isSymbolicLink()) {
      if (e.name === 'chrome-headless-shell') return p;
      if (e.name === 'chrome' && path.basename(dir) === 'chrome-linux') return p;
    } else if (e.isDirectory()) {
      const r = scanForChrome(p, depth - 1);
      if (r) return r;
    }
  }
  return null;
}

let _chromePath = null;
export function resolveChrome() {
  if (_chromePath) return _chromePath;
  if (process.env.REPLAY_CHROME) return (_chromePath = process.env.REPLAY_CHROME);
  const found = scanForChrome(path.join(os.homedir(), '.cache', 'ms-playwright'), 4);
  if (found) return (_chromePath = found);
  throw new Error(CHROME_HINT);
}

// ── PostHog (session-recordings API lives on the APP host) ──────────────────
// e.g. https://us.posthog.com — NOT the ingestion host (https://us.i.posthog.com)
// used for capture/queries. POSTHOG_APP_HOST overrides explicitly; otherwise the
// host is derived from POSTHOG_HOST (the *.i.posthog.com cloud ingest host maps
// to the app host; self-hosted single-host setups pass through unchanged).
const PH_HOST = (process.env.POSTHOG_APP_HOST
  || process.env.POSTHOG_HOST
  || 'https://us.posthog.com')
  .replace(/\/+$/, '')
  .replace(/^(https?:\/\/(?:us|eu))\.i\.posthog\.com$/, '$1.posthog.com');

function phAuth() {
  const key = process.env.POSTHOG_API_KEY;
  const pid = process.env.POSTHOG_PROJECT_ID;
  if (!key || !pid) throw new Error('POSTHOG_API_KEY / POSTHOG_PROJECT_ID required in .env');
  return { key, pid };
}
async function phGet(urlPath, asBuffer = false) {
  const { key } = phAuth();
  const res = await fetch(`${PH_HOST}${urlPath}`, { headers: { Authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(`PostHog ${res.status} on ${urlPath}: ${(await res.text()).slice(0, 200)}`);
  return asBuffer ? Buffer.from(await res.arrayBuffer()) : res.json();
}

// ── list + metadata ──────────────────────────────────────────────────────────
export async function listRecordings({ days = 3, limit = 60 } = {}) {
  const { pid } = phAuth();
  const out = [];
  let url = `/api/projects/${pid}/session_recordings/?limit=${Math.min(limit, 100)}&date_from=-${days}d`;
  while (url && out.length < limit) {
    const data = await phGet(url);
    out.push(...(data.results || []));
    url = data.next ? data.next.replace(PH_HOST, '') : null;
  }
  return out.slice(0, limit);
}

/**
 * Friction score from cheap list metadata (no event fetch).
 * Higher = more likely to contain a real UX problem worth watching.
 */
export function frictionScore(rec) {
  const active = Math.max(1, rec.active_seconds || 0);
  const clicks = rec.click_count || 0;
  const errs = rec.console_error_count || 0;
  const warns = rec.console_warn_count || 0;
  const clickRate = clicks / active;                       // rage proxy
  let score = 0;
  score += errs * 6;                                        // console errors — strong signal
  score += warns * 1.5;
  if (clickRate > 1.2) score += (clickRate - 1.2) * 10;    // rapid clicking = rage/dead clicks
  if (clicks >= 3 && active <= 8) score += 6;              // many clicks, bailed fast
  if ((rec.recording_duration || 0) >= 8 && active <= 3) score += 4; // long but inactive = stuck/confused
  // engaged-but-on-core-flow sessions are worth watching even without errors
  if (clicks >= 5 && active >= 10) score += 3;
  return Math.round(score * 10) / 10;
}

// ── rrweb decode (PostHog blob_v2: [windowId, event]; cv events gzip per-event) ─
export async function fetchDecodedEvents(rid) {
  const { pid } = phAuth();
  const sources = await phGet(`/api/projects/${pid}/session_recordings/${rid}/snapshots/`);
  const blobs = (sources.sources || []).filter(s => s.source === 'blob_v2');
  if (!blobs.length) return [];
  const keys = [...new Set(blobs.map(b => Number(b.blob_key)).filter(n => Number.isFinite(n)))].sort((a, b) => a - b);
  // PostHog 400s on large blob ranges — fetch in chunks and concatenate
  // (also lets a single bad chunk be skipped instead of failing the session).
  const CHUNK = 8;
  let text = '';
  for (let i = 0; i < keys.length; i += CHUNK) {
    const s = keys[i], e = keys[Math.min(i + CHUNK - 1, keys.length - 1)];
    try {
      const buf = await phGet(
        `/api/projects/${pid}/session_recordings/${rid}/snapshots/?source=blob_v2&start_blob_key=${s}&end_blob_key=${e}`,
        true,
      );
      let chunk;
      try { chunk = zlib.gunzipSync(buf).toString('utf8'); } catch { chunk = buf.toString('utf8'); }
      text += (chunk.endsWith('\n') ? chunk : chunk + '\n');
    } catch { /* skip a failed blob chunk, keep the rest of the session */ }
  }
  const events = [];
  for (const ln of text.split('\n')) {
    if (!ln.trim()) continue;
    let arr;
    try { arr = JSON.parse(ln); } catch { continue; }
    const ev = Array.isArray(arr) ? arr[1] : arr;
    if (!ev) continue;
    if (ev.cv && typeof ev.data === 'string') {
      try {
        const inflated = zlib.gunzipSync(Buffer.from(ev.data, 'latin1')).toString('utf8');
        events.push({ timestamp: ev.timestamp, type: ev.type, data: JSON.parse(inflated) });
      } catch { /* skip undecodable event */ }
    } else {
      events.push(ev);
    }
  }
  events.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  return events;
}

function privacySafeReplayPath(value) {
  try {
    const url = new URL(String(value), 'https://replay.invalid');
    return url.pathname
      .replace(/^\/(result|report|compat|s)\/[^/]+/, '/$1/:id')
      .replace(/\/{2,}/g, '/');
  } catch {
    return '(navigation)';
  }
}

// ── behavioral timeline (textual context for the vision model, paired with frames) ─
export function buildTimeline(events) {
  const t0 = events.find(e => e.timestamp)?.timestamp || 0;
  const rel = ts => Math.round(((ts || t0) - t0) / 100) / 10; // seconds, 0.1 precision
  const out = [];
  for (const e of events) {
    if (e.type === 4 && e.data?.href) out.push({ t: rel(e.timestamp), kind: 'nav', detail: privacySafeReplayPath(e.data.href) });
    if (e.type === 3 && e.data?.source === 2) {                 // MouseInteraction
      const map = { 0: 'mouseup', 1: 'mousedown', 2: 'click', 3: 'contextmenu', 4: 'dblclick', 5: 'focus', 6: 'blur', 7: 'touchstart', 9: 'touchend' };
      out.push({ t: rel(e.timestamp), kind: map[e.data.type] || `mouse${e.data.type}`, detail: `@(${e.data.x},${e.data.y})` });
    }
    if (e.type === 3 && e.data?.source === 5 && e.data?.text != null) out.push({ t: rel(e.timestamp), kind: 'input', detail: '(text entry)' });
    if (e.type === 6 && e.data?.plugin?.includes('console')) {
      const p = e.data.payload; if (p?.level === 'error') out.push({ t: rel(e.timestamp), kind: 'console.error', detail: '(message withheld by privacy gate)' });
    }
  }
  return out;
}

export function assertExternalVideoPrivacy(events) {
  const unsafe = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|(?:19|20)\d{2}년\s*\d{1,2}월\s*\d{1,2}일|\b01[016789][- .]?\d{3,4}[- .]?\d{4}\b|https?:\/\/[^"\\\s]+[?#][^"\\\s]+/i;
  const assertSafeText = value => {
    if (typeof value === 'string' && unsafe.test(value)) throw new Error('privacy_gate_rejected');
  };
  const inspectNode = node => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 2 && /^(?:script|style)$/i.test(node.tagName || '')) return;
    if (node.type === 3) assertSafeText(node.textContent);
    if (node.type === 2) assertSafeText(node.attributes?.value);
    for (const child of node.childNodes || []) inspectNode(child);
  };
  for (const e of events) {
    if (e.type === 2) inspectNode(e.data?.node);
    if (e.type === 3 && e.data?.source === 0) {
      for (const added of e.data.adds || []) inspectNode(added?.node);
      for (const changed of e.data.texts || []) assertSafeText(changed?.value);
    }
    if (e.type === 3 && e.data?.source === 5 && e.data?.text != null) {
      const value = String(e.data.text);
      if (value && !/^[*•\s]+$/.test(value)) throw new Error('privacy_gate_rejected');
    }
  }
}

// pick frame offsets: clicks + navigations + periodic, deduped & capped
function pickOffsets(events, maxFrames) {
  const t0 = events.find(e => e.timestamp)?.timestamp || 0;
  const last = events[events.length - 1]?.timestamp || t0;
  const durMs = Math.max(0, last - t0);
  const marks = new Set([0]);
  for (const e of events) {
    if (e.type === 4 && e.data?.href) marks.add(e.timestamp - t0);                 // navigation
    if (e.type === 3 && e.data?.source === 2 && (e.data.type === 2 || e.data.type === 1)) marks.add(e.timestamp - t0); // click/down
  }
  const step = Math.max(2500, Math.round(durMs / 6));
  for (let t = step; t < durMs; t += step) marks.add(t);                            // periodic
  marks.add(Math.max(0, durMs - 200));                                             // final state
  let arr = [...marks].filter(m => m >= 0 && m <= durMs).sort((a, b) => a - b);
  // thin out frames closer than 700ms, then cap
  const thinned = [];
  for (const m of arr) if (!thinned.length || m - thinned[thinned.length - 1] > 700) thinned.push(m);
  if (thinned.length > maxFrames) {
    const out = [];
    for (let i = 0; i < maxFrames; i++) out.push(thinned[Math.round(i * (thinned.length - 1) / (maxFrames - 1))]);
    return [...new Set(out)];
  }
  return thinned;
}

// ── render rrweb events → PNG frames via headless chromium ────────────────────
let _pwChromium = null;
async function getChromium() {
  if (!_pwChromium) {
    try {
      ({ chromium: _pwChromium } = await import('playwright-core'));
    } catch {
      console.error(CHROME_HINT);
      process.exit(1);
    }
  }
  return _pwChromium;
}

async function launchChromium() {
  let executablePath;
  try {
    executablePath = resolveChrome();
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  const chromium = await getChromium();
  return chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
}

/**
 * Mount an rrweb Replayer in a headless page at the session's RECORDED viewport
 * and return { browser, page, vw, vh }. The caller drives playback (page.evaluate
 * window.__rep.pause(ms)), runs the deterministic layout audit and/or high-DPI
 * screenshots, then calls browser.close().
 *
 * dpr 2-3 gives crisp stills (a blurry DPR-1 webm is exactly how a real
 * nav-wrap bug once slipped past the vision pass).
 */
export async function mountReplayer(events, meta = {}, { dpr = 2 } = {}) {
  const metaEv = events.find(e => e.type === 4 && e.data?.width);
  const vw = metaEv?.data?.width || meta?.width || 390;
  const vh = metaEv?.data?.height || meta?.height || 780;
  const rrweb = fs.readFileSync(VENDOR_RRWEB, 'utf8');
  const browser = await launchChromium();
  const page = await browser.newPage({ viewport: { width: vw, height: vh }, deviceScaleFactor: dpr });
  await page.setContent('<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:#fff;overflow:hidden}#root,.replayer-wrapper,iframe{margin:0;border:0}.replayer-mouse,.replayer-mouse-tail{display:none!important}</style></head><body><div id="root"></div></body></html>');
  await page.addScriptTag({ content: rrweb });
  await page.evaluate(({ evs, w, h }) => {
    // eslint-disable-next-line no-undef
    window.__rep = new rrweb.Replayer(evs, {
      root: document.getElementById('root'),
      liveMode: false, skipInactive: false, mouseTail: false,
      showWarning: false, showDebug: false, UNSAFE_replayCanvas: true,
    });
    const wrap = document.querySelector('.replayer-wrapper');
    if (wrap) { wrap.style.transform = 'none'; wrap.style.position = 'fixed'; wrap.style.top = '0'; wrap.style.left = '0'; }
    const ifr = document.querySelector('.replayer-wrapper iframe');
    if (ifr) { ifr.style.width = w + 'px'; ifr.style.height = h + 'px'; }
  }, { evs: events, w: vw, h: vh });
  return { browser, page, vw, vh };
}

/**
 * Record the rrweb replay playing → a .webm video file.
 *
 * Video time is NOT session time: idle gaps are collapsed and `speed` > 1
 * compresses everything. That is why a **time map** is written next to the
 * video (`timemap.json`): playback progress is sampled during recording, so a
 * timestamp the model reports in video seconds can be translated back to the
 * real session second — the one that matches PostHog's replay player. See
 * videoToSession() / describeTimemap().
 *
 * Idle collapse is done HERE, deterministically, by jumping playback over
 * precomputed gaps — rrweb's own `skipInactive` only fast-forwards periods it
 * classifies as inactive (it looks for the next *user interaction*), so a
 * session that sits still without interactions replays in full real time. A
 * 500s stall then costs 500s of wall clock, which is exactly the case replay
 * analysis cares about most. `maxWallSeconds` is the hard backstop.
 *
 * This is what gets fed to the vision model (native video understanding,
 * see gemini-video.mjs).
 */
export async function recordVideo(events, meta, outDir, {
  maxSeconds = 90,          // how much SESSION time to render
  speed = 1,                // rrweb playback speed
  skipInactive = true,      // collapse idle gaps (see idleCollapseMs)
  maxWallSeconds = null,    // hard real-time budget; defaults to maxSeconds/speed
  idleCollapseMs = 5000,    // gaps at least this long get jumped over
  idleKeepMs = 1200,        // how much of a gap's tail still gets shown
} = {}) {
  if (!events.length) return null;
  const metaEv = events.find(e => e.type === 4 && e.data?.width);
  const vw = metaEv?.data?.width || meta?.width || 390;
  const vh = metaEv?.data?.height || meta?.height || 780;
  const t0 = events.find(e => e.timestamp)?.timestamp || 0;
  const last = events[events.length - 1]?.timestamp || t0;
  const activeMs = Math.min(maxSeconds * 1000, Math.max(3000, (last - t0)));
  fs.mkdirSync(outDir, { recursive: true });
  const rrweb = fs.readFileSync(VENDOR_RRWEB, 'utf8');
  const browser = await launchChromium();
  let videoPath = null;
  try {
    const context = await browser.newContext({ viewport: { width: vw, height: vh }, recordVideo: { dir: outDir, size: { width: vw, height: vh } } });
    const page = await context.newPage();
    const recStart = Date.now();   // playwright starts capturing at page creation
    await page.setContent('<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:#fff;overflow:hidden}#root,.replayer-wrapper,iframe{margin:0;border:0}.replayer-mouse-tail{display:none!important}.replayer-mouse{width:18px;height:18px;border-radius:50%;background:rgba(220,40,40,.45);border:2px solid #b00;position:absolute;z-index:99999}</style></head><body><div id="root"></div></body></html>');
    await page.addScriptTag({ content: rrweb });
    await page.evaluate(({ evs, w, h, spd, skip }) => {
      window.__rep = new rrweb.Replayer(evs, {
        root: document.getElementById('root'), liveMode: false, skipInactive: skip,
        mouseTail: false, showWarning: false, showDebug: false, speed: spd, UNSAFE_replayCanvas: true,
      });
      const ifr = document.querySelector('.replayer-wrapper iframe');
      if (ifr) { ifr.style.width = w + 'px'; ifr.style.height = h + 'px'; }
      const wrap = document.querySelector('.replayer-wrapper');
      if (wrap) { wrap.style.transform = 'none'; wrap.style.position = 'fixed'; wrap.style.top = '0'; wrap.style.left = '0'; }
      window.__rep.play(0);
    }, { evs: events, w: vw, h: vh, spd: speed, skip: skipInactive });
    // Idle gaps to jump over, in session ms relative to t0. Computed from the
    // event stream, so collapsing is deterministic and fully known up front.
    const gaps = [];
    if (skipInactive) {
      for (let i = 1; i < events.length; i++) {
        const a = (events[i - 1].timestamp || t0) - t0;
        const b = (events[i].timestamp || t0) - t0;
        if (b - a >= idleCollapseMs && a >= 0 && b <= activeMs) gaps.push({ from: a, to: b });
      }
    }
    const jumped = new Set();

    // poll playback: sample video↔session time, jump idle, respect both budgets
    const samples = [{ v: +((Date.now() - recStart) / 1000).toFixed(2), s: 0 }];
    const wallMs = (maxWallSeconds != null ? maxWallSeconds * 1000 : activeMs / speed) + 4000;
    const deadline = Date.now() + wallMs;
    let wallBudgetHit = false;
    while (true) {
      if (Date.now() >= deadline) { wallBudgetHit = true; break; }
      const st = await page.evaluate(() => {
        try { return { t: window.__rep.getCurrentTime?.() ?? 0, total: window.__rep.getMetaData?.()?.totalTime ?? null }; }
        catch { return null; }
      });
      if (st) {
        const prev = samples[samples.length - 1];
        samples.push({
          v: +((Date.now() - recStart) / 1000).toFixed(2),
          s: +(Math.max(prev.s, (st.t || 0) / 1000)).toFixed(2),   // playback only moves forward
        });
        if (st.total != null && st.t >= st.total - 200) break;
        if (st.t >= activeMs - 200) break;
        // sitting inside a known idle gap → jump to just before it ends, so the
        // frozen screen is still visible but its real duration is not paid for
        const g = gaps.find(x => !jumped.has(x.from) && st.t > x.from + 400 && st.t < x.to - idleKeepMs);
        if (g) {
          jumped.add(g.from);
          const target = Math.max(g.from, g.to - idleKeepMs);
          await page.evaluate(o => { try { window.__rep.play(o); } catch {} }, target);
        }
      }
      await page.waitForTimeout(250);
    }
    await page.waitForTimeout(400);
    // Partial coverage is partial coverage, whichever budget caused it: the
    // wall-clock backstop OR the maxSeconds session cap. Never report a
    // truncated render as if the whole session had been watched.
    const sessionSeconds = +(((last - t0) || 0) / 1000).toFixed(2);
    const renderedSessionSeconds = +(samples[samples.length - 1].s.toFixed(2));
    fs.writeFileSync(path.join(outDir, 'timemap.json'), JSON.stringify({
      speed, skipInactive, wallBudgetHit,
      truncated: wallBudgetHit || renderedSessionSeconds < sessionSeconds - 2,
      collapsedGaps: gaps.filter(g => jumped.has(g.from)).length,
      videoSeconds: +((Date.now() - recStart) / 1000).toFixed(2),
      sessionSeconds,
      renderedSessionSeconds,
      samples: thinSamples(samples),
    }, null, 1));
    const video = page.video();
    await context.close(); // finalizes the webm
    if (video) {
      videoPath = path.join(outDir, 'replay.webm');
      try { await video.saveAs(videoPath); } catch { videoPath = await video.path().catch(() => null); }
    }
  } finally {
    await browser.close();
  }
  return videoPath;
}

/**
 * Drop samples that linear interpolation already predicts within `tolSec`.
 * Constant-rate playback collapses to its endpoints; the jumps that matter —
 * where idle was skipped — are always kept, because that is exactly where
 * interpolation is most wrong.
 */
export function thinSamples(samples, { tolSec = 0.3, maxPoints = 400 } = {}) {
  if (!Array.isArray(samples) || samples.length <= 2) return samples || [];
  const out = [samples[0]];
  let anchor = samples[0];
  for (let i = 1; i < samples.length - 1; i++) {
    const next = samples[i + 1];
    const span = next.v - anchor.v;
    const f = span > 0 ? (samples[i].v - anchor.v) / span : 0;
    const interp = anchor.s + f * (next.s - anchor.s);
    if (Math.abs(interp - samples[i].s) > tolSec) { out.push(samples[i]); anchor = samples[i]; }
  }
  out.push(samples[samples.length - 1]);
  if (out.length <= maxPoints) return out;
  const kept = [out[0]];
  for (let i = 1; i < out.length - 1; i++) {
    if (i % Math.ceil((out.length - 2) / (maxPoints - 2)) === 0) kept.push(out[i]);
  }
  kept.push(out[out.length - 1]);
  return kept;
}

// ── video time ⇄ session time ────────────────────────────────────────────────
// A vision model reports timestamps in VIDEO seconds. Everything a human then
// does with them — opening the PostHog player, comparing against the behavioral
// timeline, judging "the user was stuck for 50s" — needs SESSION seconds.

export function readTimemap(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'timemap.json'), 'utf8')); } catch { return null; }
}

/** Video second → session second, piecewise-linear over the recorded samples. */
export function videoToSession(timemap, videoSec) {
  const s = timemap?.samples;
  if (!Array.isArray(s) || s.length < 2 || !Number.isFinite(videoSec)) return videoSec;
  if (videoSec <= s[0].v) return s[0].s;
  for (let i = 1; i < s.length; i++) {
    if (videoSec <= s[i].v) {
      const span = s[i].v - s[i - 1].v;
      const f = span > 0 ? (videoSec - s[i - 1].v) / span : 0;
      return Math.round((s[i - 1].s + f * (s[i].s - s[i - 1].s)) * 10) / 10;
    }
  }
  // Past the last sample (the map stops ~a poll before the video does), continue
  // at the LAST segment's local rate — never the overall rate, which a collapsed
  // gap inflates absurdly (500s of session inside 0.3s of video) — and never
  // beyond the session itself.
  const a = s[s.length - 2], b = s[s.length - 1];
  const rate = b.v > a.v ? (b.s - a.s) / (b.v - a.v) : 1;
  const ceiling = Number.isFinite(timemap.sessionSeconds) ? timemap.sessionSeconds : Infinity;
  return Math.round(Math.min(ceiling, b.s + (videoSec - b.v) * rate) * 10) / 10;
}

/** Session second → video second (inverse of videoToSession; same samples). */
export function sessionToVideo(timemap, sessionSec) {
  const s = timemap?.samples;
  if (!Array.isArray(s) || s.length < 2 || !Number.isFinite(sessionSec)) return sessionSec;
  if (sessionSec <= s[0].s) return s[0].v;
  for (let i = 1; i < s.length; i++) {
    if (sessionSec <= s[i].s) {
      const span = s[i].s - s[i - 1].s;
      const f = span > 0 ? (sessionSec - s[i - 1].s) / span : 0;
      return Math.round((s[i - 1].v + f * (s[i].v - s[i - 1].v)) * 10) / 10;
    }
  }
  return s[s.length - 1].v;
}

/** Deep link into PostHog's replay player at a given SESSION second. */
export function replayUrl(rid, sessionSec = null) {
  const { pid } = phAuth();
  const t = Number.isFinite(sessionSec) ? `?t=${Math.max(0, Math.round(sessionSec))}` : '';
  return `${PH_HOST}/project/${pid}/replay/${rid}${t}`;
}

/**
 * Human-readable notes about where playback compressed real time away.
 *
 * These spans are exactly the moments that matter most in replay analysis: a
 * long idle gap collapsed into a fraction of a second is a user sitting on a
 * frozen screen. Handing the model this list restores a signal that idle
 * compression would otherwise delete from the video.
 */
export function describeTimemap(timemap, { minSessionGapSec = 5 } = {}) {
  const s = timemap?.samples;
  if (!Array.isArray(s) || s.length < 2) return [];
  const speed = timemap.speed || 1;
  const notes = [];
  for (let i = 1; i < s.length; i++) {
    const dv = s[i].v - s[i - 1].v, ds = s[i].s - s[i - 1].s;
    if (ds < minSessionGapSec || dv <= 0) continue;
    if (ds / dv < speed * 2.5) continue;      // normal playback, not a collapsed span
    notes.push(`video ${s[i - 1].v.toFixed(1)}–${s[i].v.toFixed(1)}s covers session ${s[i - 1].s.toFixed(0)}–${s[i].s.toFixed(0)}s — ${ds.toFixed(0)}s of near-zero activity compressed (user idle, waiting, or stuck on a frozen screen)`);
  }
  return notes;
}

export async function renderFrames(events, meta, outDir, { maxFrames = 8 } = {}) {
  if (!events.length) return [];
  const metaEv = events.find(e => e.type === 4 && e.data?.width);
  const vw = metaEv?.data?.width || meta?.width || 390;
  const vh = metaEv?.data?.height || meta?.height || 780;
  fs.mkdirSync(outDir, { recursive: true });
  const rrweb = fs.readFileSync(VENDOR_RRWEB, 'utf8');
  const offsets = pickOffsets(events, maxFrames);

  const browser = await launchChromium();
  const frames = [];
  try {
    const page = await browser.newPage({ viewport: { width: vw, height: vh }, deviceScaleFactor: 1 });
    await page.setContent('<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:#fff;overflow:hidden}#root,.replayer-wrapper,iframe{margin:0;border:0}.replayer-mouse,.replayer-mouse-tail{display:none!important}</style></head><body><div id="root"></div></body></html>');
    await page.addScriptTag({ content: rrweb });
    await page.evaluate(({ evs, w, h }) => {
      // eslint-disable-next-line no-undef
      window.__rep = new rrweb.Replayer(evs, {
        root: document.getElementById('root'),
        liveMode: false, skipInactive: false, mouseTail: false,
        showWarning: false, showDebug: false, UNSAFE_replayCanvas: true,
      });
      const wrap = document.querySelector('.replayer-wrapper');
      if (wrap) { wrap.style.transform = 'none'; wrap.style.position = 'fixed'; wrap.style.top = '0'; wrap.style.left = '0'; }
      const ifr = document.querySelector('.replayer-wrapper iframe');
      if (ifr) { ifr.style.width = w + 'px'; ifr.style.height = h + 'px'; }
    }, { evs: events, w: vw, h: vh });

    for (let i = 0; i < offsets.length; i++) {
      const off = offsets[i];
      try {
        await page.evaluate(o => window.__rep.pause(o), off);
        await page.waitForTimeout(350); // let images/styles settle
        const file = path.join(outDir, `f${String(i).padStart(2, '0')}_${Math.round(off / 100) / 10}s.png`);
        const target = (await page.$('.replayer-wrapper iframe')) || page;
        await target.screenshot({ path: file });
        frames.push({ offsetSec: Math.round(off / 100) / 10, file });
      } catch { /* skip a bad frame */ }
    }
  } finally {
    await browser.close();
  }
  return frames;
}
