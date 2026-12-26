/**
 * Pure formatting, Markdown/HTML sanitization, and duration helpers for the Ingest Workbench UI.
 */

export function interp(tpl, params) {
  let out = String(tpl || '');
  if (params && typeof params === 'object') {
    for (const [k, v] of Object.entries(params)) out = out.replaceAll('{' + k + '}', String(v ?? ''));
  }
  return out;
}

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function createFormatters({ t, activeLocale }) {
function fmtDurZh(sec) {
  const n = Math.max(1, Math.round(Number(sec) || 60));
  if (n < 60) return n + t('ui_24');
  if (n < 3600) return Math.round(n / 60) + t('ui_25');
  if (n < 86400) {
    const h = Math.floor(n / 3600);
    const m = Math.round((n % 3600) / 60);
    return m > 0 ? (h + t('ui_26') + m + t('ui_27')) : (h + t('ui_28'));
  }
  const d = Math.floor(n / 86400);
  const rh = Math.round((n % 86400) / 3600);
  return rh > 0 ? (d + t('ui_29') + rh + t('ui_28')) : (d + t('ui_30'));
}

function fmtDurationMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1000) return Math.round(n) + t('ui_31');
  if (n < 60000) return (n / 1000).toFixed(1) + t('ui_24');
  return (n / 60000).toFixed(1) + t('ui_25');
}

function fmtRelativeTime(iso) {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '—';
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 45) return t('ui_32');
  if (diffSec < 3600) return Math.floor(diffSec / 60) + t('ui_33');
  if (diffSec < 86400) return Math.floor(diffSec / 3600) + t('ui_34');
  if (diffSec < 86400 * 7) return Math.floor(diffSec / 86400) + t('ui_35');
  return new Date(ts).toLocaleDateString(activeLocale(), { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function fmtBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(2) + ' MB';
  return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

function statusNameZh(st) {
  return { all: t('ui_6'), enabled: t('ui_7'), paused: t('ui_8'), needs_auth: t('ui_36'), failing: t('ui_37') }[st] || st;
}

function deliveryLabelZh(s) {
  if (s.type === 'push' || s.delivery_mode === 'push') return t('ui_38');
  if (s.delivery_mode === 'stream') return t('ui_39');
  return t('ui_40');
}

function triggerLabelZh(kind) {
  return { cron: t('ui_41'), manual: t('ui_42'), stream: t('ui_43'), push: t('ui_44'), recovery: t('ui_45'), account_recovery: t('ui_46') }[kind] || t('ui_47');
}

  return {
    fmtDurZh,
    fmtDurationMs,
    fmtRelativeTime,
    fmtBytes,
    statusNameZh,
    deliveryLabelZh,
    triggerLabelZh,
  };
}

export function sanitizeRichBody(rawHtml) {
  if (!rawHtml) return '';
  return String(rawHtml).replace(new RegExp('<scr' + 'ipt\\b[\\s\\S]*?<\\/scr' + 'ipt>', 'gi'), '');
}

export function renderMarkdown(md) {
  if (!md) return '';
  const lines = String(md).replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let inCode = false, codeBuf = [], listTag = '', tblRows = [];
  const inline = (txt) => esc(txt)
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, src) =>
      (/^(https?:\/\/|\/files\/(?:apps|modules)\/ingest\/)/.test(src) ? '<img src="' + src + '" alt="' + alt + '" loading="lazy">' : alt))
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>');
  const flushList = () => { if (listTag) { out.push('</' + listTag + '>'); listTag = ''; } };
  const flushTable = () => {
    if (!tblRows.length) return;
    if (tblRows.length === 1) {
      out.push('<p>' + inline(tblRows[0].raw) + '</p>');
      tblRows = [];
      return;
    }
    const isSep = (cells) => cells.every((c) => /^:?-{2,}:?$/.test(c));
    const hasHeader = tblRows.length >= 2 && isSep(tblRows[1].cells);
    let h = '<table>';
    if (hasHeader) {
      h += '<thead><tr>' + tblRows[0].cells.map((c) => '<th>' + inline(c) + '</th>').join('') + '</tr></thead>';
    }
    const bodySlice = hasHeader ? tblRows.slice(2) : tblRows;
    if (bodySlice.length) {
      h += '<tbody>' + bodySlice.map((r) => '<tr>' + r.cells.map((c) => '<td>' + inline(c) + '</td>').join('') + '</tr>').join('') + '</tbody>';
    }
    h += '</table>';
    out.push(h);
    tblRows = [];
  };
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      flushList(); flushTable();
      if (!inCode) { inCode = true; codeBuf = []; }
      else { out.push('<pre><code>' + esc(codeBuf.join('\n')) + '</code></pre>'); inCode = false; }
      continue;
    }
    if (inCode) { codeBuf.push(line); continue; }
    if (/^\|.+\|$/.test(trimmed)) {
      flushList();
      const cells = trimmed.slice(1, -1).split('|').map((c) => c.trim());
      tblRows.push({ raw: trimmed, cells });
      continue;
    }
    flushTable();
    if (!trimmed) { flushList(); continue; }
    const h = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (h) { flushList(); const lvl = h[1].length; out.push('<h' + lvl + '>' + inline(h[2]) + '</h' + lvl + '>'); continue; }
    if (/^>\s?/.test(trimmed)) { flushList(); out.push('<blockquote>' + inline(trimmed.replace(/^>\s?/, '')) + '</blockquote>'); continue; }
    if (/^[-*+]\s+/.test(trimmed)) {
      if (listTag && listTag !== 'ul') flushList();
      if (!listTag) { out.push('<ul>'); listTag = 'ul'; }
      out.push('<li>' + inline(trimmed.replace(/^[-*+]\s+/, '')) + '</li>');
      continue;
    }
    if (/^\d+[.)]\s+/.test(trimmed)) {
      if (listTag && listTag !== 'ol') flushList();
      if (!listTag) { out.push('<ol>'); listTag = 'ol'; }
      out.push('<li>' + inline(trimmed.replace(/^\d+[.)]\s+/, '')) + '</li>');
      continue;
    }
    if (/^---+$/.test(trimmed)) { flushList(); out.push('<hr>'); continue; }
    flushList();
    out.push('<p>' + inline(trimmed) + '</p>');
  }
  flushList(); flushTable();
  if (inCode) out.push('<pre><code>' + esc(codeBuf.join('\n')) + '</code></pre>');
  return out.join('');
}

