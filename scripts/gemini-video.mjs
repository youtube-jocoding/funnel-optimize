/**
 * gemini-video.mjs — native Gemini video understanding via the Google
 * Generative Language API (Files API + two generation transports).
 *
 * This is the "watching eye" of the Session Replay Analysis capability: it
 * uploads a rendered replay .webm and asks a Gemini Flash model to read the
 * user's journey, diagnose product problems, pinpoint the drop-off cause, and
 * design growth-oriented fixes.
 *
 * ── Two watching modes ──────────────────────────────────────────────────────
 *   static  (`generateContent`) — the whole video is sampled at a fixed frame
 *           rate and ingested up front. Input cost grows LINEARLY with
 *           duration, so long sessions must be truncated to stay affordable.
 *   agentic (`interactions`)    — the model decides how to watch: fast-scan the
 *           whole session, then re-watch only the segments that matter at
 *           higher fidelity. Input cost grows SUBLINEARLY with duration, so a
 *           full-length session becomes affordable. Requires a model that
 *           supports tool-driven video watching (see resolveAgenticModel).
 *
 * Mode selection lives in `analyzeReplayVideo({ mode })`; agentic falls back to
 * static when no agentic-capable model is reachable.
 *
 * Needs a Google AI Studio key in GEMINI_API_KEY (`AIza…` or the newer `AQ.…`
 * format). OpenAI-style `sk-` keys do NOT work and cannot pass video.
 */
import fs from 'node:fs';

const GL = 'https://generativelanguage.googleapis.com';
const UPLOAD = `${GL}/upload/v1beta/files`;
// The agentic transport: the model runs its own video tools (scan / re-watch /
// re-sample) server-side and returns the finished interaction.
const INTERACTIONS = `${GL}/v1beta/interactions`;
// runtime model fallback chain for STATIC mode (first that ListModels confirms wins)
const MODEL_CHAIN = (process.env.GEMINI_MODEL ? [process.env.GEMINI_MODEL] : [])
  .concat(['gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-flash-latest', 'gemini-2.5-flash']);
// Models whose video understanding is tool-driven: on the interactions transport
// they run those tools themselves; on generateContent they must be pinned to
// fixed-rate sampling with media_processing (see generateFromVideo).
const AGENTIC_MODEL_RE = /video-understanding/i;
// Below this VIDEO length, navigating costs more than sampling. Measured on one
// model with one prompt: +4% input tokens at 115s, −74% at 565s. Treat as a
// starting prior, not a constant — re-measure with `--compare` on your sessions.
export const AGENTIC_MIN_VIDEO_SECONDS = +(process.env.AGENTIC_MIN_VIDEO_SECONDS || 120);

function key() {
  const k = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!k) throw new Error('GEMINI_API_KEY required (Google AI Studio key: "AIza…" or "AQ.…")');
  return k;
}
/** Key in a header, never in the URL — keeps it out of logs and error strings. */
function headers(extra = {}) {
  return { 'x-goog-api-key': key(), 'Content-Type': 'application/json', ...extra };
}

