/**
 * layout-audit.mjs — DETERMINISTIC, model-free UX/layout defect detection
 * run against a replayed rrweb session (or any live page) in headless Chrome.
 *
 * WHY THIS EXISTS (born from a real miss):
 *   An earlier replay pipeline fed the vision model only a low-res DPR-1
 *   compressed webm and trusted the model to "notice" layout bugs. It missed a
 *   glaring sticky-nav wrap/overlap that was in frame 1 of every mobile session.
 *   A vision model on a blurry video is the WRONG tool for pixel-deterministic
 *   defects.
 *
 *   This module reads the real DOM/CSSOM of the replayed page and MEASURES the
 *   defects. No model, no resolution loss, no prompt luck. The same nav bug is
 *   caught in milliseconds on every mobile session.
 *
 * It runs INSIDE the replayer iframe (window.__rep mounted by replay-lib.mjs),
 * or against `document` directly when auditing a live page (set rootIsIframe=false).
 *
 * Checks (ranked by catch-value / false-positive-risk):
 *   1. unexpected_wrap   — short label rendered on >=2 VISUAL lines (Range rects).
 *                          The highest-value check: caught logo + both nav links.
 *   2. viewport_overflow — page content wider than the viewport (horizontal scroll).
 *   3. overlap           — two visible short text/interactive boxes intersect.
 *   4. clipped_text      — text wider than its box under overflow:hidden/clip.
 *   5. tiny_tap_target   — interactive element < 44px (a11y), low severity.
 *   6. i18n_leak         — text in the product's primary-locale script visible on
 *                          a page whose locale is NOT the primary locale
 *                          (config-driven via opts.primaryLocale + opts.primaryScriptRegex;
 *                          skipped when either is missing).
 *
 * The wrap check uses Range.getClientRects() for TRUE visual line count, which is
 * robust to padding / min-height (e.g. min-h-11 tap targets) that fool a naive
 * clientHeight/lineHeight ratio.
 */

/**
 * The audit function. Serialized & executed in the browser by page.evaluate().
 * `opts.rootIsIframe` true → audit the rrweb `.replayer-wrapper iframe` document;
 * false → audit the top `document` (live-page mode).
 * `opts.primaryLocale` + `opts.primaryScriptRegex` (string, compiled with
 * `new RegExp`) enable the i18n_leak check; leave either unset to skip it.
 */
