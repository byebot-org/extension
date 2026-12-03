// Service worker / background script. Owns all network access and the session token.
const api = globalThis.browser ?? globalThis.chrome;

const API_BASE = 'https://api.byebot.org';
const LOGIN_URL = 'https://byebot.org/login?source=extension';
const MAX_BATCH = 100;

async function getSession() {
  const { session } = await api.storage.local.get('session');
  if (!session || session.expiresAt < Date.now() / 1000) {
    if (session) await api.storage.local.remove('session');
    return null;
  }
  return session;
}

async function request(path, body, token, method = 'POST') {
  const res = await fetch(API_BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function lookup(ids = [], videos = []) {
  const labels = {};
  const vids = {};
  const stats = {};
  const batches = Math.max(Math.ceil(ids.length / MAX_BATCH), Math.ceil(videos.length / MAX_BATCH));
  for (let b = 0; b < batches; b++) {
    const { status, data } = await request('/v1/lookup', {
      ids: ids.slice(b * MAX_BATCH, (b + 1) * MAX_BATCH),
      videos: videos.slice(b * MAX_BATCH, (b + 1) * MAX_BATCH),
    });
    if (status === 200) { Object.assign(labels, data.labels); Object.assign(vids, data.videos); Object.assign(stats, data.stats); }
  }
  return { labels, videos: vids, stats };
}

// Authenticated call; a 401 drops the stored session.
async function authed(path, body, method) {
  const session = await getSession();
  if (!session) return { error: 'not_signed_in' };
  const { status, data } = await request(path, body, session.token, method);
  if (status === 401) {
    await api.storage.local.remove('session');
    return { error: 'not_signed_in' };
  }
  return status === 200 ? data : { error: data.error ?? 'failed' };
}

const report = (videoId, verdict, reasons) => authed('/v1/reports', { videoId, verdict, reasons });
async function videoStats(videoId) {
  const { status, data } = await request(`/v1/videos/${encodeURIComponent(videoId)}`, undefined, undefined, 'GET');
  return status === 200 ? data : { error: 'failed' };
}
const myVote = (videoId) => authed(`/v1/reports/mine?videoId=${encodeURIComponent(videoId)}`, undefined, 'GET');
const withdraw = (videoId) => authed(`/v1/reports?videoId=${encodeURIComponent(videoId)}`, undefined, 'DELETE');

const isPopupSender = (sender) =>
  sender?.id === api.runtime.id
  && !sender.tab
  && typeof sender.url === 'string'
  && sender.url.startsWith(api.runtime.getURL(''));

const isYouTubeSender = (sender) =>
  sender?.id === api.runtime.id
  && Boolean(sender.tab)
  && typeof sender.url === 'string'
  && /^https:\/\/(www|m)\.youtube\.com\//.test(sender.url);

const isAllowedAppSender = (sender) => isPopupSender(sender) || isYouTubeSender(sender);

const handlers = {
  lookup: (m, s) => (isAllowedAppSender(s) ? lookup(m.ids, m.videos) : Promise.resolve({ error: 'forbidden' })),
  report: (m, s) => (isAllowedAppSender(s) ? report(m.videoId, m.verdict, m.reasons) : Promise.resolve({ error: 'forbidden' })),
  videoStats: (m, s) => (isAllowedAppSender(s) ? videoStats(m.videoId) : Promise.resolve({ error: 'forbidden' })),
  myVote: (m, s) => (isAllowedAppSender(s) ? myVote(m.videoId) : Promise.resolve({ error: 'forbidden' })),
  withdraw: (m, s) => (isAllowedAppSender(s) ? withdraw(m.videoId) : Promise.resolve({ error: 'forbidden' })),
  getState: async (_m, s) => {
    if (!isAllowedAppSender(s)) return { error: 'forbidden' };
    const [session, { mode, shortsMode }] = await Promise.all([getSession(), api.storage.local.get(['mode', 'shortsMode'])]);
    return { signedIn: !!session, mode: mode ?? 'hide', shortsMode: shortsMode ?? 'skip' };
  },
  openLogin: async (_m, s) => {
    if (!isAllowedAppSender(s)) return { error: 'forbidden' };
    await api.tabs.create({ url: LOGIN_URL });
    return {};
  },
  signOut: async (_m, s) => {
    if (!isPopupSender(s)) return { error: 'forbidden' };
    await api.storage.local.remove('session');
    return {};
  },
  deleteAccount: async (_m, s) => {
    if (!isPopupSender(s)) return { error: 'forbidden' };
    const session = await getSession();
    if (!session) return { error: 'not_signed_in' };
    const res = await fetch(API_BASE + '/v1/me', { method: 'DELETE', headers: { Authorization: `Bearer ${session.token}` } });
    if (res.ok) await api.storage.local.remove('session');
    return res.ok ? {} : { error: 'failed' };
  },
  // Sent by login-bridge.js after byebot.org/login completes Google sign-in.
  authToken: async (m, sender) => {
    if (sender?.id !== api.runtime.id || !sender.tab || !sender.url) return { error: 'forbidden' };
    let u;
    try { u = new URL(sender.url); } catch { return { error: 'forbidden' }; }
    if (u.origin !== 'https://byebot.org' || (u.pathname !== '/login' && !u.pathname.startsWith('/login/'))) {
      return { error: 'forbidden' };
    }
    if (typeof m.token !== 'string' || !m.token || m.token.length > 4096 || typeof m.expiresAt !== 'number') {
      return { error: 'bad_payload' };
    }
    await api.storage.local.set({ session: { token: m.token, expiresAt: m.expiresAt } });
    return {};
  },
};

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender?.id !== api.runtime.id) return false;
  const h = handlers[msg?.type];
  if (!h) return false;
  h(msg, sender).then(sendResponse, () => sendResponse({ error: 'internal' }));
  return true; // async response
});