async function listModelIds() {
  const r = await fetch(`${GL}/v1beta/models?pageSize=300`, { headers: headers() });
  if (!r.ok) throw new Error(`Gemini ListModels ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return ((await r.json()).models || []).map(m => ({
    id: m.name.replace(/^models\//, ''),
    methods: m.supportedGenerationMethods || [],
  }));
}

export async function resolveModel() {
  const models = await listModelIds();
  // static mode goes through generateContent, and agentic-only models cannot
  // serve it (they answer with unexecutable video tool calls) — exclude them.
  const ids = models
    .filter(m => m.methods.includes('generateContent') && !AGENTIC_MODEL_RE.test(m.id))
    .map(m => m.id);
  for (const want of MODEL_CHAIN) if (ids.includes(want)) return want;
  const flash = ids.find(x => /flash/i.test(x));
  if (!flash) throw new Error(`No flash generateContent model found. Available: ${ids.slice(0, 8).join(', ')}`);
  return flash;
}

/**
 * Resolve a model that can watch video agentically, or null when none is
 * reachable with this key (then the caller stays on static mode).
 * GEMINI_AGENTIC_MODEL pins one explicitly and skips discovery.
 */
export async function resolveAgenticModel() {
  if (process.env.GEMINI_AGENTIC_MODEL) return process.env.GEMINI_AGENTIC_MODEL;
  try {
    return (await listModelIds()).map(m => m.id).find(id => AGENTIC_MODEL_RE.test(id)) || null;
  } catch { return null; }
}

/** Resumable upload of a local file → returns the File resource {uri, name, mimeType}. */
export async function uploadFile(filePath, mimeType = 'video/webm') {
  const bytes = fs.readFileSync(filePath);
  const startRes = await fetch(UPLOAD, {
    method: 'POST',
    headers: headers({
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(bytes.length),
      'X-Goog-Upload-Header-Content-Type': mimeType,
    }),
    body: JSON.stringify({ file: { display_name: filePath.split('/').pop() } }),
  });
  if (!startRes.ok) throw new Error(`upload start ${startRes.status}: ${(await startRes.text()).slice(0, 200)}`);
  const uploadUrl = startRes.headers.get('x-goog-upload-url');
  if (!uploadUrl) throw new Error('no resumable upload URL returned');
  const upRes = await fetch(uploadUrl, {
    method: 'POST',
    headers: { 'X-Goog-Upload-Command': 'upload, finalize', 'X-Goog-Upload-Offset': '0', 'Content-Length': String(bytes.length) },
    body: bytes,
  });
  if (!upRes.ok) throw new Error(`upload finalize ${upRes.status}: ${(await upRes.text()).slice(0, 200)}`);
  return (await upRes.json()).file;
}

/** Poll a File until state === ACTIVE (video processing). */
export async function waitActive(fileName, { timeoutMs = 120000, intervalMs = 2500 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await fetch(`${GL}/v1beta/${fileName}`, { headers: headers() });
    if (r.ok) {
      const f = await r.json();
      if (f.state === 'ACTIVE') return f;
      if (f.state === 'FAILED') throw new Error('file processing FAILED');
    }
    await new Promise(s => setTimeout(s, intervalMs));
  }
  throw new Error('file did not become ACTIVE in time');
}

// ── telemetry ────────────────────────────────────────────────────────────────
// Normalized across both transports so agentic and static runs are comparable
// (the two APIs report usage under different names and letter cases).
function telemetry({ mode, transport, model, ms, input, output, thought, total, byModality, thoughtSteps }) {
  return {
    mode, transport, model, ms,
    inputTokens: input ?? 0, outputTokens: output ?? 0,
    thoughtTokens: thought ?? 0, totalTokens: total ?? 0,
    byModality: byModality || {},
    // Reasoning steps the model took before answering. In agentic mode each
    // extra step is a watch/re-watch round, so this is a PROXY for how much
    // re-watching happened — not an exact tool-call count.
    thoughtSteps: thoughtSteps ?? null,
  };
}

function imageParts(imagePaths, build) {
  const out = [];
  for (const p of imagePaths) {
    try { out.push(build(fs.readFileSync(p).toString('base64'))); } catch { /* skip missing */ }
  }
  return out;
}

/**
 * STATIC transport: generateContent over a video file + optional CRISP still
 * images + text prompt.
 * The stills matter: a low-res DPR-1 webm is too blurry for fine layout defects
 * (a real nav-wrap bug was once missed exactly this way). High-DPI PNG
 * keyframes are inlined so the model can actually read small text (CJK etc.).
 */
export async function generateFromVideo(model, fileUri, mimeType, prompt, {
  temperature = 0.3, imagePaths = [], fps = null, mediaProcessing = 'STATIC',
} = {}) {
  const videoPart = { file_data: { mime_type: mimeType, file_uri: fileUri } };
  if (fps) videoPart.video_metadata = { fps };
  // Fixed-rate sampling must be requested explicitly: models that CAN watch
  // agentically default to doing so even here, and then answer with video tool
  // calls this transport cannot execute (finish=TOO_MANY_TOOL_CALLS, empty text).
  // Public models accept the field too, so it is always safe to send.
  if (mediaProcessing) videoPart.media_processing = mediaProcessing;
  const parts = [
    videoPart,
    ...imageParts(imagePaths, data => ({ inline_data: { mime_type: 'image/png', data } })),
    { text: prompt },
  ];
  const t0 = Date.now();
  const r = await fetch(`${GL}/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: { temperature, responseMimeType: 'application/json' },
    }),
  });
  if (!r.ok) throw new Error(`generateContent ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const j = await r.json();
  const cand = j.candidates?.[0];
  const text = (cand?.content?.parts || []).map(p => p.text).filter(Boolean).join('\n');
  if (!text) {
    // An agentic-only model answers generateContent with video tool calls that
    // nothing on this side can execute — say so instead of "empty response".
    if (cand?.finishReason === 'TOO_MANY_TOOL_CALLS' || /function call/i.test(cand?.finishMessage || '')) {
      throw new Error(`model "${model}" answered with its own video tool calls (finish=${cand.finishReason}) — send media_processing: "STATIC" for fixed-rate sampling, or run it in agentic mode`);
    }
    throw new Error(`empty response (finish=${cand?.finishReason}): ${JSON.stringify(j).slice(0, 200)}`);
  }
  const um = j.usageMetadata || {};
  const byModality = {};
  for (const d of um.promptTokensDetails || []) byModality[String(d.modality).toLowerCase()] = d.tokenCount;
  return {
    text,
    telemetry: telemetry({
      mode: 'static', transport: 'generateContent', model, ms: Date.now() - t0,
      input: um.promptTokenCount, output: um.candidatesTokenCount,
      thought: um.thoughtsTokenCount, total: um.totalTokenCount, byModality,
    }),
  };
}

/**
 * AGENTIC transport: the interactions API. The model plans its own watching —
 * fast-scan, then re-watch the segments that matter — and executes those video
 * tools server-side, so a long session costs far less than fixed-rate sampling.
 *
 * Differences from the static transport that callers must know about:
 *   - no responseMimeType/temperature knobs, so JSON comes back fenced in
 *     ```json … ``` and must be unfenced by the caller;
 *   - usage is reported per input modality, which is what makes an
 *     agentic-vs-static cost comparison meaningful.
 */
export async function generateAgentic(model, fileUri, mimeType, prompt, { imagePaths = [] } = {}) {
  const input = [
    { type: 'video', uri: fileUri, mime_type: mimeType },
    ...imageParts(imagePaths, data => ({ type: 'image', mime_type: 'image/png', data })),
    { type: 'text', text: prompt },
  ];
  const t0 = Date.now();
  const r = await fetch(INTERACTIONS, { method: 'POST', headers: headers(), body: JSON.stringify({ model, input }) });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`interactions ${r.status}: ${JSON.stringify(body.error?.message || body).slice(0, 300)}`);
  if (body.status && body.status !== 'completed') throw new Error(`interaction status=${body.status} (id ${body.id})`);
  const steps = body.steps || [];
  const text = steps
    .filter(s => s.type === 'model_output')
    .flatMap(s => s.content || [])
    .map(c => c.text).filter(Boolean).join('\n');
  if (!text) throw new Error(`empty interaction response: ${JSON.stringify(body).slice(0, 200)}`);
  const u = body.usage || {};
  const byModality = {};
  for (const d of u.input_tokens_by_modality || []) byModality[String(d.modality).toLowerCase()] = d.tokens;
  return {
    text,
    telemetry: telemetry({
      mode: 'agentic', transport: 'interactions', model, ms: Date.now() - t0,
      input: u.total_input_tokens, output: u.total_output_tokens,
      thought: u.total_thought_tokens, total: u.total_tokens, byModality,
      thoughtSteps: steps.filter(s => s.type === 'thought').length,
    }),
  };
}

/**
 * One-shot: upload webm → wait active → analyze with the product/growth prompt
 * + crisp stills.
 *
 * mode:
 *   'auto'    — agentic when an agentic-capable model is reachable AND the clip
 *               is long enough to pay for navigation (see AGENTIC_MIN_VIDEO_SECONDS)
 *   'agentic' — agentic regardless of length, falling back if the transport fails
 *   'static'  — fixed-rate generateContent
 * Returns { model, mode, fileUri, text, telemetry } — telemetry carries tokens,
 * latency and (agentic) how many reasoning/watch rounds the model took.
 */
export async function analyzeReplayVideo({
  videoPath, prompt, model, imagePaths = [], mode = 'auto', agenticModel, fileUri, mimeType, onNote,
  videoSeconds = null, agenticMinVideoSeconds = AGENTIC_MIN_VIDEO_SECONDS,
} = {}) {
  const note = onNote || (() => {});
  let uri = fileUri, mt = mimeType || 'video/webm';
  if (!uri) {
    const file = await uploadFile(videoPath, 'video/webm');
    await waitActive(file.name);
    uri = file.uri;
    mt = file.mimeType || 'video/webm';
  }

  const wantAgentic = mode === 'agentic' || mode === 'auto';
  let am = wantAgentic ? (agenticModel !== undefined ? agenticModel : await resolveAgenticModel()) : null;
  if (wantAgentic && !am && mode === 'agentic') note('no agentic-capable model reachable — falling back to static');
  // Navigating a short clip costs more than just sampling it: measured on one
  // model, agentic ran 4% ABOVE static at 115s and 74% BELOW it at 565s. Only
  // 'auto' applies the floor — an explicit --mode agentic is honoured as asked.
  if (am && mode === 'auto' && Number.isFinite(videoSeconds) && videoSeconds < agenticMinVideoSeconds) {
    note(`video is ${Math.round(videoSeconds)}s (< ${agenticMinVideoSeconds}s) — fixed-rate sampling is cheaper at this length`);
    am = null;
  }

  if (am) {
    try {
      const { text, telemetry: t } = await generateAgentic(am, uri, mt, prompt, { imagePaths });
      return { model: am, mode: 'agentic', fileUri: uri, text, telemetry: t };
    } catch (e) {
      note(`agentic failed (${e.message.slice(0, 120)}) — falling back to static`);
    }
  }
  const m = model || await resolveModel();
  const { text, telemetry: t } = await generateFromVideo(m, uri, mt, prompt, { imagePaths });
  return { model: m, mode: 'static', fileUri: uri, text, telemetry: { ...t, fallback: Boolean(am) } };
}

/** text-only generateContent (used for cross-session synthesis — no video part). */
export async function generateText(model, prompt, { temperature = 0.3, json = true } = {}) {
  const r = await fetch(`${GL}/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { temperature, ...(json ? { responseMimeType: 'application/json' } : {}) },
    }),
  });
  if (!r.ok) throw new Error(`generateText ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return ((await r.json()).candidates?.[0]?.content?.parts || []).map(p => p.text).filter(Boolean).join('\n');
}
