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

// ── behavioral timeline (textual context for the vision model, paired with frames) ─
export function buildTimeline(events) {
  const t0 = events.find(e => e.timestamp)?.timestamp || 0;
  const rel = ts => Math.round(((ts || t0) - t0) / 100) / 10; // seconds, 0.1 precision
  const out = [];
  for (const e of events) {
    if (e.type === 4 && e.data?.href) out.push({ t: rel(e.timestamp), kind: 'nav', detail: e.data.href });
    if (e.type === 3 && e.data?.source === 2) {                 // MouseInteraction
      const map = { 0: 'mouseup', 1: 'mousedown', 2: 'click', 3: 'contextmenu', 4: 'dblclick', 5: 'focus', 6: 'blur', 7: 'touchstart', 9: 'touchend' };
      out.push({ t: rel(e.timestamp), kind: map[e.data.type] || `mouse${e.data.type}`, detail: `@(${e.data.x},${e.data.y})` });
    }
    if (e.type === 3 && e.data?.source === 5 && e.data?.text != null) out.push({ t: rel(e.timestamp), kind: 'input', detail: '(text entry)' });
    if (e.type === 6 && e.data?.plugin?.includes('console')) {
      const p = e.data.payload; if (p?.level === 'error') out.push({ t: rel(e.timestamp), kind: 'console.error', detail: String(p.payload?.[0] || '').slice(0, 120) });
    }
  }
  return out;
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
 * Record the rrweb replay playing in real time → a .webm video file.
 * skipInactive collapses idle gaps so wall-time ≈ active interaction time.
 * This is what gets fed to the vision model (native video understanding,
 * see gemini-video.mjs).
 */
export async function recordVideo(events, meta, outDir, { maxSeconds = 90, speed = 1 } = {}) {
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
    await page.setContent('<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:#fff;overflow:hidden}#root,.replayer-wrapper,iframe{margin:0;border:0}.replayer-mouse-tail{display:none!important}.replayer-mouse{width:18px;height:18px;border-radius:50%;background:rgba(220,40,40,.45);border:2px solid #b00;position:absolute;z-index:99999}</style></head><body><div id="root"></div></body></html>');
    await page.addScriptTag({ content: rrweb });
    await page.evaluate(({ evs, w, h, spd }) => {
      window.__rep = new rrweb.Replayer(evs, {
        root: document.getElementById('root'), liveMode: false, skipInactive: true,
        mouseTail: false, showWarning: false, showDebug: false, speed: spd, UNSAFE_replayCanvas: true,
      });
      const ifr = document.querySelector('.replayer-wrapper iframe');
      if (ifr) { ifr.style.width = w + 'px'; ifr.style.height = h + 'px'; }
      const wrap = document.querySelector('.replayer-wrapper');
      if (wrap) { wrap.style.transform = 'none'; wrap.style.position = 'fixed'; wrap.style.top = '0'; wrap.style.left = '0'; }
      window.__rep.play(0);
    }, { evs: events, w: vw, h: vh, spd: speed });
    // wait until playback finishes (poll) or cap
    const deadline = Date.now() + activeMs / speed + 4000;
    while (Date.now() < deadline) {
      const done = await page.evaluate(() => { try { return window.__rep.getCurrentTime?.() >= (window.__rep.getMetaData?.()?.totalTime ?? 1e12) - 200; } catch { return false; } });
      if (done) break;
      await page.waitForTimeout(500);
    }
    await page.waitForTimeout(400);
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