export function renderPlainParagraphs(txt) {
  const clean = String(txt || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return '';
  const paras = clean.split(/\n\s*\n+/).map((p) => p.trim()).filter(Boolean);
  return paras.map((p) => '<p>' + esc(p).replace(/\n/g, '<br/>') + '</p>').join('');
}

export function looksLikeMarkdown(txt) {
  return Boolean(txt && /(^#{1,4}\s|^[-*+]\s|^\d+[.)]\s|^>\s|\*\*[^*\n]+\*\*|```|^\|.+\|$)/m.test(txt));
}

export function formatFormattedBlock(bodyStr, format) {
  if (!bodyStr) return '';
  if (format === 'html') return sanitizeRichBody(bodyStr);
  if (format === 'markdown') return renderMarkdown(bodyStr);
  if (looksLikeMarkdown(bodyStr)) return renderMarkdown(bodyStr);
  return renderPlainParagraphs(bodyStr);
}

export function splitTextBlocks(raw) {
  const clean = String(raw || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  const lines = clean.split('\n');
  const blocks = [];
  let buf = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    if (!inFence && !line.trim()) {
      if (buf.length) { blocks.push(buf.join('\n').trim()); buf = []; }
      continue;
    }
    buf.push(line);
  }
  if (buf.length) blocks.push(buf.join('\n').trim());
  return blocks.filter(Boolean);
}

export function extractOriginalTextBlocks(it) {
  if (it.content_text && String(it.content_text).trim()) {
    return splitTextBlocks(it.content_text);
  }
  if (it.content_html) {
    const tmp = document.createElement('div');
    tmp.innerHTML = sanitizeRichBody(it.content_html);
    const els = Array.from(tmp.querySelectorAll('p, h1, h2, h3, h4, li, pre, blockquote'));
    if (els.length) return els.map((n) => (n.textContent || '').trim()).filter(Boolean);
    const txt = (tmp.textContent || '').trim();
    return txt ? [txt] : [];
  }
  return [];
}

export function splitSecondsToUnit(sec) {
  const n = Math.max(60, Math.round(Number(sec) || 3600));
  if (n % 86400 === 0) return { val: n / 86400, unit: 'day' };
  if (n % 3600 === 0) return { val: n / 3600, unit: 'hour' };
  return { val: Math.max(1, Math.round(n / 60)), unit: 'min' };
}

export function unitToSeconds(val, unit) {
  const n = Math.max(1, Number(val) || 1);
  if (unit === 'day') return Math.round(n * 86400);
  if (unit === 'hour') return Math.round(n * 3600);
  return Math.round(n * 60);
}

// Generic renderer for adapter-declared `settingsSchema` (zero hardcoded adapter parameter lists!)
/* ==================== UNIFIED DECLARATIVE SETTINGS ENGINE (INSTANT AUTO-SAVE) ==================== */
export function evalSettingConditions(cond, values) {
  if (!cond) return true;
  const list = Array.isArray(cond) ? cond : [cond];
  return list.every((c) => {
    if (!c || !c.field) return true;
    const cur = values[c.field];
    if ('equals' in c && c.equals !== undefined && cur !== c.equals && String(cur) !== String(c.equals)) return false;
    if ('notEquals' in c && c.notEquals !== undefined && (cur === c.notEquals || String(cur) === String(c.notEquals))) return false;
    if (Array.isArray(c.in) && !c.in.some((v) => v === cur || String(v) === String(cur))) return false;
    return true;
  });
}

export const DUR_MULT = { sec: 1, min: 60, hour: 3600, day: 86400 };

export function splitDurSec(sec, allowed) {
  const units = Array.isArray(allowed) && allowed.length ? allowed : ['min', 'hour', 'day'];
  const s = Math.max(1, Math.round(Number(sec) || 60));
  const ordered = ['day', 'hour', 'min', 'sec'].filter((u) => units.includes(u));
  for (const u of ordered) {
    if (s >= DUR_MULT[u] && s % DUR_MULT[u] === 0) return { val: s / DUR_MULT[u], unit: u };
  }
  for (const u of ordered) {
    if (s >= DUR_MULT[u]) return { val: Math.max(1, Math.round((s / DUR_MULT[u]) * 10) / 10), unit: u };
  }
  const fb = ordered[ordered.length - 1] || 'sec';
  return { val: Math.max(1, Math.round(s / DUR_MULT[fb])), unit: fb };
}

export function createSectionStatusHelper(statusEl) {
  let timer = null;
  return (text, tone, autoFade) => {
    if (!statusEl) return;
    if (timer) { clearTimeout(timer); timer = null; }
    statusEl.textContent = text || '';
    statusEl.className = 'set-sec-status ' + (tone || 'muted');
    if (autoFade) {
      timer = setTimeout(() => {
        statusEl.textContent = '';
        statusEl.className = 'set-sec-status';
      }, 1700);
    }
  };
}
