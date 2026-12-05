// Content script for YouTube: looks up channels shown on the page in one batch,
// hides/marks the ones the community flagged as bots, and lets signed-in users report.
(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  const { t, detectLang } = globalThis.ByeBotI18n;

  const CARD_SELECTOR = [
    'ytd-rich-item-renderer',
    'ytd-video-renderer',
    'ytd-compact-video-renderer',
    'ytd-grid-video-renderer',
    'yt-lockup-view-model',
    'ytm-shorts-lockup-view-model',
    'ytm-shorts-lockup-view-model-v2',
    'ytd-reel-item-renderer',
    'ytm-rich-item-renderer',
    'ytm-video-with-context-renderer',
    'ytm-compact-video-renderer',
    'ytm-grid-video-renderer',
    'ytm-reel-item-renderer',
    'ytm-video-card-renderer',
  ].join(',');
  const THUMB_SELECTOR = [
    'yt-thumbnail-view-model',
    'ytd-thumbnail',
    'a#thumbnail',
    'ytm-thumbnail-cover',
    '.video-thumbnail-container-large',
    '.video-thumbnail-container-compact',
    'a.media-item-thumbnail-container',
  ].join(', ');
  // Icons are built with createElementNS: YouTube enforces Trusted Types, so DOMParser/innerHTML throw.
  const SVG_NS = 'http://www.w3.org/2000/svg';
  function svgIcon(name) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const add = (tag, attrs) => {
      const e = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
      svg.append(e);
    };
    const stroke = { fill: 'none', stroke: 'currentColor', 'stroke-width': '3', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
    if (name === 'human') {
      add('path', { d: 'M5 12.5l4.5 4.5L19 7.5', ...stroke });
    } else { // 'maybe' / report: exclamation mark
      add('path', { d: 'M12 7v6.5', ...stroke });
      add('circle', { cx: '12', cy: '17.2', r: '1.7', fill: 'currentColor' });
    }
    return svg;
  }
  const CHANNEL_LINK = 'a[href*="/@"], a[href*="/channel/UC"]';
  const VIDEO_LINK = 'a[href*="/watch?v="], a[href*="/shorts/"]';
  const CACHE_TTL = 5 * 60 * 1000;
  const REASONS = ['ai_video', 'ai_voice', 'ai_thumbnail', 'ai_script', 'ai_images', 'mass_produced', 'other'];

  /** channel id -> { label: 'bot'|'unknown', ts }  (flagged because of its share of AI videos) */
  const chCache = new Map();
  /** video id -> { label: 'bot'|'human'|'unknown', ts } */
  const vidCache = new Map();
  /** video id -> { verdict, reasons } | null  (the signed-in user's own vote) */
  const myVotes = new Map();
  /** video id -> { bot, human } vote counts (community tally) */
  const videoVotes = new Map();
  const pending = new Set();

  // Labels survive page loads, so badges can show instantly and then get revalidated.
  const CACHE_KEY = 'labelCache';
  const PERSIST_MAX_AGE = 24 * 60 * 60 * 1000;
  const PERSIST_MAX = 3000;
  let persistTimer = null;
  function persist() {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      const cut = Date.now() - PERSIST_MAX_AGE;
      const dump = (m) => Object.fromEntries(
        [...m].filter(([, e]) => e.ts > cut).slice(-PERSIST_MAX).map(([k, e]) => [k, [e.label, e.ts, e.stats]]),
      );
      if (!alive()) return shutdown();
      try {
        api.storage.local.set({ [CACHE_KEY]: { ch: dump(chCache), vid: dump(vidCache) } }).catch(() => {});
      } catch { shutdown(); }
    }, 1500);
  }
  const shownAnyway = new Set(); // video ids (or channel ids if no video id) the user revealed this session
  let mode = 'hide'; // regular videos: 'hide' | 'mark' | 'off'
  let shortsMode = 'skip'; // Shorts: 'skip' | 'mark' | 'off'
  let dontRecommend = true; // also trigger YouTube's "Don't recommend channel" when reporting
  let signedInCached = null;
  let suppressMenuInject = false;
  let scanTimer = null;
  let skipRetryTimer = null;
  let shortsWatchTimer = null;
  let lastHref = location.href;

  // Use YouTube's UI language, which is what the user is reading.
  const tr = (key, vars) => t(key, detectLang(document.documentElement.lang || navigator.language), vars);

  // When the extension is reloaded/updated, this content script is orphaned: every
  // chrome.* call throws "Extension context invalidated" (synchronously). Detect it and shut down quietly.
  let observer = null;
  let navHandler = null;
  const alive = () => {
    try { return !!api.runtime?.id; } catch { return false; }
  };
  function shutdown() {
    observer?.disconnect();
    if (navHandler) {
      document.removeEventListener('yt-navigate-finish', navHandler);
      document.removeEventListener('yt-page-data-updated', navHandler);
      window.removeEventListener('state-navigateend', navHandler);
      window.removeEventListener('popstate', navHandler);
    }
    document.removeEventListener('click', onMenuOpenClick, true);
    clearTimeout(scanTimer);
    clearTimeout(persistTimer);
    clearTimeout(skipRetryTimer);
    clearInterval(shortsWatchTimer);
    scanTimer = persistTimer = skipRetryTimer = shortsWatchTimer = null;
    document.querySelectorAll('[data-byebot-id]').forEach(clearCard);
    document.getElementById('byebot-bar')?.remove();
    document.getElementById('byebot-community')?.remove();
    document.getElementById('byebot-short')?.remove();
    document.getElementById('byebot-channel-banner')?.remove();
    document.body.classList.remove('byebot-automating-menu');
    closeDialog();
  }
  const isInvalidated = (e) => /Extension context invalidated/i.test(String(e?.message ?? e));
  window.addEventListener('unhandledrejection', (e) => {
    if (isInvalidated(e.reason)) { e.preventDefault(); shutdown(); }
  });
  window.addEventListener('error', (e) => {
    if (isInvalidated(e.error ?? e.message)) { e.preventDefault(); shutdown(); }
  });

  const send = (msg) => {
    if (!alive()) { shutdown(); return Promise.resolve({ error: 'extension_unavailable' }); }
    try {
      return Promise.resolve(api.runtime.sendMessage(msg)).catch((e) => {
        if (isInvalidated(e)) shutdown();
        return { error: 'extension_unavailable' };
      });
    } catch {
      shutdown();
      return Promise.resolve({ error: 'extension_unavailable' });
    }
  };

  function el(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function toast(msg) {
    document.getElementById('byebot-toast')?.remove();
    const e = el('div', '', msg);
    e.id = 'byebot-toast';
    document.body.append(e);
    setTimeout(() => e.remove(), 3500);
  }

  function idFromHref(href) {
    let path;
    try { path = new URL(href, location.origin).pathname; } catch { return null; }
    const parts = path.split('/').filter(Boolean);
    try {
      if (parts[0]?.startsWith('@')) return decodeURIComponent(parts[0]).toLowerCase();
    } catch { return null; }
    if (parts[0] === 'channel' && /^UC[\w-]{22}$/.test(parts[1] ?? '')) return parts[1];
    return null;
  }

  function videoFromHref(href) {
    let u;
    try { u = new URL(href, location.origin); } catch { return null; }
    const id = u.pathname === '/watch' ? u.searchParams.get('v') : u.pathname.startsWith('/shorts/') ? u.pathname.split('/')[2] : null;
    return id && /^[\w-]{11}$/.test(id) ? id : null;
  }

  const isMobileHost = () => location.hostname === 'm.youtube.com';

  function isElementHidden(el) {
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (cur.hasAttribute('hidden')) return true;
      const st = getComputedStyle(cur);
      if (st.display === 'none' || st.visibility === 'hidden') return true;
    }
    return false;
  }

  function isVisible(el) {
    if (!el || !el.isConnected || isElementHidden(el)) return false;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
    // Wrapper / custom elements (display: contents or inline) can report 0x0 even when visible children render.
    for (const child of el.querySelectorAll('button, a, yt-icon, svg, video, img, #player, #actions, #like-button, like-button-view-model, toggle-button-view-model, reel-action-bar-view-model, [role="button"]')) {
      if (isElementHidden(child)) continue;
      const cr = child.getBoundingClientRect();
      if (cr.width > 0 && cr.height > 0) return true;
    }
    return false;
  }

  function firstVisible(selectors, root = document) {
    for (const sel of selectors) {
      for (const node of root.querySelectorAll(sel)) {
        if (isVisible(node)) return node;
      }
    }
    return null;
  }

  /** Channel and video identified by a card (either may be missing). */
  function cardInfo(card) {
    let channelId = null;
    for (const a of card.querySelectorAll(CHANNEL_LINK)) {
      channelId = idFromHref(a.getAttribute('href'));
      if (channelId) break;
    }
    let videoId = null;
    let short = card.matches('ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2, ytd-reel-item-renderer, ytm-reel-item-renderer')
      || Boolean(card.querySelector('[data-style="SHORTS"]'));
    for (const a of card.querySelectorAll(VIDEO_LINK)) {
      videoId = videoFromHref(a.getAttribute('href'));
      if (videoId) { short = short || a.getAttribute('href').includes('/shorts/'); break; }
    }
    if (!channelId && videoId) channelId = channelPageId();
    return { channelId, videoId, short };
  }

  // ---- voting -----------------------------------------------------------
  const voteSeq = new Map(); // videoId -> monotonic counter to ignore stale API responses

  async function requireSignIn() {
    if (signedInCached === true) return true;
    const { signedIn } = await send({ type: 'getState' });
    signedInCached = Boolean(signedIn);
    if (signedInCached) return true;
    toast(tr('signInToReport'));
    await send({ type: 'openLogin' });
    return false;
  }

  function afterVoteChange(videoId, channelId, res) {
    vidCache.set(videoId, { label: res.label, ts: Date.now() });
    if (channelId) chCache.set(channelId, { label: res.channelLabel, ts: Date.now(), stats: res.channelStats ?? undefined });
    persist();
    if (res.votes) videoVotes.set(videoId, res.votes);
    if (myVotes.get(videoId)?.verdict === 'human') shownAnyway.add(videoId);
    else shownAnyway.delete(videoId);
    document.querySelectorAll('[data-byebot-id]').forEach(clearCard);
    scheduleScan(true);
    updateBar();
    updateCommunityBadge();
    refreshMenuItems();
  }

  function applyOptimisticVote(videoId, nextVote) {
    const prev = myVotes.get(videoId);
    myVotes.set(videoId, nextVote);
    if (nextVote?.verdict === 'human') shownAnyway.add(videoId);
    else shownAnyway.delete(videoId);
    const counts = { ...(videoVotes.get(videoId) ?? { bot: 0, human: 0 }) };
    if (prev?.verdict === 'bot') counts.bot = Math.max(0, counts.bot - 1);
    if (prev?.verdict === 'human') counts.human = Math.max(0, counts.human - 1);
    if (nextVote?.verdict === 'bot') counts.bot += 1;
    if (nextVote?.verdict === 'human') counts.human += 1;
    videoVotes.set(videoId, counts);
    updateBar();
    updateCommunityBadge();
    refreshMenuItems();
  }

  function rollbackVote(videoId, prevVote, prevCounts, prevShown) {
    if (prevVote === undefined) myVotes.delete(videoId);
    else myVotes.set(videoId, prevVote);
    if (prevCounts === undefined) videoVotes.delete(videoId);
    else videoVotes.set(videoId, prevCounts);
    if (prevShown) shownAnyway.add(videoId);
    else shownAnyway.delete(videoId);
    updateBar();
    updateCommunityBadge();
    refreshMenuItems();
  }

  function fail(res) {
    if (res?.error === 'not_signed_in') {
      signedInCached = false;
      toast(tr('signInToReport'));
      send({ type: 'openLogin' });
    } else {
      toast(tr(res?.error === 'rate_limited' ? 'rateLimited' : 'failed'));
    }
    return false;
  }

  async function submitVote(videoId, channelId, verdict, reasons = []) {
    const seq = (voteSeq.get(videoId) ?? 0) + 1;
    voteSeq.set(videoId, seq);
    const prevVote = myVotes.get(videoId);
    const prevCounts = videoVotes.get(videoId) ? { ...videoVotes.get(videoId) } : undefined;
    const prevShown = shownAnyway.has(videoId);

    applyOptimisticVote(videoId, { verdict, reasons });
    toast(tr('thanks'));

    const res = await send({ type: 'report', videoId, verdict, reasons });
    if (voteSeq.get(videoId) !== seq) return !res?.error;
    if (res?.error) {
      rollbackVote(videoId, prevVote, prevCounts, prevShown);
      return fail(res);
    }
    afterVoteChange(videoId, channelId, res);
    return true;
  }

  async function withdrawVote(videoId, channelId) {
    const seq = (voteSeq.get(videoId) ?? 0) + 1;
    voteSeq.set(videoId, seq);
    const prevVote = myVotes.get(videoId);
    const prevCounts = videoVotes.get(videoId) ? { ...videoVotes.get(videoId) } : undefined;
    const prevShown = shownAnyway.has(videoId);

    applyOptimisticVote(videoId, null);
    toast(tr('removed'));

    const res = await send({ type: 'withdraw', videoId });
    if (voteSeq.get(videoId) !== seq) return !res?.error;
    if (res?.error) {
      rollbackVote(videoId, prevVote, prevCounts, prevShown);
      return fail(res);
    }
    afterVoteChange(videoId, channelId, res);
    return true;
  }

  // ---- YouTube "Don't recommend channel" automation ---------------------
  const DONT_RECOMMEND_TEXTS = new Set([
    "don't recommend channel",
    "don't recommend this channel",
    'no recomendar canal',
    'no recomendar este canal',
    'no volver a recomendar este canal',
    'não recomendar o canal',
    'não recomendar este canal',
    'ne pas recommander la chaîne',
    'ne pas recommander cette chaîne',
    'इस चैनल की सलाह न दें',
    'यह चैनल सुझाया न जाए',
    'चैनल की अनुशंसा न करें',
  ]);
  const NOT_INTERESTED_TEXTS = new Set([
    'not interested',
    'no me interesa',
    'não tenho interesse',
    'pas intéressé',
    'pas intéresse',
    'इसमें कोई दिलचस्पी नहीं',
  ]);

  function findMenuBtn(root) {
    if (!root) return null;
    for (const b of root.querySelectorAll(MENU_BTN)) {
      if (b.closest(SHORTS_IGNORE_ANCESTORS)) continue;
      if (isVisible(b)) return b;
    }
    return null;
  }

  function resolveDontRecommendSource(source, channelId) {
    if (source?.menuBtn?.isConnected || source?.container?.isConnected) {
      const container = source.container?.isConnected ? source.container : null;
      const menuBtn = source.menuBtn?.isConnected ? source.menuBtn : findMenuBtn(container);
      if (menuBtn) return { container, menuBtn };
    }
    if (channelId) {
      for (const card of document.querySelectorAll(CARD_SELECTOR)) {
        if (cardInfo(card).channelId !== channelId) continue;
        const menuBtn = findMenuBtn(card);
        if (menuBtn) return { container: card, menuBtn };
      }
    }
    return null;
  }

  function findDontRecommendItem(dropdown) {
    const items = [...dropdown.querySelectorAll(MENU_ITEMS)];
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').replace(/\u2019/g, "'").trim().toLowerCase();
    const itemText = (item) => {
      const label = item.querySelector('yt-formatted-string, .yt-list-item-view-model__title, [role="text"], span');
      return norm(label?.textContent || item.textContent);
    };
    for (const item of items) {
      if (DONT_RECOMMEND_TEXTS.has(itemText(item))) return item;
    }
    // Language-agnostic fallback: YouTube's circle-with-diagonal-slash block icon
    for (const item of items) {
      if (NOT_INTERESTED_TEXTS.has(itemText(item))) continue;
      for (const p of item.querySelectorAll('svg path')) {
        const d = p.getAttribute('d') || '';
        if (
          /^M12 3c-4\.96/.test(d)
          || (/^M12 2[Cc]6\.48/.test(d) && !d.includes('H7v2h10'))
          || d.includes('4.96L7.04 6.32')
          || d.includes('10.88 10.88')
          || d.includes('11.28 11.28')
        ) {
          return item;
        }
      }
    }
    return null;
  }

  function openVisibleDropdown() {
    for (const dd of document.querySelectorAll(MENU_CONTAINERS)) {
      if (dd.hasAttribute('hidden') || dd.getAttribute('aria-hidden') === 'true') continue;
      const st = getComputedStyle(dd);
      if (st.display === 'none' || st.visibility === 'hidden') continue;
      const r = dd.getBoundingClientRect();
      if (r.width >= 50 && r.height >= 50) return dd;
    }
    return null;
  }

  async function dontRecommendChannel(source, guardShortId = null) {
    if (!source) return false;
    if (guardShortId && shortsPageId() !== guardShortId) return false;
    const container = source.container?.isConnected ? source.container : null;
    const wasHidden = container?.classList.contains('byebot-hidden');
    if (wasHidden) container.classList.remove('byebot-hidden');
    const menuBtn = source.menuBtn?.isConnected ? source.menuBtn : findMenuBtn(container);
    if (!menuBtn) {
      if (wasHidden && container?.isConnected) container.classList.add('byebot-hidden');
      return false;
    }

    suppressMenuInject = true;
    document.body.classList.add('byebot-automating-menu');
    let clicked = false;
    try {
      closeMenu();
      await new Promise((r) => setTimeout(r, 20));
      if (guardShortId && shortsPageId() !== guardShortId) return false;
      menuBtn.click();
      for (let i = 0; i < 15; i++) {
        await new Promise((r) => setTimeout(r, 40));
        const dd = openVisibleDropdown();
        if (!dd) continue;
        const target = findDontRecommendItem(dd);
        if (target) {
          const clickable = target.querySelector('button, a, tp-yt-paper-item') || target;
          clickable.click();
          clicked = true;
          break;
        }
        // If menu items already rendered and none matched, stop waiting early.
        if (dd.querySelector(MENU_ITEMS)) break;
      }
    } finally {
      for (let i = 0; i < 8 && openVisibleDropdown(); i++) {
        closeMenu();
        await new Promise((r) => setTimeout(r, 35));
      }
      await new Promise((r) => setTimeout(r, 60));
      document.body.classList.remove('byebot-automating-menu');
      suppressMenuInject = false;
      if (wasHidden && container?.isConnected) {
        container.classList.add('byebot-hidden');
        scheduleScan(true);
      }
    }
    return clicked;
  }

  // ---- report dialog (YouTube-style modal) ------------------------------
  function closeDialog() {
    document.getElementById('byebot-overlay')?.remove();
    document.removeEventListener('keydown', onDialogKey, true);
  }
  function onDialogKey(e) {
    if (e.key === 'Escape') { e.stopPropagation(); closeDialog(); }
  }

  function openReportDialog(videoId, channelId, selectedReasons, hasReport, source) {
    closeDialog();
    const selected = new Set(selectedReasons);
    const menuSource = !hasReport ? resolveDontRecommendSource(source, channelId) : null;

    const overlay = el('div');
    overlay.id = 'byebot-overlay';
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) closeDialog(); });
    // Keep YouTube's global hotkeys (space, k, f...) from firing while the dialog is open.
    overlay.addEventListener('keydown', (e) => e.stopPropagation());

    const dlg = el('div');
    dlg.id = 'byebot-dialog';
    dlg.setAttribute('role', 'dialog');
    dlg.setAttribute('aria-modal', 'true');

    const title = el('h2', '', tr('dialogTitle'));
    const sub = el('p', 'byebot-sub', tr('dialogSub'));
    const list = el('div', 'byebot-reasons');

    const submit = el('button', 'byebot-btn byebot-primary', hasReport ? tr('save') : tr('submit'));
    submit.disabled = selected.size === 0;

    for (const code of REASONS) {
      const row = el('label', 'byebot-reason');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = selected.has(code);
      box.onchange = () => {
        box.checked ? selected.add(code) : selected.delete(code);
        submit.disabled = selected.size === 0;
      };
      row.append(box, el('span', '', tr(code)));
      list.append(row);
    }

    let dontRecommendBox = null;
    if (menuSource) {
      const extraRow = el('label', 'byebot-reason byebot-extra');
      dontRecommendBox = document.createElement('input');
      dontRecommendBox.type = 'checkbox';
      dontRecommendBox.checked = dontRecommend;
      dontRecommendBox.onchange = () => {
        dontRecommend = dontRecommendBox.checked;
        if (alive()) api.storage.local.set({ dontRecommend }).catch(() => {});
      };
      extraRow.append(dontRecommendBox, el('span', '', tr('dontRecommendChannel')));
      list.append(extraRow);
    }

    const footer = el('div', 'byebot-footer');
    if (hasReport) {
      const remove = el('button', 'byebot-btn byebot-danger', tr('remove'));
      remove.onclick = () => {
        closeDialog();
        withdrawVote(videoId, channelId);
      };
      footer.append(remove);
    }
    footer.append(el('span', 'byebot-spacer'));
    const cancel = el('button', 'byebot-btn', tr('cancel'));
    cancel.onclick = closeDialog;
    submit.onclick = async () => {
      const reasons = [...selected];
      const shouldDontRecommend = Boolean(menuSource && dontRecommendBox?.checked);
      closeDialog();
      if (shouldDontRecommend) deferSkip = true;
      const votePromise = submitVote(videoId, channelId, 'bot', reasons);
      try {
        if (shouldDontRecommend) {
          await dontRecommendChannel(menuSource, source?.isShort ? videoId : null);
        }
      } finally {
        if (deferSkip) {
          deferSkip = false;
          scheduleScan(true);
        }
      }
      await votePromise;
    };
    footer.append(cancel, submit);

    dlg.append(title, sub, list, footer);
    overlay.append(dlg);
    document.body.append(overlay);
    document.addEventListener('keydown', onDialogKey, true);
    list.querySelector('input')?.focus();
  }

  // ---- card state -------------------------------------------------------
  function clearCard(card) {
    card.classList.remove('byebot-hidden');
    card.removeAttribute('data-byebot-label');
    removeBadge(card);
  }

  /** Shorts follow their own setting: skip -> hide the card, mark -> badge only, off -> nothing. */
  const effMode = (info) => (info.short ? { skip: 'hide', mark: 'mark', off: 'off' }[shortsMode] ?? 'hide' : mode);

  // ---- badge ------------------------------------------------------------
  /** 'human' = judged human, 'bot' = judged AI, 'maybe' = channel flagged but this video not judged yet. */
  function badgeState({ channelId, channelIds, videoId }) {
    const v = videoId ? vidCache.get(videoId)?.label : undefined;
    if (v === 'human') return 'human';
    if (v === 'bot') return 'bot';
    const ids = channelIds?.length ? channelIds : (channelId ? [channelId] : []);
    return ids.some((id) => chCache.get(id)?.label === 'bot') ? 'maybe' : null;
  }

  function removeBadge(card) {
    card._byebotBadge?.remove();
    card._byebotBadge = null;
    card._byebotBadgeHost?.classList.remove('byebot-badge-host');
    card._byebotBadgeHost = null;
  }

  function setBadge(card, info) {
    const state = effMode(info) === 'off' ? null : badgeState(info);
    if (!state) return removeBadge(card);
    if (card._byebotBadge?.dataset.state === state && card._byebotBadge.isConnected) return;
    removeBadge(card);
    const host = card.querySelector(THUMB_SELECTOR) ?? card.querySelector('img')?.parentElement;
    if (!host) return;
    const badge = el('span', `byebot-badge byebot-badge-${state}`);
    badge.dataset.state = state;
    if (state === 'bot') {
      badge.textContent = 'IA'; // literal text, same in every language
    } else {
      badge.append(svgIcon(state));
    }
    const isTeamBan = state === 'maybe' && info.channelId && chCache.get(info.channelId)?.stats?.manual;
    badge.title = tr(state === 'human' ? 'badgeHuman' : state === 'bot' ? 'badgeBot' : isTeamBan ? 'badgeMaybeTeam' : 'badgeMaybe');
    host.classList.add('byebot-badge-host');
    host.append(badge);
    card._byebotBadge = badge;
    card._byebotBadgeHost = host;
  }

  /** Hidden when its video is judged AI, or its channel is flagged and the video isn't judged human. */
  function isFlagged({ channelId, channelIds, videoId }) {
    const v = videoId ? vidCache.get(videoId)?.label : undefined;
    if (v === 'bot') return true;
    if (v === 'human') return false;
    const ids = channelIds?.length ? channelIds : (channelId ? [channelId] : []);
    return ids.some((id) => chCache.get(id)?.label === 'bot');
  }

  function applyCard(card, info) {
    applyHide(card, info);
    setBadge(card, info);
  }

  function applyHide(card, info) {
    const { channelId, videoId } = info;
    const eff = effMode(info);
    const reveal = videoId ?? channelId;
    const flagged = eff !== 'off' && isFlagged(info) && !shownAnyway.has(reveal);
    if (!flagged) {
      if (card.dataset.byebotLabel) clearCard(card);
      return;
    }
    if (card.dataset.byebotLabel === eff) return; // already applied
    clearCard(card);
    card.dataset.byebotLabel = eff;
    if (eff === 'mark') return; // "mark only": the badge is the marker
    card.classList.add('byebot-hidden');
  }

  // ---- scanning ---------------------------------------------------------
  function scan() {
    if (!alive()) return shutdown();
    const wantCh = new Set();
    const wantVid = new Set();
    const fresh = (e) => e && Date.now() - e.ts < CACHE_TTL;
    for (const card of document.querySelectorAll(CARD_SELECTOR)) {
      if (card.parentElement?.closest('[data-byebot-id]')) continue; // nested lockup
      const info = cardInfo(card);
      if (!info.channelId && !info.videoId) continue;
      const key = `${info.channelId ?? ''}|${info.videoId ?? ''}`;
      if (card.dataset.byebotId !== key) { // new card or YouTube recycled the element
        clearCard(card);
        card.dataset.byebotId = key;
      }
      if (info.channelId && !fresh(chCache.get(info.channelId)) && !pending.has('c:' + info.channelId)) wantCh.add(info.channelId);
      if (info.videoId && !fresh(vidCache.get(info.videoId)) && !pending.has('v:' + info.videoId)) wantVid.add(info.videoId);
      applyCard(card, info);
    }
    const shortId = shortsPageId();
    trackShortChange(shortId);
    syncShortsWatcher(Boolean(shortId));
    if (shortId) {
      const reel = activeReel();
      const scList = reelChannels(reel, shortId);
      if (!fresh(vidCache.get(shortId)) && !pending.has('v:' + shortId)) wantVid.add(shortId);
      for (const sc of scList) {
        if (!fresh(chCache.get(sc)) && !pending.has('c:' + sc)) wantCh.add(sc);
      }
      if (!scList.length) resolveShortChannel(shortId);
    }
    const pageCh = channelPageId();
    const pageEntry = pageCh && chCache.get(pageCh);
    if (pageCh && (!pageEntry || Date.now() - pageEntry.ts > 15_000) && !pending.has('c:' + pageCh)) wantCh.add(pageCh);
    const ids = [...wantCh];
    const videos = [...wantVid];
    if ((mode !== 'off' || shortsMode !== 'off') && (ids.length || videos.length)) {
      ids.forEach((i) => pending.add('c:' + i));
      videos.forEach((i) => pending.add('v:' + i));
      send({ type: 'lookup', ids, videos }).then((res) => {
        ids.forEach((i) => pending.delete('c:' + i));
        videos.forEach((i) => pending.delete('v:' + i));
        if (!res?.labels) return;
        const ts = Date.now();
        for (const i of ids) chCache.set(i, { label: res.labels[i] ?? 'unknown', ts, stats: res.stats?.[i] });
        for (const i of videos) vidCache.set(i, { label: res.videos?.[i] ?? 'unknown', ts });
        persist();
        scheduleScan(true);
      });
    }
    if (shortId) renderShortsUi();
    else renderReportBar();
    renderChannelBanner();
    injectMenuItems();
  }

  // Throttle (not debounce): YouTube mutates the DOM constantly while loading,
  // and a debounce would postpone scanning until it calms down.
  function scheduleScan(immediate) {
    if (immediate) {
      clearTimeout(scanTimer);
      scanTimer = null;
      scan();
      return;
    }
    if (scanTimer) return;
    scanTimer = setTimeout(() => { scanTimer = null; scan(); }, 120);
  }

  // ---- banner on channel pages ------------------------------------------
  /** Channel id when the current page is a channel page (/@handle, /channel/UC...). */
  function channelPageId() {
    return /^\/(@[^/]+|channel\/UC[\w-]{22})(\/|$)/.test(location.pathname) ? idFromHref(location.pathname) : null;
  }

  // Match the width/position of the channel's own banner image so we never overflow the page.
  // Ordered by preference. (A comma-joined querySelector would return the first match in
  // document order, which can be a full-width ancestor like #page-header-banner.)
  const CHANNEL_BANNER_REFS = ['yt-page-header-renderer', 'yt-image-banner-view-model', 'ytd-c4-tabbed-header-renderer #banner', 'ytm-c4-tabbed-header-renderer', 'ytm-channel-header-renderer'];
  const CHANNEL_ANCHOR_SELECTORS = ['yt-page-header-renderer', 'ytd-c4-tabbed-header-renderer', '#page-header', '#channel-header', 'ytm-c4-tabbed-header-renderer', 'ytm-channel-header-renderer'];
  function findVisibleChannelEl(selectors) {
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (el.closest('[hidden]')) continue;
        const r = el.getBoundingClientRect();
        if (r.width >= 120) return el;
      }
    }
    return null;
  }

  function alignChannelBanner(banner) {
    banner.style.width = '';
    banner.style.marginLeft = '';
    banner.style.marginRight = '';
    const ref = findVisibleChannelEl(CHANNEL_BANNER_REFS)?.getBoundingClientRect() ?? null;
    if (!ref) return; // fall back to the CSS default
    banner.style.width = `${Math.min(ref.width, document.documentElement.clientWidth)}px`;
    banner.style.marginLeft = '0px';
    banner.style.marginRight = '0px';
    const own = banner.getBoundingClientRect();
    banner.style.marginLeft = `${Math.max(0, ref.left - own.left)}px`;
  }
  window.addEventListener('resize', () => {
    const b = document.getElementById('byebot-channel-banner');
    if (b) alignChannelBanner(b);
  });

  function renderChannelBanner() {
    const old = document.getElementById('byebot-channel-banner');
    const id = channelPageId();
    const entry = id && chCache.get(id);
    if (!id || mode === 'off' || entry?.label !== 'bot') return old?.remove();

    const stats = entry.stats;
    const total = stats ? stats.bot + stats.human : 0;
    const isTeamBan = Boolean(stats?.manual);
    const sig = `${id}|${isTeamBan ? 1 : 0}|${stats?.bot}|${stats?.human}|${document.documentElement.lang}`;
    const anchor = findVisibleChannelEl(CHANNEL_ANCHOR_SELECTORS);
    if (!anchor) return old?.remove();
    if (old?.isConnected && old.dataset.sig === sig && old.previousElementSibling === anchor) {
      alignChannelBanner(old);
      return;
    }
    old?.remove();

    const banner = el('div');
    banner.id = 'byebot-channel-banner';
    banner.dataset.sig = sig;
    banner.setAttribute('role', 'status');
    const icon = el('span', 'byebot-badge-bot byebot-banner-icon', 'IA');
    const text = el('div', 'byebot-banner-text');
    text.append(el('strong', '', tr(isTeamBan ? 'channelBannerTeam' : 'channelBanner')));
    if (total > 0) {
      const pct = Math.round((stats.bot / total) * 100);
      text.append(el('span', '', tr('channelBannerStats', { pct, bot: stats.bot, total })));
    }
    banner.append(icon, text);
    anchor.after(banner);
    alignChannelBanner(banner);
  }

  // ---- report bar on /watch, next to the Subscribe button ---------------
  function updateBar() {
    updateShortButtons();
    const bar = document.getElementById('byebot-bar');
    if (!bar) return;
    const vote = myVotes.get(bar.dataset.video);
    const reportBtn = bar.querySelector('.byebot-report');
    const humanBtn = bar.querySelector('.byebot-safe');
    const reported = vote?.verdict === 'bot';
    const human = vote?.verdict === 'human';
    reportBtn.textContent = reported ? `✓ ${tr('reported')}` : tr('report');
    reportBtn.title = reported ? tr('editHint') : tr('reportHint');
    reportBtn.classList.toggle('byebot-selected', reported);
    humanBtn.textContent = human ? `✓ ${tr('human')}` : tr('human');
    humanBtn.title = human ? tr('undoHint') : tr('humanHint');
    humanBtn.classList.toggle('byebot-selected', human);
  }

  function watchContext() {
    const desktopOwner = firstVisible(['ytd-watch-metadata #owner', '#owner']);
    if (desktopOwner) {
      let link = null;
      for (const sel of ['ytd-channel-name a[href*="/@"], ytd-channel-name a[href*="/channel/UC"]', 'a[href*="/@"], a[href*="/channel/UC"]']) {
        link = desktopOwner.querySelector(sel);
        if (link) break;
      }
      const sub = firstVisible(['#subscribe-button', 'yt-subscribe-button-view-model'], desktopOwner)
        ?? firstVisible(['ytd-watch-metadata #subscribe-button']);
      const anchor = sub && (desktopOwner.contains(sub) || isVisible(sub)) ? sub : null;
      return {
        owner: desktopOwner,
        channelId: link ? idFromHref(link.getAttribute('href')) : null,
        sub,
        anchor,
        communityAnchor: firstVisible(['ytd-watch-metadata #top-row']) ?? desktopOwner,
        mobile: false,
      };
    }
    const mobileMeta = firstVisible(['ytm-slim-video-metadata-section-renderer', 'ytm-slim-owner-renderer']);
    if (mobileMeta) {
      let link = null;
      for (const sel of ['a.slim-video-owner-icon', 'a[href*="/@"], a[href*="/channel/UC"]']) {
        link = mobileMeta.querySelector(sel);
        if (link) break;
      }
      const actionBar = firstVisible(['ytm-slim-video-action-bar-renderer'], mobileMeta)
        ?? mobileMeta.querySelector('ytm-slim-video-action-bar-renderer');
      const actionsRow = firstVisible(['.slim-video-action-bar-actions'], mobileMeta)
        ?? mobileMeta.querySelector('.slim-video-action-bar-actions');
      const mobileSub = firstVisible(['.slim-subscribe-button', 'ytm-subscribe-button-renderer'], actionsRow ?? mobileMeta);
      const firstRowChild = actionsRow?.firstElementChild && isVisible(actionsRow.firstElementChild) ? actionsRow.firstElementChild : null;
      return {
        owner: actionsRow ?? mobileMeta,
        channelId: link ? idFromHref(link.getAttribute('href')) : null,
        sub: mobileSub ?? null,
        anchor: mobileSub ?? firstRowChild ?? null,
        communityAnchor: actionBar ?? mobileMeta,
        mobile: true,
      };
    }
    return null;
  }

  /** "X% of the community says it's human / AI", from the public vote tally. */
  // Own line under the channel row, so it never squeezes YouTube's like/share buttons.
  function communityRow(create) {
    let row = document.getElementById('byebot-community');
    if (!row && create) {
      const ctx = watchContext();
      const anchor = ctx?.communityAnchor;
      if (!anchor) return null;
      row = el('div', ctx?.mobile ? 'byebot-mobile-community' : '');
      row.id = 'byebot-community';
      anchor.after(row);
    }
    return row;
  }

  function updateCommunityBadge() {
    if (document.getElementById('byebot-short')) return updateShortButtons();
    const bar = document.getElementById('byebot-bar');
    if (!bar) return communityRow(false)?.remove();
    const votes = videoVotes.get(bar.dataset.video);
    const total = votes ? votes.bot + votes.human : 0;
    if (!votes || total === 0 || votes.bot === votes.human) return communityRow(false)?.remove(); // no votes or a tie: nothing to claim
    const ai = votes.bot > votes.human;
    const pct = Math.round((Math.max(votes.bot, votes.human) / total) * 100);
    const row = communityRow(true);
    if (!row) return;
    row.dataset.video = bar.dataset.video;
    const pill = el('span', `byebot-community byebot-community-${ai ? 'ai' : 'human'}`);
    pill.append(
      el('span', 'byebot-community-dot', ai ? 'IA' : '✓'),
      el('span', '', `${tr(ai ? 'communityAi' : 'communityHuman', { pct })} · ${tr(total === 1 ? 'communityVote' : 'communityVotes', { n: total })}`),
    );
    row.replaceChildren(pill);
  }

  async function loadVideoStats(videoId) {
    const seqBefore = voteSeq.get(videoId) ?? 0;
    const res = await send({ type: 'videoStats', videoId });
    if ((voteSeq.get(videoId) ?? 0) !== seqBefore) return;
    if (res && !res.error) { videoVotes.set(videoId, { bot: res.bot, human: res.human }); updateCommunityBadge(); }
  }

  async function loadMyVote(videoId) {
    if (myVotes.has(videoId)) return;
    const seqBefore = voteSeq.get(videoId) ?? 0;
    const res = await send({ type: 'myVote', videoId });
    if ((voteSeq.get(videoId) ?? 0) !== seqBefore) return;
    if (!res?.error) { myVotes.set(videoId, res.vote); updateBar(); }
  }

  async function onReportClick(videoId, getChannel, getSource) {
    if (!(await requireSignIn())) return;
    const v = myVotes.get(videoId);
    const isBot = v?.verdict === 'bot';
    openReportDialog(videoId, getChannel(), isBot ? v.reasons : [], isBot, typeof getSource === 'function' ? getSource() : getSource);
  }

  async function onHumanClick(videoId, getChannel) {
    if (!(await requireSignIn())) return;
    if (myVotes.get(videoId)?.verdict === 'human') withdrawVote(videoId, getChannel());
    else submitVote(videoId, getChannel(), 'human');
  }

  /** Report / Human buttons for a video on watch pages. */
  function makeBar(videoId, getChannel) {
    const bar = el('div');
    bar.id = 'byebot-bar';
    bar.dataset.video = videoId;
    const report = el('button', 'byebot-report');
    const human = el('button', 'byebot-safe');

    report.onclick = () => onReportClick(videoId, getChannel);
    human.onclick = () => onHumanClick(videoId, getChannel, human);

    bar.append(report, human);
    return bar;
  }

  // ---- Shorts player ----------------------------------------------------
  const shortsPageId = () => location.pathname.match(/^\/shorts\/([\w-]{11})/)?.[1] ?? null;

  function syncShortsWatcher(active) {
    if (active && !shortsWatchTimer) {
      shortsWatchTimer = setInterval(() => {
        if (!alive()) return shutdown();
        if (!shortsPageId()) return syncShortsWatcher(false);
        if (location.href !== lastHref) {
          lastHref = location.href;
          scheduleScan(true);
        }
      }, 300);
    } else if (!active && shortsWatchTimer) {
      clearInterval(shortsWatchTimer);
      shortsWatchTimer = null;
    }
  }

  const SHORTS_IGNORE_ANCESTORS = [
    'ytd-engagement-panel-section-list-renderer',
    'ytm-engagement-panel-section-list-renderer',
    '#anchored-panel',
    '#comments',
    'ytd-comments',
    'ytd-comment-thread-renderer',
    'ytd-comment-view-model',
    'ytm-comment-section-renderer',
  ].join(', ');

  function firstVisibleShortEl(selectors, root = document) {
    if (!root) return null;
    for (const sel of selectors) {
      for (const node of root.querySelectorAll(sel)) {
        if (node.closest(SHORTS_IGNORE_ANCESTORS)) continue;
        if (isVisible(node)) return node;
      }
    }
    return null;
  }

  function bestVisibleCandidate(selectorGroups) {
    let best = null;
    let bestArea = -1;
    for (const sel of selectorGroups) {
      for (const c of document.querySelectorAll(sel)) {
        if (c.closest(SHORTS_IGNORE_ANCESTORS) || !isVisible(c)) continue;
        const probe = firstVisibleShortEl(['like-button-view-model', '#like-button', 'reel-action-bar-view-model'], c) ?? c;
        let r = probe.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) {
          const btn = probe.querySelector('button, [role="button"]');
          if (btn) r = btn.getBoundingClientRect();
        }
        const w = Math.max(0, Math.min(r.right, window.innerWidth) - Math.max(r.left, 0));
        const h = Math.max(0, Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0));
        const area = w * h;
        if (area > bestArea) { bestArea = area; best = c; }
      }
      if (best) return best;
    }
    return null;
  }

  function activeReel() {
    if (isMobileHost()) {
      for (const active of document.querySelectorAll('ytm-reel-video-renderer[is-active]')) {
        if (isVisible(active)) return active;
      }
      return bestVisibleCandidate([
        'ytm-reel-video-renderer, ytm-reel-player-overlay-renderer',
        'shorts-video, shorts-page',
      ]);
    }
    for (const active of document.querySelectorAll('ytd-reel-video-renderer[is-active]')) {
      if (isVisible(active)) return active;
    }
    return bestVisibleCandidate([
      'ytd-reel-video-renderer, ytd-reel-player-overlay-renderer',
      'ytd-shorts',
    ]);
  }

  const REEL_CHANNEL_BAR_SELECTORS = [
    'yt-reel-channel-bar-view-model',
    'ytm-reel-channel-bar-view-model',
    'ytd-reel-player-header-renderer',
    'reel-player-header-renderer',
    'yt-reel-metapanel-view-model ytd-channel-name',
    'ytd-channel-name',
  ];
  const HANDLE_TOKEN_RE = /@[\p{L}\p{N}._-]{3,30}/u;
  const shortChannelCache = new Map(); // videoId -> channelId | null
  const shortChannelPending = new Set();

  function collectChannelIdsFromRoot(root) {
    const found = new Set();
    if (!root) return found;
    for (const a of root.querySelectorAll(CHANNEL_LINK)) {
      const id = idFromHref(a.getAttribute('href'));
      if (id) found.add(id);
    }
    for (const node of root.querySelectorAll('a, span, yt-formatted-string, [role="text"]')) {
      const txt = node.textContent?.trim();
      if (!txt) continue;
      const m = txt.match(HANDLE_TOKEN_RE);
      if (m && txt === m[0]) found.add(m[0].toLowerCase());
    }
    return found;
  }

  function shortsScope(reel) {
    return reel?.closest?.(isMobileHost() ? 'shorts-video, shorts-page' : 'ytd-shorts') ?? null;
  }

  function shortsOverlay(scope) {
    if (!scope) return null;
    return firstVisibleShortEl(
      isMobileHost()
        ? ['ytm-reel-player-overlay-renderer', 'reel-action-bar-view-model']
        : ['ytd-reel-player-overlay-renderer', 'reel-action-bar-view-model', '#actions'],
      scope,
    );
  }

  function reelChannels(reel, videoId = shortsPageId()) {
    const ids = new Set();
    const searchRoots = [];
    if (reel) searchRoots.push(reel);
    const scope = shortsScope(reel) ?? document;
    const overlay = firstVisibleShortEl(
      isMobileHost()
        ? ['ytm-reel-player-overlay-renderer', 'ytm-reel-channel-bar-view-model']
        : ['ytd-reel-player-overlay-renderer', 'yt-reel-metapanel-view-model'],
      scope,
    );
    if (overlay && !searchRoots.includes(overlay)) searchRoots.push(overlay);

    for (const root of searchRoots) {
      for (const sel of REEL_CHANNEL_BAR_SELECTORS) {
        const bars = [...root.querySelectorAll(sel)].filter((b) => !b.closest(SHORTS_IGNORE_ANCESTORS));
        const visibleBars = bars.filter(isVisible);
        for (const bar of (visibleBars.length ? visibleBars : bars)) {
          for (const id of collectChannelIdsFromRoot(bar)) ids.add(id);
        }
        if (ids.size) break;
      }
      if (ids.size) break;
    }

    if (!ids.size && reel) {
      for (const a of reel.querySelectorAll(CHANNEL_LINK)) {
        if (a.closest(SHORTS_IGNORE_ANCESTORS)) continue;
        const id = idFromHref(a.getAttribute('href'));
        if (id) ids.add(id);
      }
    }

    if (!ids.size && videoId) {
      const resolved = shortChannelCache.get(videoId);
      if (resolved) ids.add(resolved);
    }
    return [...ids];
  }

  const reelChannel = (reel, videoId = shortsPageId()) => reelChannels(reel, videoId)[0] ?? null;

  function resolveShortChannel(videoId) {
    if (!videoId || shortChannelCache.has(videoId) || shortChannelPending.has(videoId)) return;
    shortChannelPending.add(videoId);
    const url = `/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}`;
    fetch(url)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        const ch = data?.author_url ? idFromHref(data.author_url) : null;
        shortChannelCache.set(videoId, ch);
        if (ch && shortsPageId() === videoId) scheduleScan(true);
      })
      .catch(() => { shortChannelCache.set(videoId, null); })
      .finally(() => { shortChannelPending.delete(videoId); });
  }

  const NEXT_SHORT_BTN = [
    '#navigation-button-down button',
    '.reel-next-button button',
    'button[aria-label*="Next" i]',
    'button[aria-label*="Siguiente" i]',
    'button[aria-label*="Próximo" i]',
    'button[aria-label*="Suivant" i]',
    'button[aria-label*="अगला" i]',
  ];
  let currentShortId = null;
  let shortEnteredAt = 0;
  let lastSkipTriggeredAt = 0;
  let lastSkippedChannels = new Set();
  let skipState = { videoId: null, count: 0, lastAt: 0, toasted: false };
  let deferSkip = false;

  function trackShortChange(videoId) {
    if (videoId !== currentShortId) {
      currentShortId = videoId;
      shortEnteredAt = videoId ? Date.now() : 0;
      clearTimeout(skipRetryTimer);
      skipRetryTimer = null;
    }
  }

  function reelHasOtherVideo(reel, videoId) {
    if (!reel || !videoId) return false;
    for (const a of reel.querySelectorAll('a.ytp-title-link[href*="watch?v="], a[href*="/shorts/"]')) {
      if (a.closest(SHORTS_IGNORE_ANCESTORS)) continue;
      const vid = videoFromHref(a.getAttribute('href'));
      if (vid && vid !== videoId) return true;
    }
    return false;
  }

  function findNextShortBtn() {
    for (const sel of NEXT_SHORT_BTN) {
      for (const b of document.querySelectorAll(sel)) {
        if (b.closest(SHORTS_IGNORE_ANCESTORS)) continue;
        if (!b.disabled && b.getAttribute('aria-disabled') !== 'true' && isVisible(b)) return b;
      }
    }
    return null;
  }

  function maybeSkipShort(videoId, reel) {
    if (deferSkip || shortsMode !== 'skip' || shownAnyway.has(videoId)) return;
    trackShortChange(videoId);
    const now = Date.now();

    // Wait for smooth-scroll transition after a previous skip (900ms) and brief DOM rebind settle (250ms).
    const settleMs = Math.max(
      lastSkipTriggeredAt > 0 ? 900 - (now - lastSkipTriggeredAt) : 0,
      shortEnteredAt > 0 ? 250 - (now - shortEnteredAt) : 0,
    );
    if (settleMs > 0) {
      clearTimeout(skipRetryTimer);
      skipRetryTimer = setTimeout(() => {
        if (alive() && shortsPageId() === videoId) scheduleScan(true);
      }, settleMs + 30);
      return;
    }

    if (reelHasOtherVideo(reel, videoId)) {
      clearTimeout(skipRetryTimer);
      skipRetryTimer = setTimeout(() => {
        if (alive() && shortsPageId() === videoId) scheduleScan(true);
      }, 200);
      return;
    }

    const domChannels = reelChannels(reel, videoId);
    let candidateChannels = domChannels;
    const recentlySkippedSameChannel =
      lastSkipTriggeredAt > 0
      && now - lastSkipTriggeredAt < 3000
      && domChannels.length > 0
      && domChannels.every((c) => lastSkippedChannels.has(c));

    // If DOM still shows the channel we just skipped, confirm via oEmbed for `videoId` before skipping again.
    if (recentlySkippedSameChannel && !shortChannelCache.has(videoId)) {
      resolveShortChannel(videoId);
      return;
    }
    if (shortChannelCache.has(videoId)) {
      const verifiedCh = shortChannelCache.get(videoId);
      candidateChannels = verifiedCh ? [verifiedCh] : [];
    }

    if (!isFlagged({ channelIds: candidateChannels, videoId })) return;

    if (skipState.videoId !== videoId) {
      skipState = { videoId, count: 0, lastAt: 0, toasted: false };
    }
    // Wait 1300ms before retrying on the same videoId so YouTube's scroll animation finishes first.
    if (skipState.count >= 3 || (skipState.lastAt > 0 && now - skipState.lastAt < 1300)) return;
    skipState.count += 1;
    skipState.lastAt = now;
    lastSkipTriggeredAt = now;
    lastSkippedChannels = new Set(candidateChannels);

    const isMobile = isMobileHost();
    const skippedMsg = tr(isMobile ? 'shortsSkippedMobile' : 'shortsSkipped');
    const btn = findNextShortBtn();
    if (btn) {
      btn.click();
    } else {
      const target = document.activeElement && document.activeElement !== document.body && !document.activeElement.closest?.(SHORTS_IGNORE_ANCESTORS)
        ? document.activeElement
        : (firstVisible(['ytd-shorts', 'shorts-page']) ?? document);
      for (const type of ['keydown', 'keyup']) {
        target.dispatchEvent(new KeyboardEvent(type, { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, which: 40, bubbles: true, composed: true }));
      }
    }
    if (!skipState.toasted) {
      skipState.toasted = true;
      toast(skippedMsg);
    }
    clearTimeout(skipRetryTimer);
    skipRetryTimer = setTimeout(() => {
      if (alive() && shortsPageId() === videoId) scheduleScan(true);
    }, 1350);
  }


  /** Two round buttons that sit right above the Like button in the Shorts action column. */
  function makeShortButtons(videoId, getChannel) {
    const box = el('div');
    box.id = 'byebot-short';
    box.dataset.video = videoId;
    const item = (kind, icon, onClick) => {
      const wrap = el('div', `byebot-short-item byebot-short-item-${kind}`);
      const btn = el('button', `byebot-short-btn byebot-short-${kind}`);
      btn.type = 'button';
      btn.append(svgIcon(icon));
      if (kind === 'report') btn.append(el('span', 'byebot-short-pip'));
      btn.onclick = onClick;
      wrap.append(btn, el('span', 'byebot-short-label'));
      return wrap;
    };
    const reportItem = item('report', 'maybe', () => onReportClick(videoId, getChannel, () => {
      if (isMobileHost()) return null;
      const reel = activeReel();
      return { container: reel, menuBtn: findMenuBtn(reel), isShort: true };
    }));
    const humanItem = item('human', 'human', () => onHumanClick(videoId, getChannel));
    box.append(reportItem, humanItem);
    return box;
  }

  function updateShortButtons() {
    const box = document.getElementById('byebot-short');
    if (!box) return;
    const id = box.dataset.video;
    const vote = myVotes.get(id);
    const votes = videoVotes.get(id);
    const total = votes ? votes.bot + votes.human : 0;
    const report = box.querySelector('.byebot-short-report');
    const human = box.querySelector('.byebot-short-human');
    report.classList.toggle('byebot-selected', vote?.verdict === 'bot');
    human.classList.toggle('byebot-selected', vote?.verdict === 'human');

    // Full community sentence goes in the tooltips; counts go under the buttons like YouTube's Like count.
    let community = '';
    if (total > 0 && votes.bot !== votes.human) {
      const ai = votes.bot > votes.human;
      const pct = Math.round((Math.max(votes.bot, votes.human) / total) * 100);
      community = `${tr(ai ? 'communityAi' : 'communityHuman', { pct })} · ${tr(total === 1 ? 'communityVote' : 'communityVotes', { n: total })}`;
    }
    const tip = (base) => (community ? `${base}\n${community}` : base);
    report.title = tip(vote?.verdict === 'bot' ? tr('editHint') : tr('reportHint'));
    human.title = tip(vote?.verdict === 'human' ? tr('undoHint') : tr('humanHint'));
    box.querySelector('.byebot-short-item-report .byebot-short-label').textContent = total > 0 ? String(votes.bot) : '';
    box.querySelector('.byebot-short-item-human .byebot-short-label').textContent = total > 0 ? String(votes.human) : '';

    // Small pip on the report button: the overall verdict (IA / human / possibly AI).
    const pip = report.querySelector('.byebot-short-pip');
    const scList = reelChannels(activeReel(), id);
    const state = shortsMode === 'off' ? null : badgeState({ channelIds: scList, videoId: id });
    pip.className = state ? `byebot-short-pip byebot-badge-${state}` : 'byebot-short-pip';
    pip.textContent = state === 'bot' ? 'IA' : state === 'human' ? '✓' : state === 'maybe' ? '!' : '';
    const isTeamBan = state === 'maybe' && scList.some((sc) => chCache.get(sc)?.stats?.manual);
    if (state) report.title += `\n${tr(state === 'human' ? 'badgeHuman' : state === 'bot' ? 'badgeBot' : isTeamBan ? 'badgeMaybeTeam' : 'badgeMaybe')}`;
  }

  const SHORT_LIKE_DESKTOP = [
    'ytd-reel-player-overlay-renderer #actions > #like-button',
    'ytd-reel-player-overlay-renderer #actions > ytd-like-button-renderer',
    'reel-action-bar-view-model > like-button-view-model',
    'reel-action-bar-view-model > toggle-button-view-model',
    'reel-action-bar-view-model > button-view-model',
    'ytd-reel-player-overlay-renderer #like-button',
    'ytd-reel-player-overlay-renderer like-button-view-model',
    '#actions > #like-button',
    'like-button-view-model',
    'ytd-like-button-renderer',
  ];
  const SHORT_LIKE_MOBILE = [
    'reel-action-bar-view-model > like-button-view-model',
    'reel-action-bar-view-model > toggle-button-view-model',
    'reel-action-bar-view-model > ytm-toggle-button-renderer',
    '#like-button',
    'like-button-view-model',
    'ytm-like-button-renderer',
    'reel-action-bar-view-model ytm-toggle-button-renderer',
    '.reel-player-overlay-actions button',
  ];

  function renderShortsUi() {
    const videoId = shortsPageId();
    const reel = activeReel();
    if (!videoId || !reel) return removeBar();
    maybeSkipShort(videoId, reel);

    const old = document.getElementById('byebot-short');
    const scope = shortsScope(reel);
    if (
      old?.isConnected
      && !old.closest(SHORTS_IGNORE_ANCESTORS)
      && old.dataset.video === videoId
      && isVisible(old)
      && (reel.contains(old) || (scope && scope.contains(old)))
    ) {
      return updateShortButtons();
    }
    removeBar();
    const selectors = isMobileHost() ? SHORT_LIKE_MOBILE : SHORT_LIKE_DESKTOP;
    const overlay = shortsOverlay(scope);
    const like = firstVisibleShortEl(selectors, reel) ?? (overlay ? firstVisibleShortEl(selectors, overlay) : null);
    if (!like) return; // action bar not rendered yet; a later scan will retry
    like.before(makeShortButtons(videoId, () => reelChannel(activeReel(), videoId)));
    updateShortButtons();
    loadMyVote(videoId);
    loadVideoStats(videoId);
  }

  function removeBar() {
    document.getElementById('byebot-bar')?.remove();
    document.getElementById('byebot-community')?.remove();
    document.getElementById('byebot-short')?.remove();
  }

  function renderReportBar() {
    const old = document.getElementById('byebot-bar');
    if (location.pathname !== '/watch') return removeBar();
    const videoId = new URLSearchParams(location.search).get('v');
    const ctx = watchContext();
    if (!ctx || !videoId || !/^[\w-]{11}$/.test(videoId)) return removeBar();

    const { owner, channelId, anchor, mobile } = ctx;
    if (old?.isConnected && isVisible(old) && old.dataset.video === videoId && (!anchor || old.previousElementSibling === anchor)) {
      if (channelId && !old.dataset.channel) old.dataset.channel = channelId;
      return;
    }
    removeBar();

    const bar = makeBar(videoId, () => bar.dataset.channel || watchContext()?.channelId || null);
    if (channelId) bar.dataset.channel = channelId;
    if (mobile) bar.classList.add('byebot-mobile-bar');
    if (anchor) anchor.after(bar);
    else owner.append(bar);
    updateBar();
    updateCommunityBadge();
    loadMyVote(videoId);
    loadVideoStats(videoId);
  }

  // ---- three-dot menu: add "Report" / "Human" -----------------------------
  const MENU_BTN = [
    '.ytLockupMetadataViewModelMenuButton button',
    '.yt-lockup-metadata-view-model__menu-button button',
    'yt-lockup-metadata-view-model button-view-model button',
    '.shortsLockupViewModelHostOutsideMetadataMenu button',
    '.shortsLockupViewModelHostMetadataMenu button',
    'ytm-shorts-lockup-view-model-v2 button-view-model button',
    '#menu-button button',
    'ytd-menu-renderer button',
    'ytd-menu-renderer yt-icon-button',
    'ytm-menu button',
    'ytm-menu-renderer button',
    '.YtmCompactMediaItemMenu button',
    '.media-item-menu button',
    'ytm-reel-player-overlay-renderer ytm-bottom-sheet-renderer button',
    'ytd-reel-player-overlay-renderer button[aria-haspopup="menu"]',
    'ytm-video-with-context-renderer button[aria-haspopup="menu"]',
    'ytm-reel-video-renderer button[aria-haspopup="menu"]',
    'yt-lockup-view-model button[aria-haspopup="menu"]',
    'ytm-shorts-lockup-view-model button[aria-haspopup="menu"]',
    'ytd-rich-item-renderer button[aria-haspopup="menu"]',
  ].join(', ');
  const MENU_CONTAINERS = 'tp-yt-iron-dropdown, ytd-popup-container yt-sheet-view-model, bottom-sheet-container:not([hidden]), .bottom-sheet-container:not([hidden])';
  const MENU_LISTS = 'yt-list-view-model, tp-yt-paper-listbox#items, ytd-menu-popup-renderer #items, ytm-menu-popup-renderer, .bottom-sheet-media-menu, ytm-bottom-sheet-renderer [role="menu"]';
  const MENU_ITEMS = 'yt-list-item-view-model, ytd-menu-service-item-renderer, tp-yt-paper-item, ytm-menu-item, ytm-menu-service-item-renderer, [role="menuitem"]';
  let menuTarget = null; // { videoId, channelId, container, menuBtn, ts } of the video whose menu was just opened

  function onMenuOpenClick(e) {
    if (!alive()) return shutdown();
    if (suppressMenuInject) return;
    const btn = e.target?.closest?.(MENU_BTN);
    if (!btn) return;
    const card = btn.closest(CARD_SELECTOR);
    let target = null;
    if (card) {
      const info = cardInfo(card);
      target = { videoId: info.videoId, channelId: info.channelId, container: card, menuBtn: btn };
    } else if (btn.closest('ytd-watch-metadata, ytm-slim-video-metadata-section-renderer, ytm-slim-video-action-bar-renderer') && location.pathname === '/watch') {
      const link = document.querySelector('ytd-watch-metadata #owner ytd-channel-name a, ytm-slim-video-metadata-section-renderer a.slim-video-owner-icon, ytm-slim-video-metadata-section-renderer a[href*="/@"], ytm-slim-video-metadata-section-renderer a[href*="/channel/UC"]');
      target = { videoId: new URLSearchParams(location.search).get('v'), channelId: (link ? idFromHref(link.getAttribute('href')) : null) ?? watchContext()?.channelId ?? null, container: null, menuBtn: null };
    } else if (
      !btn.closest(SHORTS_IGNORE_ANCESTORS)
      && btn.closest('ytd-reel-video-renderer, ytm-reel-video-renderer, ytd-reel-player-overlay-renderer, ytm-reel-player-overlay-renderer, shorts-video, shorts-page')
    ) {
      const reel = activeReel();
      const shortId = shortsPageId();
      target = { videoId: shortId, channelId: reelChannel(reel, shortId), container: reel, menuBtn: btn, isShort: true };
    }
    menuTarget = target?.videoId ? { ...target, ts: Date.now() } : null;
    if (menuTarget) {
      setTimeout(() => alive() && injectMenuItems(), 30);
      setTimeout(() => alive() && injectMenuItems(), 140);
    }
  }
  document.addEventListener('click', onMenuOpenClick, true);

  function closeMenu() {
    for (const target of [document.activeElement, openVisibleDropdown(), document]) {
      target?.dispatchEvent?.(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, composed: true }));
      target?.dispatchEvent?.(new KeyboardEvent('keyup', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, composed: true }));
    }
    document.querySelector('.bottom-sheet-backdrop, .scrim, tp-yt-iron-overlay-backdrop')?.click();
  }

  function menuLabels(videoId) {
    const v = myVotes.get(videoId)?.verdict;
    return {
      report: v === 'bot' ? `✓ ${tr('reported')}` : tr('report'),
      human: v === 'human' ? `✓ ${tr('human')}` : tr('human'),
    };
  }

  function refreshMenuItems() {
    for (const row of document.querySelectorAll('.byebot-menu-item')) {
      row.querySelector('span').textContent = menuLabels(row.dataset.video)[row.dataset.kind];
    }
  }

  function makeMenuItem(kind, target) {
    const row = el('div', `byebot-menu-item byebot-menu-${kind}`);
    row.dataset.kind = kind;
    row.dataset.video = target.videoId;
    row.setAttribute('role', 'menuitem');
    row.tabIndex = 0;
    row.append(svgIcon(kind === 'report' ? 'maybe' : 'human'), el('span', '', menuLabels(target.videoId)[kind]));
    const run = async (e) => {
      e.stopPropagation();
      closeMenu();
      const getChannel = () => target.channelId;
      const src = (target.isShort && isMobileHost())
        ? null
        : { container: target.container, menuBtn: target.menuBtn, isShort: Boolean(target.isShort) };
      if (kind === 'report') await onReportClick(target.videoId, getChannel, src);
      else await onHumanClick(target.videoId, getChannel);
    };
    row.onclick = run;
    row.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); run(e); } };
    return row;
  }

  function injectMenuItems() {
    if (suppressMenuInject || !menuTarget || Date.now() - menuTarget.ts > 6000) return;
    for (const dd of document.querySelectorAll(MENU_CONTAINERS)) {
      if (dd.hasAttribute('hidden') || dd.getAttribute('aria-hidden') === 'true') continue;
      const st = getComputedStyle(dd);
      if (st.display === 'none' || st.visibility === 'hidden') continue;
      const r = dd.getBoundingClientRect();
      if (r.width < 50 || r.height < 50 || dd.querySelector('.byebot-menu-item')) continue; // closed, or already done
      const list = dd.querySelector(MENU_LISTS);
      if (!list) continue;
      // At the top: YouTube sizes the menu when it opens, so rows added at the end could end up
      // below the fold in its scroll area.
      const group = el('div', 'byebot-menu-group');
      group.append(makeMenuItem('report', menuTarget), makeMenuItem('human', menuTarget), el('div', 'byebot-menu-sep'));
      list.prepend(group);
      // Classic Polymer popups size themselves when opened; tell them the content changed.
      const resize = () => {
        for (const t of [list, list.closest('ytd-menu-popup-renderer'), dd]) t?.dispatchEvent(new CustomEvent('iron-resize', { bubbles: true, composed: true }));
      };
      resize();
      setTimeout(resize, 150);
      loadMyVote(menuTarget.videoId).then(refreshMenuItems);
    }
  }

  // ---- init -------------------------------------------------------------
  api.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !alive()) return;
    if (changes.shortsMode) {
      shortsMode = changes.shortsMode.newValue ?? 'skip';
      skipState = { videoId: null, count: 0, lastAt: 0, toasted: false };
      document.querySelectorAll('[data-byebot-id]').forEach(clearCard);
      updateShortButtons();
      scheduleScan(true);
    }
    if (changes.mode) {
      mode = changes.mode.newValue ?? 'hide';
      document.querySelectorAll('[data-byebot-id]').forEach(clearCard);
      scheduleScan(true);
    }
    if (changes.dontRecommend) {
      dontRecommend = changes.dontRecommend.newValue ?? true;
    }
    if (changes.session) { // signed in or out: votes belong to the previous session
      const s = changes.session.newValue;
      signedInCached = Boolean(s && s.expiresAt >= Date.now() / 1000);
      myVotes.clear();
      voteSeq.clear();
      document.getElementById('byebot-bar')?.remove();
      scheduleScan(true);
    }
  });

  api.storage.local.get(['mode', 'shortsMode', 'dontRecommend', 'session', CACHE_KEY]).then(({ mode: m, shortsMode: sm, dontRecommend: dr, session: s, [CACHE_KEY]: saved }) => {
    mode = m ?? 'hide';
    shortsMode = sm ?? 'skip';
    dontRecommend = dr ?? true;
    signedInCached = Boolean(s && s.expiresAt >= Date.now() / 1000);
    for (const [k, [label, ts, stats]] of Object.entries(saved?.ch ?? {})) chCache.set(k, { label, ts, stats });
    for (const [k, [label, ts]] of Object.entries(saved?.vid ?? {})) vidCache.set(k, { label, ts });
    observer = new MutationObserver(() => {
      if (location.href !== lastHref) {
        lastHref = location.href;
        scheduleScan(true);
      } else {
        scheduleScan();
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden', 'is-active', 'disabled', 'aria-hidden', 'opened'],
    });
    navHandler = () => {
      lastHref = location.href;
      scheduleScan(true);
    };
    document.addEventListener('yt-navigate-finish', navHandler);
    document.addEventListener('yt-page-data-updated', navHandler);
    window.addEventListener('state-navigateend', navHandler);
    window.addEventListener('popstate', navHandler);
    scheduleScan(true);
  }).catch(() => shutdown());
})();
