#!/usr/bin/env node
/**
 * audit-replays.mjs — DETERMINISTIC layout/UX defect scan across real PostHog
 * session replays. No AI, no API cost: it renders each rrweb recording at the
 * user's recorded mobile viewport and MEASURES layout defects in the DOM.
 *
 * This is the backbone of "catch every UX problem from session replays": it is
 * cheap and reliable enough to run on every batch, and it closes the loop —
 * defects are tracked across runs so a fix can be VERIFIED and a regression
 * caught the moment it returns.
 *
 *   node scripts/audit-replays.mjs [--days 3] [--limit 40] [--dpr 2] [--shots]
 *
 *   --days N    look back N days of recordings (default 3)
 *   --limit N   max sessions to scan (default 40)
 *   --dpr N     render device pixel ratio for stills (default 2)
 *   --shots     also save a high-DPI screenshot for each session that has a defect
 *
 * Optional funnel-config.json keys:
 *   i18n.primary_locale + i18n.primary_script_regex — enable the i18n_leak check
 *   (text in the primary-locale script on a non-primary-locale page). The check
 *   silently skips when the config file or either key is absent.
 *
 * Output:
 *   REPLAY_LAYOUT_AUDIT_<date>.md         — frequency-ranked report (new/persisting/fixed)
 *   .funnel-state/layout-audit-state.json — regression memory across runs
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadEnv, loadConfig, ROOT_DIR } from './lib.mjs';
import { listRecordings, fetchDecodedEvents, frictionScore, mountReplayer } from './replay-lib.mjs';
import { auditReplayAtOffsets, defectKey } from './layout-audit.mjs';

const args = Object.fromEntries(process.argv.slice(2).join(' ').split('--').filter(Boolean)
  .map(s => s.trim().split(/\s+/)).map(([k, v]) => [k, v === undefined ? true : v]));
const DAYS = +(args.days || 3);
const LIMIT = +(args.limit || 40);
const DPR = +(args.dpr || 2);
const SHOTS = !!args.shots;
const SEV_W = { high: 5, med: 2, low: 1 };

const OUT_DIR = path.join(ROOT_DIR, '.funnel-state');
const STATE_FILE = path.join(OUT_DIR, 'layout-audit-state.json');
const SHOT_DIR = path.join(OUT_DIR, 'audit-shots');

function today() { return new Date().toISOString().slice(0, 10); }
function loadAuditState() { try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return { runs: [], defects: {} }; } }

async function main() {
  loadEnv();
  // i18n_leak is config-driven; the check auto-skips when funnel-config.json or
  // the i18n keys are absent.
  let config = {};
  try { config = loadConfig(); } catch { /* no funnel-config.json yet */ }
  const i18nOpts = {
    primaryLocale: config.i18n?.primary_locale || null,
    primaryScriptRegex: config.i18n?.primary_script_regex || null,
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  if (SHOTS) fs.mkdirSync(SHOT_DIR, { recursive: true });

  console.log(`🔎 Deterministic layout audit — last ${DAYS}d, up to ${LIMIT} sessions, DPR ${DPR}`);
  const recs = (await listRecordings({ days: DAYS, limit: Math.max(LIMIT * 2, 60) }))
    .map(r => ({ ...r, _f: frictionScore(r) }))
    .sort((a, b) => b._f - a._f)
    .slice(0, LIMIT);
  console.log(`Scanning ${recs.length} sessions…\n`);

  // defectKey -> { type, text, sev, sessions:Set, examples:[], viewports:Set }
  const agg = new Map();
  let scanned = 0, withDefects = 0;

  for (const [i, rec] of recs.entries()) {
    const rid = rec.id || rec.session_id || rec.recording_id;
    if (!rid) continue;
    process.stdout.write(`[${i + 1}/${recs.length}] ${rid} … `);
    let mount;
    try {
      const events = await fetchDecodedEvents(rid);
      if (!events.length) { console.log('no events'); continue; }
      mount = await mountReplayer(events, {}, { dpr: DPR });
      const defects = await auditReplayAtOffsets(mount.page, [800, 2500, 5000], i18nOpts);
      scanned++;
      if (defects.length) {
        withDefects++;
        if (SHOTS) {
          try {
            await mount.page.evaluate(() => { try { window.__rep.pause(900); } catch {} });
            await mount.page.waitForTimeout(400);
            const t = (await mount.page.$('.replayer-wrapper iframe')) || mount.page;
            await t.screenshot({ path: path.join(SHOT_DIR, `${rid}.png`), clip: { x: 0, y: 0, width: mount.vw, height: Math.min(mount.vh, 420) } }).catch(() => {});
          } catch {}
        }
      }
      for (const d of defects) {
        const k = defectKey(d);
        if (!agg.has(k)) agg.set(k, { type: d.type, text: d.text || '', region: d.region || '', sev: d.sev, sessions: new Set(), example: d.detail, viewports: new Set() });
        const a = agg.get(k);
        a.sessions.add(rid);
        a.viewports.add(`${mount.vw}×${mount.vh}`);
        if (SEV_W[d.sev] > SEV_W[a.sev]) a.sev = d.sev;
      }
      console.log(`${defects.length} defect(s) [vp ${mount.vw}×${mount.vh}]`);
    } catch (e) {
      console.log(`skip (${String(e.message || e).slice(0, 60)})`);
    } finally {
      if (mount?.browser) await mount.browser.close().catch(() => {});
    }
  }

  // rank by frequency × severity
  const findings = [...agg.entries()].map(([key, a]) => ({
    key, type: a.type, text: a.text, region: a.region, sev: a.sev,
    sessions: a.sessions.size, viewports: [...a.viewports].join(', '), example: a.example,
    score: a.sessions.size * SEV_W[a.sev],
  })).sort((x, y) => y.score - x.score);

  // ── regression tracking ──────────────────────────────────────────────
  const state = loadAuditState();
  const prev = state.defects || {};
  const date = today();
  const nowKeys = new Set(findings.map(f => f.key));
  const isNew = f => !prev[f.key];
  const resolved = Object.entries(prev)
    .filter(([k, v]) => !nowKeys.has(k) && (v.openRuns || 0) > 0 && !v.resolvedOn)
    .map(([k, v]) => ({ key: k, ...v }));

  const nextDefects = { ...prev };
  for (const f of findings) {
    const p = prev[f.key] || { firstSeen: date, openRuns: 0 };
    nextDefects[f.key] = { type: f.type, text: f.text, sev: f.sev, firstSeen: p.firstSeen || date,
      lastSeen: date, openRuns: (p.openRuns || 0) + 1, resolvedOn: null, peakSessions: Math.max(p.peakSessions || 0, f.sessions) };
  }
  for (const r of resolved) nextDefects[r.key] = { ...prev[r.key], resolvedOn: date };

  state.defects = nextDefects;
  state.runs = [...(state.runs || []), { date, scanned, withDefects, findings: findings.length }].slice(-30);
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));

  // ── report ───────────────────────────────────────────────────────────
  const L = [];
  L.push(`# 🔎 Session-Replay Layout Audit — ${date}`);
  L.push(`\n> DETERMINISTIC (no AI): rendered ${scanned} real PostHog replays at each user's recorded viewport and measured DOM layout defects.`);
  L.push(`> ${withDefects}/${scanned} sessions had ≥1 defect · ${findings.length} distinct issues.\n`);

  const fresh = findings.filter(isNew);
  if (fresh.length) {
    L.push(`## 🆕 NEW this run`);
    for (const f of fresh) L.push(`- **${badge(f)}** — affects **${f.sessions}** session(s) · ${f.viewports}\n  - \`${f.example}\``);
    L.push('');
  }
  L.push(`## 📊 All open defects (frequency × severity)`);
  L.push(`| # | severity | type | element | sessions | viewport | measurement |`);
  L.push(`|---|---|---|---|---|---|---|`);
  findings.forEach((f, n) => L.push(`| ${n + 1} | ${f.sev.toUpperCase()} | ${f.type} | ${f.text ? '“' + f.text + '”' : f.region} | ${f.sessions} | ${f.viewports} | ${f.example} |`));
  L.push('');
  if (resolved.length) {
    L.push(`## ✅ VERIFIED FIXED (seen in a prior run, gone now)`);
    for (const r of resolved) L.push(`- ${r.type} “${r.text || ''}” — open ${r.openRuns} run(s) since ${r.firstSeen}, not seen on ${date}. Closed-loop confirmed.`);
    L.push('');
  }
  // regression guard: anything that was resolved before but is back
  const regressed = findings.filter(f => prev[f.key]?.resolvedOn);
  if (regressed.length) {
    L.push(`## 🚨 REGRESSION (previously fixed, returned)`);
    for (const f of regressed) L.push(`- **${badge(f)}** — was fixed ${prev[f.key].resolvedOn}, back on ${date} in ${f.sessions} session(s).`);
    L.push('');
  }
  L.push(`---\n_Run: \`npm run audit-replays -- --days ${DAYS} --limit ${LIMIT}\`. State: \`${path.relative(ROOT_DIR, STATE_FILE)}\`._`);

  const outFile = path.join(ROOT_DIR, `REPLAY_LAYOUT_AUDIT_${date}.md`);
  fs.writeFileSync(outFile, L.join('\n'));
  console.log(`\n✅ ${outFile} — ${findings.length} distinct defects (${fresh.length} new, ${resolved.length} verified-fixed, ${regressed.length} regressed)`);
  if (findings.length) {
    console.log(`\nTop:`);
    findings.slice(0, 6).forEach((f, n) => console.log(`  ${n + 1}. [${f.sev.toUpperCase()}] ${f.type} ${f.text ? '“' + f.text + '”' : f.region} ×${f.sessions} sessions`));
  }
}

function badge(f) { return `[${f.sev.toUpperCase()}] ${f.type}${f.text ? ' “' + f.text + '”' : ' (' + f.region + ')'}`; }

main().catch(e => { console.error('FATAL', e); process.exit(1); });
