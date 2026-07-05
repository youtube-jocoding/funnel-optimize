/**
 * gemini-video.mjs — native Gemini Flash video understanding via the
 * Google Generative Language API (Files API + generateContent).
 *
 * This is the "watching eye" of the Session Replay Analysis capability: it
 * uploads a rendered replay .webm and asks a Gemini Flash model to read the
 * user's journey, diagnose product problems, pinpoint the drop-off cause, and
 * design growth-oriented fixes.
 *
 * Needs a NATIVE Google AI Studio key (GEMINI_API_KEY starting with "AIza").
 * OpenAI-style sk- keys do NOT work and cannot pass video.
 */
import fs from 'node:fs';

const GL = 'https://generativelanguage.googleapis.com';
const UPLOAD = `${GL}/upload/v1beta/files`;
// runtime model fallback chain (first that ListModels confirms wins)
const MODEL_CHAIN = (process.env.GEMINI_MODEL ? [process.env.GEMINI_MODEL] : [])
  .concat(['gemini-3.5-flash', 'gemini-flash-latest', 'gemini-2.5-flash']);

function key() {
  const k = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!k) throw new Error('GEMINI_API_KEY required (Google AI Studio key, starts with AIza)');
  return k;
}

export async function resolveModel() {
  const k = key();
  const r = await fetch(`${GL}/v1beta/models?key=${k}&pageSize=200`);
  if (!r.ok) throw new Error(`Gemini ListModels ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const ids = ((await r.json()).models || [])
    .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map(m => m.name.replace(/^models\//, ''));
  for (const want of MODEL_CHAIN) if (ids.includes(want)) return want;
  const flash = ids.find(x => /flash/i.test(x));
  if (!flash) throw new Error(`No flash generateContent model found. Available: ${ids.slice(0, 8).join(', ')}`);
  return flash;
}

/** Resumable upload of a local file → returns the File resource {uri, name, mimeType}. */
export async function uploadFile(filePath, mimeType = 'video/webm') {
  const k = key();
  const bytes = fs.readFileSync(filePath);
  const startRes = await fetch(`${UPLOAD}?key=${k}`, {
    method: 'POST',
    headers: {
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(bytes.length),
      'X-Goog-Upload-Header-Content-Type': mimeType,
      'Content-Type': 'application/json',
    },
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
  const k = key();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await fetch(`${GL}/v1beta/${fileName}?key=${k}`);
    if (r.ok) {
      const f = await r.json();
      if (f.state === 'ACTIVE') return f;
      if (f.state === 'FAILED') throw new Error('file processing FAILED');
    }
    await new Promise(s => setTimeout(s, intervalMs));
  }
  throw new Error('file did not become ACTIVE in time');
}

/**
 * generateContent over a video file + optional CRISP still images + text prompt.
 * The stills matter: a low-res DPR-1 webm is too blurry for fine layout defects
 * (a real nav-wrap bug was once missed exactly this way). High-DPI PNG
 * keyframes are inlined so the model can actually read small text (CJK etc.).
 */
export async function generateFromVideo(model, fileUri, mimeType, prompt, { temperature = 0.3, imagePaths = [] } = {}) {
  const k = key();
  const parts = [{ file_data: { mime_type: mimeType, file_uri: fileUri } }];
  for (const p of imagePaths) {
    try { parts.push({ inline_data: { mime_type: 'image/png', data: fs.readFileSync(p).toString('base64') } }); } catch { /* skip missing */ }
  }
  parts.push({ text: prompt });
  const body = {
    contents: [{ role: 'user', parts }],
    generationConfig: { temperature, responseMimeType: 'application/json' },
  };
  const r = await fetch(`${GL}/v1beta/models/${model}:generateContent?key=${k}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`generateContent ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const j = await r.json();
  const text = (j.candidates?.[0]?.content?.parts || []).map(p => p.text).filter(Boolean).join('\n');
  if (!text) throw new Error(`empty response: ${JSON.stringify(j).slice(0, 200)}`);
  return text;
}

/** One-shot: upload webm → wait active → analyze with the product/growth prompt + crisp stills. */
export async function analyzeReplayVideo({ videoPath, prompt, model, imagePaths = [] }) {
  const m = model || await resolveModel();
  const file = await uploadFile(videoPath, 'video/webm');
  await waitActive(file.name);
  const text = await generateFromVideo(m, file.uri, file.mimeType || 'video/webm', prompt, { imagePaths });
  return { model: m, fileUri: file.uri, text };
}
