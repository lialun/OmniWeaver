/**
 * Item card HTML builders for the Ingest Workbench feed.
 */
import {
  esc,
  interp,
  sanitizeRichBody,
  renderMarkdown,
  renderPlainParagraphs,
  looksLikeMarkdown,
  formatFormattedBlock,
  splitTextBlocks,
  extractOriginalTextBlocks,
} from './formatters.js';

export function createCardRenderer(deps) {
  const {
    t,
    loc,
    activeLocale,
    fmtRelativeTime,
    expandedItemIds,
    expandedCalloutIds,
    expandedBadgeIds,
    itemViewModes,
    cardActRegistry,
    drawerActRegistry,
    nextActId,
  } = deps;

function buildNativeBodyHtml(it, hasVideoMedia) {
  const view = (it.extra_json && it.extra_json.view && typeof it.extra_json.view === 'object') ? it.extra_json.view : {};
  const sections = Array.isArray(view.sections) && view.sections.length ? view.sections : null;
  if (sections) {
    return {
      isSections: true,
      html: sections.map((sec) => {
        const inner = formatFormattedBlock(sec.body, sec.format || 'text');
        return '<details class="view-section" ' + (sec.defaultOpen ? 'open' : '') + '><summary>' + esc(sec.title) + '</summary><div class="reader-body">' + inner + '</div></details>';
      }).join(''),
    };
  }
  let rawRich = it.content_html ? sanitizeRichBody(it.content_html) : '';
  if (hasVideoMedia && rawRich) rawRich = rawRich.replace(/<video\b[^>]*>[\s\S]*?<\/video>/gi, '').trim();
  if (rawRich) return { isSections: false, html: rawRich };
  if (it.content_text) {
    return {
      isSections: false,
      html: looksLikeMarkdown(it.content_text) ? renderMarkdown(it.content_text) : renderPlainParagraphs(it.content_text),
    };
  }
  return { isSections: false, html: '' };
}

function buildBilingualBodyHtml(tf, it) {
  const trBlocks = splitTextBlocks(tf.body || '');
  const origBlocks = extractOriginalTextBlocks(it);
  const trFormat = tf.format || 'markdown';
  const minLen = Math.min(trBlocks.length, origBlocks.length);
  const maxLen = Math.max(trBlocks.length, origBlocks.length);
  const countsAlign = minLen >= 1 && (maxLen - minLen <= Math.max(1, Math.floor(minLen * 0.35)));

  if (countsAlign) {
    const rows = [];
    for (let i = 0; i < maxLen; i++) {
      const trPart = trBlocks[i] ? formatFormattedBlock(trBlocks[i], trFormat) : '';
      const origPart = origBlocks[i] ? renderPlainParagraphs(origBlocks[i]) : '';
      rows.push(
        '<div class="bi-pair-row">' +
          '<div class="bi-pair-tr reader-body" style="margin:0;padding:0;border:0;">' + trPart + '</div>' +
          '<div class="bi-pair-orig reader-body" style="margin:0;padding:0;border:0;">' + origPart + '</div>' +
        '</div>',
      );
    }
    return '<div class="bi-pair-grid">' + rows.join('') + '</div>';
  }

  const nativeFull = buildNativeBodyHtml(it, false).html || renderPlainParagraphs(it.content_text || '');
  if (!nativeFull) return formatFormattedBlock(tf.body || '', trFormat);
  return '<div class="bi-doc-columns">' +
    '<div class="bi-doc-col"><div style="font-size:11.5px;font-weight:650;color:var(--accent);margin-bottom:6px;">' + esc(loc(tf.shortLabel, t('read_tf_fallback'))) + '</div><div class="reader-body" style="margin:0;padding:0;border:0;">' + formatFormattedBlock(tf.body || '', trFormat) + '</div></div>' +
    '<div class="bi-doc-col"><div style="font-size:11.5px;font-weight:650;color:var(--muted);margin-bottom:6px;">' + esc(t('read_orig_full')) + '</div><div class="reader-body" style="margin:0;padding:0;border:0;">' + nativeFull + '</div></div>' +
  '</div>';
}

function getEffectiveItemMode(it) {
  const transforms = (it.ext && Array.isArray(it.ext.transforms)) ? it.ext.transforms : [];
  if (!transforms.length) return { mode: 'orig', activeTf: null, isBi: false, transforms };
  const saved = itemViewModes[it.item_id];
  if (saved === 'orig') return { mode: 'orig', activeTf: null, isBi: false, transforms };
  if (saved && saved.startsWith('bi:')) {
    const tfId = saved.slice(3);
    const tf = transforms.find((x) => x.id === tfId) || transforms[0];
    return { mode: 'bi:' + tf.id, activeTf: tf, isBi: true, transforms };
  }
  if (saved) {
    const tf = transforms.find((x) => x.id === saved);
    if (tf) return { mode: tf.id, activeTf: tf, isBi: false, transforms };
  }
  const def = transforms.find((x) => x.defaultActive !== false) || transforms[0];
  return { mode: def ? def.id : 'orig', activeTf: def || null, isBi: false, transforms };
}

function collectItemBadges(it, activeTf) {
  const view = (it.extra_json && it.extra_json.view && typeof it.extra_json.view === 'object') ? it.extra_json.view : {};
  const atts = Array.isArray(it.attachments_json) ? it.attachments_json : [];
  const list = [];
  const seen = new Set();
  const push = (labelRaw, tone, tooltipRaw) => {
    const lbl = loc(labelRaw).trim();
    if (!lbl) return;
    const key = lbl.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    list.push({ label: lbl, tone: tone || 'neutral', tooltip: loc(tooltipRaw) });
  };
  if (it.enrich_status === 'listed') push(t('enrich_badge_listed'), 'accent', '');
  else if (it.enrich_status === 'failed') push(t('enrich_badge_failed') + ' ×' + Number(it.enrich_attempts || 1), 'danger', it.enrich_error || '');
  if (activeTf && activeTf.sourceBadge) push(activeTf.sourceBadge, 'accent', '');
  if (activeTf && activeTf.noticeBadge) push(activeTf.noticeBadge, 'warn', '');
  const extBadges = (it.ext && Array.isArray(it.ext.badges)) ? it.ext.badges : [];
  extBadges.forEach((b) => push(b.label, b.tone || 'neutral', b.tooltip || ''));
  if (Array.isArray(view.tags)) view.tags.forEach((tg) => push(tg, 'neutral', ''));
  if (atts.length > 0) push(t('ui_146').replace(/<[^>]+>/g, '').trim() + ' ' + atts.length, 'neutral', '');
  return list;
}

function collectItemCallouts(it, activeTf, isBi) {
  const out = [];
  const extCallouts = (it.ext && Array.isArray(it.ext.callouts)) ? it.ext.callouts : [];
  for (const c of extCallouts) {
    const bullets = Array.isArray(c.bullets) ? c.bullets.map((x) => String(x || '').trim()).filter(Boolean) : [];
    const bodyText = typeof c.body === 'string' ? c.body.trim() : '';
    if (!bodyText && !bullets.length) continue;
    out.push({
      badge: loc(c.badge, ''),
      tone: c.tone || 'ai',
      body: bodyText,
      biOrig: '',
      bullets,
    });
  }

  const rawNative = (activeTf && activeTf.summary !== undefined) ? activeTf.summary : (it.raw_summary || null);
  if (typeof rawNative === 'string' && rawNative.trim()) {
    const cleanRaw = rawNative.trim();
    const dupWithExt = out.some((x) => x.body === cleanRaw);
    if (!dupWithExt) {
      const biOrig = (isBi && it.raw_summary && activeTf && activeTf.summary && it.raw_summary !== activeTf.summary)
        ? it.raw_summary
        : '';
      out.push({
        badge: t('read_badge_summary'),
        tone: 'default',
        body: cleanRaw,
        biOrig,
        bullets: [],
      });
    }
  }
  return out;
}

function buildMediaHtml(it) {
  const view = (it.extra_json && it.extra_json.view && typeof it.extra_json.view === 'object') ? it.extra_json.view : {};
  const atts = Array.isArray(it.attachments_json) ? it.attachments_json : [];
  const mediaList = Array.isArray(view.media) && view.media.length
    ? view.media
    : atts.filter((a) => String(a.contentType || '').startsWith('video/') && a.url).map((a) => ({ type: 'video', url: a.url }));
  const hasVideoMedia = mediaList.some((m) => m.type === 'video');
  if (!mediaList.length) return { html: '', hasVideoMedia: false };
  const imgs = mediaList.filter((m) => m.type === 'image');
  const others = mediaList.filter((m) => m.type !== 'image');
  let h = others.map((m) => {
    const src = esc(m.url || '');
    if (!src) return '';
    if (m.type === 'video') return '<video controls preload="metadata" src="' + src + '"></video>';
    if (m.type === 'audio') return '<audio controls preload="metadata" src="' + src + '"></audio>';
    return '';
  }).join('');
  if (imgs.length > 1) h += '<div class="media-gallery">' + imgs.map((m) => '<img src="' + esc(m.url || '') + '" alt="' + esc(m.caption || '') + '" loading="lazy">').join('') + '</div>';
  else if (imgs.length === 1) h += '<img src="' + esc(imgs[0].url || '') + '" alt="' + esc(imgs[0].caption || '') + '" loading="lazy">';
  return { html: h, hasVideoMedia };
}

function buildTransformSegHtml(itemId, modeState) {
  const { mode, transforms } = modeState;
  if (!transforms.length) return '';
  const btns = [];
  for (const tf of transforms) {
    const lbl = loc(tf.shortLabel, t('read_tf_fallback'));
    btns.push('<button type="button" data-tf-mode="' + esc(tf.id) + '" class="' + (mode === tf.id ? 'active' : '') + '">' + esc(lbl) + '</button>');
    if (tf.bilingual) {
      const biKey = 'bi:' + tf.id;
      btns.push('<button type="button" data-tf-mode="' + esc(biKey) + '" class="' + (mode === biKey ? 'active' : '') + '">' + esc(t('read_bi_mode')) + '</button>');
    }
  }
  btns.push('<button type="button" data-tf-mode="orig" class="' + (mode === 'orig' ? 'active' : '') + '">' + esc(t('read_orig_mode')) + '</button>');
  return '<div class="lang-seg" data-lang-item="' + esc(itemId) + '">' + btns.join('') + '</div>';
}

function buildDrawersHtml(it) {
  const drawers = (it.ext && Array.isArray(it.ext.drawers)) ? it.ext.drawers : [];
  if (!drawers.length) return '';
  const localBoost = 1 + (Array.isArray(it._localSiblings) ? it._localSiblings.length : 0);
  return drawers.map((dr) => {
    if (!dr || !dr.detailAction || !dr.detailAction.action) return '';
    const effCount = Math.max(Number(dr.count || 0), dr.count !== undefined ? localBoost : 0);
    const minCount = Number(dr.minCount || 1);
    if (dr.count !== undefined && effCount < minCount) return '';
    const rawTpl = dr.labelTemplate ? loc(dr.labelTemplate) : loc(dr.label, t('ui_139'));
    const labelText = interp(rawTpl, { count: effCount, subCount: Number(dr.subCount || 1) });
    const dKey = 'dr_' + (nextActId());
    drawerActRegistry.set(dKey, { detailAction: dr.detailAction, labelText });
    return '<div class="cluster-bar">' +
      '<button type="button" class="cluster-btn" data-dr-key="' + dKey + '">' + esc(labelText) + ' <span data-dr-arrow>' + esc(t('read_drawer_expand')) + '</span></button>' +
      '<div class="cluster-drawer"></div>' +
    '</div>';
  }).join('');
}

function buildItemActionsHtml(it, s) {
  const view = (it.extra_json && it.extra_json.view && typeof it.extra_json.view === 'object') ? it.extra_json.view : {};
  const extActs = (it.ext && Array.isArray(it.ext.actions)) ? it.ext.actions : [];
  const allActs = [];

  if (s.supportsEnrich) {
    const needsNow = it.enrich_status && it.enrich_status !== 'ready';
    allActs.push({
      id: '__enrich__',
      label: needsNow ? t('enrich_btn_now') : t('enrich_btn_retry'),
      pendingLabel: t('ui_58'),
      primary: Boolean(needsNow),
      tone: needsNow ? 'primary' : 'default',
      action: 'ingest.enrich_item',
      input: { itemId: it.item_id, force: true },
      reload: 'item',
    });
  }
  for (const act of extActs) {
    if (!act || (!act.action && !act.modal && !act.navigate)) continue;
    allActs.push(act);
  }

  let primaryAct = null;
  const overflowActs = [];
  for (const a of allActs) {
    if (!primaryAct && a.primary) primaryAct = a;
    else overflowActs.push(a);
  }

  const regBtn = (act, asMenuItem) => {
    const aKey = 'ia_' + (nextActId());
    cardActRegistry.set(aKey, { itemId: it.item_id, spec: act });
    const lbl = loc(act.label, t('ui_48'));
    if (asMenuItem) {
      return '<button type="button" data-item-act="' + aKey + '">' + esc(lbl) + '</button>';
    }
    const toneCls = act.tone === 'primary' ? ' btn-primary' : (act.tone === 'warn' ? ' btn-warn' : (act.tone === 'danger' ? ' btn-danger' : ''));
    return '<button type="button" class="btn btn-sm' + toneCls + '" data-item-act="' + aKey + '">' + esc(lbl) + '</button>';
  };

  let html = '';
  if (primaryAct) html += regBtn(primaryAct, false);
  if (overflowActs.length === 1 && !primaryAct) {
    html += regBtn(overflowActs[0], false);
  } else if (overflowActs.length > 0) {
    html += '<details class="card-more-menu"><summary title="' + esc(t('read_more_actions')) + '">⋯</summary>' +
      '<div class="card-more-pop">' + overflowActs.map((a) => regBtn(a, true)).join('') + '</div></details>';
  }

  if (view.detailView && view.detailView.adapterId) {
    html += '<button type="button" class="btn btn-sm btn-detail" data-item-id="' + esc(it.item_id) + '" data-mod="' + esc(view.detailView.adapterId) + '" data-title="' + esc(view.detailView.title || it.title || t('ui_18')) + '">⤢ ' + esc(view.detailView.title || t('ui_139')) + '</button>';
  }
  if (it.url) {
    html += '<a class="btn-orig-link" href="' + esc(it.url) + '" target="_blank" rel="noopener noreferrer">' + esc(t('read_orig_btn')) + '</a>';
  }
  return html;
}

function buildDocCardHtml(it, s) {
  const dt = new Date(it.published_at || it.first_seen_at);
  const exactTime = isNaN(dt.getTime()) ? '' : dt.toLocaleString(activeLocale());
  const relTime = isNaN(dt.getTime()) ? '' : fmtRelativeTime(dt.toISOString());
  const view = (it.extra_json && it.extra_json.view && typeof it.extra_json.view === 'object') ? it.extra_json.view : {};

  const modeState = getEffectiveItemMode(it);
  const { activeTf, isBi } = modeState;
  const dispTitle = (activeTf && activeTf.title) ? activeTf.title : (it.title || it.external_id);
  const subOrigTitle = (isBi && it.title && activeTf && activeTf.title && it.title !== activeTf.title)
    ? t('ui_127') + esc(it.title) + '</div>'
    : '';

  const isExpanded = expandedItemIds.has(it.item_id);
  const badgesOpen = expandedBadgeIds.has(it.item_id);
  const allBadges = collectItemBadges(it, activeTf);
  const BADGE_BUDGET = 7;
  const visibleBadges = badgesOpen ? allBadges : allBadges.slice(0, BADGE_BUDGET);
  const hiddenBadges = badgesOpen ? [] : allBadges.slice(BADGE_BUDGET);
  const badgesHtml = visibleBadges.length
    ? '<div class="view-tags">' +
        visibleBadges.map((b) => '<span class="view-tag ' + esc(b.tone) + '"' + (b.tooltip ? ' title="' + esc(b.tooltip) + '"' : '') + '>' + esc(b.label) + '</span>').join('') +
        (hiddenBadges.length
          ? '<button type="button" class="view-tag more" data-toggle-badges="' + esc(it.item_id) + '" title="' + esc(hiddenBadges.map((x) => x.label).join(' · ')) + '">+' + hiddenBadges.length + '</button>'
          : (allBadges.length > BADGE_BUDGET
              ? '<button type="button" class="view-tag more" data-toggle-badges="' + esc(it.item_id) + '">' + esc(t('read_badges_collapse')) + '</button>'
              : '')) +
      '</div>'
    : '';

  const metricsHtml = Array.isArray(view.metrics) && view.metrics.length
    ? '<div class="metric-bar">' + view.metrics.map((m) => '<span class="metric-pill ' + esc(m.tone || '') + '"><span>' + esc(m.label) + '</span><b>' + esc(m.value) + '</b></span>').join('') + '</div>'
    : '';
  const replyHtml = view.reply && view.reply.text
    ? '<div class="view-reply">' + (view.reply.author ? '<strong>' + esc(view.reply.author) + ': </strong>' : '') + esc(view.reply.text) + '</div>'
    : '';
  const fieldsHtml = Array.isArray(view.fields) && view.fields.length
    ? '<div class="view-fields">' + view.fields.map((f) => '<div><span class="view-field-k">' + esc(f.label) + '</span>' +
        (f.url ? '<a class="view-field-v" href="' + esc(f.url) + '" target="_blank" rel="noopener">' + esc(f.value) + '</a>' : '<span class="view-field-v">' + esc(f.value) + '</span>') + '</div>').join('') + '</div>'
    : '';

  // In-place callouts: unfold automatically when prose is expanded or when user toggles callout insights
  const callouts = collectItemCallouts(it, activeTf, isBi);
  const insightsOpen = isExpanded || expandedCalloutIds.has(it.item_id);
  let calloutHtml = '';
  if (callouts.length > 0) {
    const renderOneCallout = (c, showBullets, toggleChip) => {
      const toneCls = c.tone === 'ai' ? ' is-ai' : (c.tone === 'positive' ? ' is-positive' : (c.tone === 'warn' ? ' is-warn' : ''));
      const bdgCls = c.tone === 'ai' ? ' is-ai' : '';
      const badgeHtml = c.badge ? '<span class="summary-badge' + bdgCls + '">' + esc(c.badge) + '</span>' : '';
      const bulletsHtml = (showBullets && c.bullets && c.bullets.length)
        ? '<ul class="doc-callout-bullets">' + c.bullets.map((b) => '<li>' + esc(b) + '</li>').join('') + '</ul>'
        : '';
      return '<div class="doc-summary doc-summary-box' + toneCls + '">' +
        badgeHtml +
        esc(c.body || (!showBullets && c.bullets ? (c.bullets[0] || '') : '')) +
        (toggleChip || '') +
        bulletsHtml +
        (c.biOrig ? '<div class="bilingual-orig">' + esc(c.biOrig) + '</div>' : '') +
      '</div>';
    };
    const top = callouts[0];
    const hasExtraPoints = (top.bullets && top.bullets.length > (top.body ? 0 : 1)) || callouts.length > 1;
    let toggleBtn = '';
    if (hasExtraPoints && !isExpanded) {
      const lbl = insightsOpen
        ? t('read_less_insights')
        : (top.bullets && top.bullets.length > 0
            ? t('read_more_points', { n: top.bullets.length })
            : t('read_more_insights', { n: callouts.length - 1 }));
      toggleBtn = '<button type="button" class="doc-callout-more" data-toggle-callouts="' + esc(it.item_id) + '">' + esc(lbl) + '</button>';
    }
    if (insightsOpen) {
      calloutHtml = callouts.map((c, idx) => renderOneCallout(c, true, idx === 0 ? toggleBtn : '')).join('');
    } else {
      calloutHtml = renderOneCallout(top, false, toggleBtn);
    }
  }

  const { html: mediaItemsHtml, hasVideoMedia } = buildMediaHtml(it);
  const nativeBody = buildNativeBodyHtml(it, hasVideoMedia);
  let proseHtml = '';
  let useClampContainer = !nativeBody.isSections;
  if (activeTf && activeTf.body) {
    proseHtml = isBi
      ? buildBilingualBodyHtml(activeTf, it)
      : formatFormattedBlock(activeTf.body, activeTf.format || 'markdown');
    useClampContainer = true;
  } else {
    proseHtml = nativeBody.html;
  }

  const defaultUnveilBtnHtml = isExpanded
    ? '<button type="button" class="btn btn-sm btn-primary" data-toggle-prose="' + esc(it.item_id) + '" style="border-radius:999px;">' + esc(t('read_collapse_inline')) + '</button>'
    : '<button type="button" class="btn btn-sm" data-toggle-prose="' + esc(it.item_id) + '"><span>' + esc(t('read_expand_inline')) + '</span><span data-est-min style="color:var(--muted);font-weight:400;"></span></button>';

  const proseSectionHtml = proseHtml
    ? (useClampContainer
        ? '<div class="doc-prose-section ' + (isExpanded ? 'is-expanded' : 'is-clamped') + '" data-prose-section="' + esc(it.item_id) + '">' +
            '<div class="doc-prose-wrap" data-prose-wrap="' + esc(it.item_id) + '">' +
              '<div class="doc-prose reader-body">' + proseHtml + '</div>' +
              '<div class="doc-fade"></div>' +
            '</div>' +
            '<div class="doc-unveil-bar" data-unveil-bar="' + esc(it.item_id) + '">' + defaultUnveilBtnHtml + '</div>' +
          '</div>'
        : proseHtml)
    : '';

  // On wide desktop (@container >= 860px), pair single-language prose with a sticky right AI Insight & Metadata rail!
  const asideBlocksHtml = calloutHtml + fieldsHtml;
  const useEditorialAside = Boolean(!isBi && proseSectionHtml && asideBlocksHtml);
  const innerReadingHtml = useEditorialAside
    ? '<div class="doc-editorial has-aside">' +
        '<div class="doc-editorial-main">' + proseSectionHtml + '</div>' +
        '<aside class="doc-editorial-aside">' + asideBlocksHtml + '</aside>' +
      '</div>'
    : '<div class="' + (!isBi ? 'doc-single-prose' : '') + '">' + asideBlocksHtml + proseSectionHtml + '</div>';

  const hasMediaSplit = Boolean(mediaItemsHtml && (proseSectionHtml || asideBlocksHtml));
  const bodyBlock = mediaItemsHtml
    ? '<div class="media-split ' + (hasMediaSplit ? 'has-split' : '') + '"><div class="media-pane">' + mediaItemsHtml + '</div><div class="content-pane">' + innerReadingHtml + '</div></div>'
    : innerReadingHtml;

  const segHtml = buildTransformSegHtml(it.item_id, modeState);
  const actButtonsHtml = buildItemActionsHtml(it, s);
  const enrichErrLine = it.enrich_status && it.enrich_status !== 'ready' && it.enrich_error
    ? '<div style="margin:4px 0 6px;font-size:12px;color:var(--danger);">' + esc(t('enrich_err_prefix')) + esc(it.enrich_error) + '</div>'
    : '';

  return '<article class="doc-card" data-item-card="' + esc(it.item_id) + '">' +
    '<div class="doc-head">' +
      '<div style="min-width:0;flex:1;">' +
        '<h3 class="doc-title" data-card-title="' + esc(it.item_id) + '">' + esc(dispTitle) + '</h3>' +
        subOrigTitle +
      '</div>' +
      '<div class="doc-head-tools">' + segHtml + actButtonsHtml + '</div>' +
    '</div>' +
    '<div class="doc-meta">' +
      (it.author ? '<span>' + esc(it.author) + '</span><span>·</span>' : '') +
      '<span title="' + esc(exactTime) + '">' + esc(relTime || exactTime) + '</span>' +
    '</div>' +
    enrichErrLine +
    badgesHtml + metricsHtml + replyHtml + bodyBlock + buildDrawersHtml(it) +
  '</article>';
}

  return {
    buildNativeBodyHtml,
    buildBilingualBodyHtml,
    getEffectiveItemMode,
    collectItemBadges,
    collectItemCallouts,
    buildMediaHtml,
    buildTransformSegHtml,
    buildDrawersHtml,
    buildItemActionsHtml,
    buildDocCardHtml,
  };
}