export function auditLayout(opts) {
  const rootIsIframe = !opts || opts.rootIsIframe !== false;
  let idoc, iwin;
  if (rootIsIframe) {
    const ifr = document.querySelector('.replayer-wrapper iframe');
    if (!ifr || !ifr.contentDocument) return { ok: false, reason: 'no replayer iframe', defects: [] };
    idoc = ifr.contentDocument; iwin = ifr.contentWindow;
  } else {
    idoc = document; iwin = window;
  }
  const VW = iwin.innerWidth || idoc.documentElement.clientWidth;
  const VH = iwin.innerHeight || idoc.documentElement.clientHeight;
  const defects = [];
  const cs = el => iwin.getComputedStyle(el);
  const txt = el => (el.textContent || '').trim().replace(/\s+/g, ' ');
  const inView = el => {
    const r = el.getBoundingClientRect(); const s = cs(el);
    return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none' &&
      (+s.opacity || 1) > 0.05 && r.bottom > -4 && r.top < VH * 4;
  };
  const sel = el => {
    let s = el.tagName.toLowerCase();
    if (el.id) return s + '#' + el.id;
    const c = (el.className && el.className.toString().trim().split(/\s+/)[0]) || '';
    if (c) s += '.' + c;
    return s;
  };
  // region label by vertical position + nearest landmark
  const region = el => {
    let n = el;
    while (n && n !== idoc.body) {
      const t = n.tagName ? n.tagName.toLowerCase() : '';
      if (t === 'nav' || t === 'header') return 'header/nav';
      if (t === 'footer') return 'footer';
      n = n.parentElement;
    }
    const top = el.getBoundingClientRect().top;
    if (top < VH * 0.18) return 'top';
    if (top > VH * 0.8) return 'bottom';
    return 'body';
  };
  // Per-character walk → true visual lines + whether any break is MID-WORD.
  // Mid-word (no whitespace at the wrap boundary) is ALWAYS a bug ("Uplo"/"ad").
  // A break at a space ("Upload a"/"photo") is normal wrapping, not a defect.
  const wrapInfo = el => {
    try {
      const tn = (el.childNodes.length === 1 && el.firstChild?.nodeType === 3) ? el.firstChild : null;
      if (!tn) { // fallback: visual line count only
        const rg = idoc.createRange(); rg.selectNodeContents(el);
        const tops = []; for (const r of [...rg.getClientRects()].filter(r => r.width > 0 && r.height > 0)) if (!tops.some(t => Math.abs(t - r.top) < 3)) tops.push(r.top);
        return { lines: tops.length || 1, midword: false };
      }
      const s = tn.textContent; const rg = idoc.createRange();
      const lineText = []; let curTop = null, cur = '';
      for (let i = 0; i < s.length; i++) {
        rg.setStart(tn, i); rg.setEnd(tn, i + 1);
        const r = rg.getBoundingClientRect();
        if (!r.height) { cur += s[i]; continue; }
        if (curTop === null || Math.abs(r.top - curTop) < 3) { cur += s[i]; curTop = curTop ?? r.top; }
        else { lineText.push(cur); cur = s[i]; curTop = r.top; }
      }
      if (cur) lineText.push(cur);
      let midword = false;
      for (let i = 0; i < lineText.length - 1; i++) {
        if (lineText[i] && lineText[i + 1] && !/\s$/.test(lineText[i]) && !/^\s/.test(lineText[i + 1])) midword = true;
      }
      return { lines: lineText.length || 1, midword };
    } catch { return { lines: 1, midword: false }; }
  };
  const isControl = el => { const t = el.tagName.toLowerCase(); return t === 'a' || t === 'button' || el.getAttribute('role') === 'button' || (region(el) === 'header/nav'); };

  // 2) viewport horizontal overflow
  const root = idoc.documentElement, body = idoc.body;
  const scrollW = Math.max(root.scrollWidth, body ? body.scrollWidth : 0);
  if (scrollW > VW + 3) {
    defects.push({ type: 'viewport_overflow', sev: 'high', region: 'page',
      detail: `page content ${scrollW}px is wider than the ${VW}px viewport → horizontal scroll` });
  }

  // 6) i18n leak — text in the product's PRIMARY-locale script rendered while the
  //    page locale is NOT the primary locale (untranslated strings leaking through,
  //    e.g. a non-primary-locale user shown primary-language labels). A vision pass
  //    only ever describes this vaguely ("a sudden language switch"); this turns it
  //    into a DETERMINISTIC, always-on, regression-guarded defect so it's never
  //    missed. Note: catches DOM text only; text baked into images is covered by
  //    the vision prompt's language-consistency check.
  //    Config-driven: requires opts.primaryLocale (e.g. "ko") + opts.primaryScriptRegex
  //    (e.g. a character-class for the primary script). Skipped when either is missing.
  const primaryLocale = (opts && opts.primaryLocale ? String(opts.primaryLocale) : '').toLowerCase().slice(0, 2);
  let primaryScript = null;
  try { if (opts && opts.primaryScriptRegex) primaryScript = new RegExp(opts.primaryScriptRegex); } catch { primaryScript = null; }
  const pageLang = (root.getAttribute('lang') || (body && body.getAttribute('lang')) || '').toLowerCase().slice(0, 2);
  if (primaryLocale && primaryScript && pageLang && pageLang !== primaryLocale && body) {
    const tw = idoc.createTreeWalker(body, NodeFilter.SHOW_TEXT, null);
    const leakSeen = new Set();
    let tn;
    while ((tn = tw.nextNode())) {
      const t = (tn.textContent || '').trim();
      if (!t || !primaryScript.test(t)) continue;
      const el = tn.parentElement;
      if (!el || !inView(el)) continue;
      // skip explicitly lang-tagged primary-locale islands (an intentional <… lang="…">)
      const tagged = el.closest('[lang]');
      if (tagged && (tagged.getAttribute('lang') || '').toLowerCase().startsWith(primaryLocale)) continue;
      const snippet = t.slice(0, 30);
      if (leakSeen.has(snippet)) continue;
      leakSeen.add(snippet);
      defects.push({ type: 'i18n_leak', sev: 'high', sel: sel(el), region: region(el),
        text: snippet, detail: `primary-locale ("${primaryLocale}") text on a "${pageLang}" page (script mismatch): "${snippet}"` });
      if (leakSeen.size >= 6) break;
    }
  }

  const labelSel = 'a,button,[role=button],h1,h2,h3,h4,nav span,label';
  const labels = [...idoc.querySelectorAll(labelSel)].filter(inView);

  // 1) wrap defects — classified by SEVERITY so we never cry wolf:
  //    midword_break  HIGH  — break inside a word ("Uplo"/"ad"). always a bug.
  //    control_wrap   HIGH  — a nav/header/button label on >=2 lines. should be 1.
  //    heading_multiline LOW — a body heading on >=3 lines (informational; word-wraps are usually fine).
  // + 4) clipped text.
  for (const el of labels) {
    const t = txt(el); if (!t || t.length > 26) continue;
    const childTextEls = [...el.children].filter(c => (c.textContent || '').trim().length > 0).length;
    if (childTextEls > 1) continue;
    const st = cs(el);
    const w = wrapInfo(el);
    if (w.midword) {
      defects.push({ type: 'midword_break', sev: 'high', sel: sel(el), region: region(el),
        text: t.slice(0, 28), detail: `"${t}" breaks MID-WORD across ${w.lines} lines (font ${st.fontSize}) — needs break-keep / smaller font / nowrap` });
    } else if (w.lines >= 2 && isControl(el)) {
      // header/nav wrapping is high-impact; footer legal-link wrapping is lower.
      const rg = region(el);
      defects.push({ type: 'control_wrap', sev: rg === 'footer' ? 'med' : 'high', sel: sel(el), region: rg,
        text: t.slice(0, 28), detail: `${rg === 'footer' ? 'footer' : 'nav/header/button'} label "${t}" wraps to ${w.lines} lines (font ${st.fontSize}) — should stay 1 line` });
    } else if (w.lines >= 3 && /^h[1-4]$/.test(el.tagName.toLowerCase())) {
      defects.push({ type: 'heading_multiline', sev: 'low', sel: sel(el), region: region(el),
        text: t.slice(0, 28), detail: `heading "${t}" wraps to ${w.lines} lines (font ${st.fontSize})` });
    }
    if (el.scrollWidth > el.clientWidth + 3 && /hidden|clip/.test(st.overflowX)) {
      defects.push({ type: 'clipped_text', sev: 'med', sel: sel(el), region: region(el),
        text: t.slice(0, 28), detail: `text ${el.scrollWidth}px clipped to ${el.clientWidth}px box` });
    }
  }

  // 3) overlap of sibling short text/interactive boxes.
  // Skip position:sticky/fixed-layered elements — a sticky nav (or a modal/overlay)
  // intentionally overlays scrolling content and has its own background; that's not a
  // defect. Only same-flow collisions are real overlaps.
  const isLayered = el => {
    let n = el;
    while (n && n !== idoc.body) { const p = cs(n).position; if (p === 'sticky' || p === 'fixed') return true; n = n.parentElement; }
    return false;
  };
  const boxes = labels.map(el => ({ el, r: el.getBoundingClientRect(), t: txt(el) }))
    .filter(b => b.t && b.t.length <= 26 && b.r.width > 4 && b.r.height > 4 && !isLayered(b.el));
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const ox = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
      const oy = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
      if (ox > 4 && oy > 4) {
        const area = ox * oy, minA = Math.min(a.r.width * a.r.height, b.r.width * b.r.height);
        if (area > 0.35 * minA) {
          defects.push({ type: 'overlap', sev: 'high', region: region(a.el),
            detail: `"${a.t.slice(0, 14)}" overlaps "${b.t.slice(0, 14)}" by ${Math.round(ox)}×${Math.round(oy)}px` });
        }
      }
    }
  }

  // 5) tiny tap targets — flag only genuinely hard-to-hit ones (too short, or
  // tiny in both dims). A narrow-but-tall text link (e.g. "Tests" 35×44) is fine.
  for (const el of [...idoc.querySelectorAll('a,button,[role=button]')].filter(inView)) {
    const r = el.getBoundingClientRect();
    if (r.height > 1 && (r.height < 32 || r.width < 24)) {
      defects.push({ type: 'tiny_tap_target', sev: 'low', sel: sel(el), region: region(el),
        text: txt(el).slice(0, 18), detail: `${Math.round(r.width)}×${Math.round(r.height)}px (<44px a11y target)` });
    }
  }

  // unique within this frame
  const seen = new Set(), uniq = [];
  for (const d of defects) {
    const k = d.type + '|' + (d.text || '') + '|' + (d.detail || '').slice(0, 36);
    if (!seen.has(k)) { seen.add(k); uniq.push(d); }
  }
  return { ok: true, viewport: VW + '×' + VH, defectCount: uniq.length, defects: uniq };
}

