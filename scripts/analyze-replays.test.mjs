import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import {
  videoToSession,
  sessionToVideo,
  describeTimemap,
  thinSamples,
  buildTimeline,
  assertExternalVideoPrivacy,
} from './replay-lib.mjs';
import { frictionWindows, withSessionTimes, perSessionPrompt, renderReport, parseModelJson } from './analyze-replays.mjs';
import { analyzeReplayVideo } from './gemini-video.mjs';

// ── watching-mode selection, with the network stubbed out ───────────────────
// Records which transport each call reaches and what the video part asked for.
function stubGemini() {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init?.body || '{}');
    const u = String(url);
    if (u.includes('/interactions')) {
      calls.push({ transport: 'interactions', model: body.model, part: body.input?.[0] });
      return new Response(JSON.stringify({
        status: 'completed',
        usage: { total_input_tokens: 100, total_output_tokens: 10, total_thought_tokens: 5, total_tokens: 115,
          input_tokens_by_modality: [{ modality: 'image', tokens: 90 }] },
        steps: [{ type: 'thought', signature: 'x' }, { type: 'model_output', content: [{ type: 'text', text: '{"ok":1}' }] }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes(':generateContent')) {
      calls.push({ transport: 'generateContent', model: u.match(/models\/([^:]+):/)?.[1], part: body.contents?.[0]?.parts?.[0] });
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: '{"ok":1}' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 10, totalTokenCount: 210,
          promptTokensDetails: [{ modality: 'VIDEO', tokenCount: 190 }] },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected fetch: ${u}`);
  };
  return { calls, restore: () => { globalThis.fetch = realFetch; } };
}

const AGENTIC_MODEL = 'flash-video-understanding-test';
const STATIC_MODEL = 'flash-static-test';
const baseCall = { fileUri: 'files/abc', prompt: 'p', model: STATIC_MODEL, agenticModel: AGENTIC_MODEL };

test('auto mode samples short clips and navigates long ones', async () => {
  process.env.GEMINI_API_KEY = 'AIza-test';
  const { calls, restore } = stubGemini();
  try {
    const short = await analyzeReplayVideo({ ...baseCall, mode: 'auto', videoSeconds: 30, agenticMinVideoSeconds: 120 });
    assert.equal(short.mode, 'static', 'a 30s clip must not pay navigation overhead');
    assert.equal(calls.at(-1).transport, 'generateContent');

    const long = await analyzeReplayVideo({ ...baseCall, mode: 'auto', videoSeconds: 400, agenticMinVideoSeconds: 120 });
    assert.equal(long.mode, 'agentic');
    assert.equal(calls.at(-1).transport, 'interactions');
    assert.equal(calls.at(-1).model, AGENTIC_MODEL);

    // no duration known → no basis to skip navigation
    const unknown = await analyzeReplayVideo({ ...baseCall, mode: 'auto', videoSeconds: null });
    assert.equal(unknown.mode, 'agentic');
  } finally { restore(); }
});

test('the length floor applies only to auto, never to an explicit --mode', async () => {
  process.env.GEMINI_API_KEY = 'AIza-test';
  const { calls, restore } = stubGemini();
  try {
    const forced = await analyzeReplayVideo({ ...baseCall, mode: 'agentic', videoSeconds: 5, agenticMinVideoSeconds: 120 });
    assert.equal(forced.mode, 'agentic', 'an explicit request is honoured regardless of length');
    assert.equal(calls.at(-1).transport, 'interactions');

    const forcedStatic = await analyzeReplayVideo({ ...baseCall, mode: 'static', videoSeconds: 9999 });
    assert.equal(forcedStatic.mode, 'static');
  } finally { restore(); }
});

test('the static transport always pins fixed-rate sampling explicitly', async () => {
  process.env.GEMINI_API_KEY = 'AIza-test';
  const { calls, restore } = stubGemini();
  try {
    // without this, a model that CAN navigate does so on generateContent too and
    // answers with tool calls nothing can execute (finish=TOO_MANY_TOOL_CALLS)
    await analyzeReplayVideo({ ...baseCall, mode: 'static', model: AGENTIC_MODEL });
    assert.equal(calls.at(-1).part.media_processing, 'STATIC');
    assert.equal(calls.at(-1).model, AGENTIC_MODEL, 'compare runs keep the model fixed');
  } finally { restore(); }
});

test('a failing agentic transport falls back to static and says so', async () => {
  process.env.GEMINI_API_KEY = 'AIza-test';
  const notes = [];
  const realFetch = globalThis.fetch;
  let sawStatic = false;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/interactions')) {
      return new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 503 });
    }
    sawStatic = true;
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: '{"ok":1}' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 5, totalTokenCount: 6 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const r = await analyzeReplayVideo({ ...baseCall, mode: 'agentic', videoSeconds: 400, onNote: m => notes.push(m) });
    assert.equal(r.mode, 'static');
    assert.equal(r.telemetry.fallback, true, 'fallback is recorded in telemetry, not hidden');
    assert.ok(sawStatic);
    assert.match(notes.join(' '), /agentic failed/);
  } finally { globalThis.fetch = realFetch; }
});

/**
 * A replay of a 565s session rendered to a 67s video: idle compression
 * collapsed a 500s stall (session 25→525) into 1.5s of video. This is the
 * shape that makes video seconds unusable as session seconds.
 */
const TIMEMAP = {
  speed: 1,
  skipInactive: true,
  videoSeconds: 67,
  sessionSeconds: 565,
  samples: [
    { v: 0.5, s: 0 }, { v: 15.5, s: 15 }, { v: 25.5, s: 25 },
    { v: 27.0, s: 525 }, { v: 37.0, s: 535 }, { v: 67.0, s: 565 },
  ],
};

const REC = {
  recording_duration: 565, active_seconds: 40, click_count: 6, keypress_count: 12,
  console_error_count: 1, console_warn_count: 0, start_url: 'https://acme.test/en/start',
};
const TIMELINE = [
  { t: 15.2, kind: 'click', detail: '@(120,330)' },
  { t: 25.1, kind: 'click', detail: '@(190,336)' },
  { t: 525.4, kind: 'console.error', detail: 'upload failed: 504' },
  { t: 530.0, kind: 'click', detail: '@(190,336)' },
  { t: 530.6, kind: 'click', detail: '@(190,336)' },
  { t: 531.1, kind: 'click', detail: '@(190,336)' },
  { t: 531.7, kind: 'click', detail: '@(190,336)' },
];
const AUDIT = { defects: [], stills: ['/tmp/a.png'], viewport: '390×780' };

test('videoToSession maps through a collapsed stall', () => {
  assert.equal(videoToSession(TIMEMAP, 0.5), 0);
  assert.equal(videoToSession(TIMEMAP, 15.5), 15);
  // midway through the 1.5s of video that covers 500s of real time
  assert.equal(videoToSession(TIMEMAP, 26.25), 275);
  assert.equal(videoToSession(TIMEMAP, 37), 535);
  // before the first sample and past the last one stay finite and monotonic
  assert.equal(videoToSession(TIMEMAP, 0), 0);
  // past the end, extrapolation follows the last segment's rate and never
  // exceeds the session — the overall rate would be inflated by the collapsed gap
  assert.ok(videoToSession(TIMEMAP, 90) <= TIMEMAP.sessionSeconds,
    `extrapolated past the session: ${videoToSession(TIMEMAP, 90)}`);
  assert.ok(videoToSession(TIMEMAP, 68) > 565 - 5);
});

test('extrapolation past the map never inherits a collapsed gap rate', () => {
  // 500s of session collapsed into 0.3s of video: the overall rate is ~160s/s,
  // so extrapolating with it would invent minutes of session out of a stray frame
  const collapsed = {
    speed: 1, videoSeconds: 3.5, sessionSeconds: 502,
    samples: [{ v: 0.3, s: 0 }, { v: 1.3, s: 1 }, { v: 1.6, s: 500 }, { v: 3.1, s: 502 }],
  };
  const late = videoToSession(collapsed, 3.4);
  assert.ok(late <= 502, `extrapolated beyond the session: ${late}`);
  assert.ok(late >= 500, `lost the tail: ${late}`);
});

test('thinSamples keeps the jumps and drops the constant-rate middle', () => {
  const dense = [];
  for (let i = 0; i <= 40; i++) dense.push({ v: +(i * 0.25).toFixed(2), s: +(i * 0.25).toFixed(2) });
  const jumpV = dense[dense.length - 1].v + 0.25;
  dense.push({ v: jumpV, s: 500 });                       // the collapsed gap
  for (let i = 1; i <= 20; i++) dense.push({ v: +(jumpV + i * 0.25).toFixed(2), s: +(500 + i * 0.25).toFixed(2) });

  const thin = thinSamples(dense);
  assert.ok(thin.length < dense.length / 3, `expected heavy thinning, got ${thin.length}/${dense.length}`);
  assert.deepEqual(thin[0], dense[0]);
  assert.deepEqual(thin[thin.length - 1], dense[dense.length - 1]);
  // the thinned map must still resolve the jump: interpolation error stays small
  const tm = { speed: 1, sessionSeconds: 520, samples: thin };
  for (const p of dense) {
    assert.ok(Math.abs(videoToSession(tm, p.v) - p.s) < 1.5,
      `thinned map lost accuracy at v=${p.v}: ${videoToSession(tm, p.v)} vs ${p.s}`);
  }
  assert.deepEqual(thinSamples([{ v: 0, s: 0 }]), [{ v: 0, s: 0 }]);
  assert.deepEqual(thinSamples(null), []);
});

test('sessionToVideo inverts videoToSession at the sample points', () => {
  for (const { v, s } of TIMEMAP.samples) {
    assert.equal(sessionToVideo(TIMEMAP, s), v);
    assert.equal(videoToSession(TIMEMAP, v), s);
  }
});

test('time mapping degrades safely without a usable map', () => {
  assert.equal(videoToSession(null, 42), 42);
  assert.equal(sessionToVideo({ samples: [] }, 42), 42);
  assert.equal(videoToSession(TIMEMAP, undefined), undefined);
});

test('describeTimemap surfaces the compressed stall as text', () => {
  const notes = describeTimemap(TIMEMAP);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /video 25\.5–27\.0s covers session 25–525s/);
  assert.match(notes[0], /500s of near-zero activity/);
  // an uncompressed map has nothing to report
  assert.deepEqual(describeTimemap({ speed: 1, samples: [{ v: 0, s: 0 }, { v: 10, s: 10 }] }), []);
});

test('frictionWindows targets the stall, the error and the exit — in video seconds', () => {
  const w = frictionWindows(TIMELINE, TIMEMAP);
  assert.ok(w.length >= 2, `expected merged windows, got ${JSON.stringify(w)}`);
  const joined = w.join(' | ');
  assert.match(joined, /stall \/ idle in real time/);
  assert.match(joined, /console error/);
  assert.match(joined, /rapid repeated tapping/);
  assert.match(joined, /final seconds before the user left/);
  // every window is inside the video's own timeline, never session seconds
  for (const s of w) {
    const [a, b] = s.match(/video ([\d.]+)–([\d.]+)s/).slice(1).map(Number);
    assert.ok(a >= 0 && b <= TIMEMAP.videoSeconds + 1, `window ${s} outside the video`);
    assert.ok(b > a, `window ${s} is not forward-going`);
  }
});

test('frictionWindows is capped and needs no timemap', () => {
  const noisy = Array.from({ length: 40 }, (_, i) => ({ t: i * 2, kind: 'console.error', detail: 'x' }));
  assert.ok(frictionWindows(noisy, TIMEMAP, { max: 3 }).length <= 3);
  assert.doesNotThrow(() => frictionWindows(TIMELINE, null));
});

test('withSessionTimes annotates every timestamped finding', () => {
  const parsed = withSessionTimes({
    problems: [{ time_s: 26.25, observation: 'frozen' }, { observation: 'no timestamp' }],
    ui_ux_issues: [{ time_s: 37 }],
    drop_off: { at_time_s: 27, why: 'left' },
  }, TIMEMAP);
  assert.equal(parsed.problems[0].session_time_s, 275);
  assert.equal(parsed.problems[0].time_s, 26.25, 'video second is preserved for re-checking');
  assert.ok(!('session_time_s' in parsed.problems[1]));
  assert.equal(parsed.ui_ux_issues[0].session_time_s, 535);
  assert.equal(parsed.drop_off.at_session_time_s, 525);
  assert.deepEqual(withSessionTimes(null, TIMEMAP), null);
});

test('parseModelJson unfences the agentic transport output', () => {
  // the interactions API has no JSON response-mime knob, so JSON comes fenced
  assert.deepEqual(parseModelJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseModelJson('```\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseModelJson('{"a":1}'), { a: 1 });
  assert.deepEqual(parseModelJson('Here you go:\n{"a":1}\nhope that helps'), { a: 1 });
  assert.equal(parseModelJson('not json at all'), null);
  assert.equal(parseModelJson(''), null);
});

test('agentic prompt carries the no-audio rule, re-watch windows and the clock', () => {
  const p = perSessionPrompt(REC, TIMELINE, AUDIT, {}, { timemap: TIMEMAP, agentic: true });
  assert.match(p, /NO AUDIO TRACK/);
  assert.match(p, /Do not route this query through transcript/);
  assert.match(p, /RE-WATCH these windows/);
  assert.match(p, /VIDEO seconds/);
  assert.match(p, /67s of video covers 565s of real session time/);
  assert.match(p, /500s of near-zero activity/);
});

test('static prompt omits agentic watching instructions but keeps the clock', () => {
  const p = perSessionPrompt(REC, TIMELINE, AUDIT, {}, { timemap: TIMEMAP, agentic: false });
  assert.ok(!/RE-WATCH these windows/.test(p));
  assert.ok(!/NO AUDIO TRACK/.test(p));
  assert.match(p, /VIDEO seconds/);
});

test('external-video privacy gate strips identifiers and rejects private replay values', () => {
  const timeline = buildTimeline([
    { type: 4, timestamp: 1, data: { href: 'https://fortunedoge.chat/result/private-id?utm_source=meta' } },
    { type: 6, timestamp: 2, data: { plugin: 'console', payload: { level: 'error', payload: ['private URL?token=secret'] } } },
  ]);
  assert.equal(timeline[0].detail, '/result/:id');
  assert.equal(timeline[1].detail, '(message withheld by privacy gate)');
  assert.doesNotThrow(() => assertExternalVideoPrivacy([
    { type: 3, data: { source: 5, text: '****' } },
  ]));
  assert.throws(() => assertExternalVideoPrivacy([
    { type: 3, data: { source: 5, text: 'raw input' } },
  ]), /privacy_gate_rejected/);
  assert.throws(() => assertExternalVideoPrivacy([
    { type: 2, data: { node: { type: 0, childNodes: [{ type: 3, textContent: 'person@example.com' }] } } },
  ]), /privacy_gate_rejected/);
  assert.doesNotThrow(() => assertExternalVideoPrivacy([
    { type: 4, data: { href: 'https://fortunedoge.chat/?utm_source=meta&fbclid=ad-click-id' } },
  ]), 'navigation metadata is scrubbed before prompting and is not rendered into the replay pixels');

  const prompt = perSessionPrompt({
    ...REC,
    start_url: 'https://fortunedoge.chat/result/private-id?utm_source=meta&fbclid=secret',
  }, [], AUDIT, {}, { timemap: TIMEMAP, agentic: true });
  assert.match(prompt, /start surface \/result\/:id/);
  assert.doesNotMatch(prompt, /private-id|fbclid|utm_source/);
  assert.match(prompt, /never transcribe, infer, or repeat masked\/private user text/);
});

test('report shows watch cost, the mode comparison and session-time deep links', () => {
  const results = [{
    rid: '01930000-aaaa-bbbb-cccc-000000000001',
    friction: 12.5, viewport: '390×780', defects: [], timemap: TIMEMAP,
    analysis: {
      mode: 'agentic', model: 'flash-video-agentic', text: '{}',
      telemetry: { mode: 'agentic', inputTokens: 7791, outputTokens: 661, ms: 25400, thoughtSteps: 9 },
    },
    parsed: {
      session_one_liner: 'stuck on upload, left',
      reached_step: 'entry',
      drop_off: { at_step: 'upload', at_time_s: 27, at_session_time_s: 525, why: 'frozen screen' },
      problems: [{ severity: 'high', step: 'upload', time_s: 26.25, session_time_s: 275, observation: 'frozen at 0%', growth_fix: 'add a timeout', lever: 'activation' }],
      ui_ux_issues: [],
    },
  }];
  const comparisons = [{
    rid: '01930000-aaaa-bbbb-cccc-000000000001', sessionSeconds: 565, videoSeconds: 67,
    agentic: { inputTokens: 7791, ms: 25400 }, static: { inputTokens: 31204, ms: 15100 },
    agenticFindings: 2, staticFindings: 3,
  }];
  const md = renderReport('2026-08-11', 'gemini-3.6-flash', results, null, comparisons);
  assert.match(md, /How the sessions were watched/);
  assert.match(md, /agentic mode/);
  assert.match(md, /9\.0 avg watch\/think rounds/);
  assert.match(md, /Agentic vs static/);
  assert.match(md, /\*\*75%\*\*/, 'token saving is computed for the comparison table');
  assert.match(md, /session 525s/, 'drop-off is reported in real session time');
  assert.match(md, /565s session → 67s video/);
});