/**
 * Audit a replayed page at several playback offsets and union the defects.
 * `page` is a Playwright page with window.__rep (rrweb Replayer) mounted.
 * Pass `primaryLocale` + `primaryScriptRegex` (from config.i18n) to enable the
 * i18n_leak check; it skips itself when either is missing.
 */
export async function auditReplayAtOffsets(page, offsets = [800, 2500, 5000], { rootIsIframe = true, settleMs = 420, primaryLocale = null, primaryScriptRegex = null } = {}) {
  const merged = {};
  for (const off of offsets) {
    try {
      await page.evaluate(o => { try { window.__rep && window.__rep.pause(o); } catch {} }, off);
      await page.waitForTimeout(settleMs);
      const r = await page.evaluate(auditLayout, { rootIsIframe, primaryLocale, primaryScriptRegex });
      for (const d of (r?.defects || [])) {
        const k = d.type + '|' + (d.text || '') + '|' + (d.detail || '').slice(0, 40);
        if (!merged[k]) merged[k] = { ...d, atMs: off };
      }
    } catch { /* skip a bad frame */ }
  }
  const order = { high: 0, med: 1, low: 2 };
  return Object.values(merged).sort((a, b) => (order[a.sev] - order[b.sev]));
}

/** Stable signature for cross-session dedup + regression tracking. */
export function defectKey(d) {
  // text + type is stable across sessions/devices; detail varies (px), so exclude it
  return `${d.type}::${(d.text || d.region || '').toLowerCase()}`;
}
