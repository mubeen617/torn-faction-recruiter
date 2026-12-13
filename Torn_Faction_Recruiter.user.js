// ==UserScript==
// @name         Torn Faction Recruiter
// @namespace    torn.factionrecruit
// @author       AltafHussain [2495972]
// @version      1.1
// @description  Faction recruitment helper: filter candidates by level, activity, Xanax and refill use and FFScouter battle stats, rotate several API keys, one-click contact with message templates
// @match        https://www.torn.com/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      ffscouter.com
// @connect      api.torn.com
// ==/UserScript==

/*
 * Torn API usage disclosure
 *   Key access level : Public is enough (user "profile" and "personalstats" lookups). "Save & test keys"
 *                      flags any key above Public: ask its owner for a Public key instead.
 *   API keys         : you can enter several keys, for example from faction members who agreed to lend
 *                      theirs. Tell every key owner what their key is used for. Keys are stored in this
 *                      browser's localStorage only and sent only to api.torn.com. Calls are capped per key
 *                      owner (default 60/min, shared by all tabs of this browser) so the owner's own tools
 *                      keep working. Every recruiter who uses the same key adds their own share.
 *   FFScouter key    : your Torn key registered at ffscouter.com, sent only to ffscouter.com.
 *   Data storage     : profiles cached locally 1 h, Xanax/refill history and battle-stat estimates 12 h;
 *                      list of players you contacted kept locally for the re-message cooldown.
 *                      Nothing is uploaded.
 *   Data sharing     : none.
 *   Purpose          : personal recruitment for your own faction.
 *
 * Rules
 *   - Every Torn action (open mail compose or chat) happens on your click, for one player per click.
 *   - Messages are never sent by the script: it copies your template, you paste and press send.
 *   - Player data comes only from the official API and FFScouter, rate-limited per key owner.
 */
(function () {
  'use strict';

  // With @grant the script runs in the userscript manager's sandbox: page hooks go on the real window.
  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  /* ================= config ================= */
  const LS = {
    settings: 'tfr_settings_v1', cache: 'tfr_cache_v1_', chat: 'tfr_chat_v1', contacted: 'tfr_contacted_v1',
    quickChat: 'tqc_chat_v5', // chat request learned by Quick Chat v5, reused if present
  };
  const CACHE_CAP = 4000;            // newest entries kept per data kind in localStorage
  const PARALLEL_PER_OWNER = 3, MAX_PARALLEL = 12;
  const DEAD_KEY_ERRORS = [1, 2, 10, 13, 16, 18];   // key unusable: drop it, the other keys carry on
  const OWNER_COOL_ERRORS = { 5: 60e3 };            // too many requests: rest every key of that player
  const KEY_COOL_ERRORS = { 14: 60 * 60e3 };        // daily read limit of that key
  const GLOBAL_PAUSE_ERRORS = { 8: 15 * 60e3, 9: 15 * 60e3, 15: 60e3, 17: 60e3 }; // IP block, API off, temporary
  const NET_RETRIES = 2;
  const FFS_URL = 'https://ffscouter.com/api/v1/get-stats';
  const FFS_BATCH = 100, FFS_PER_MIN = 20, FFS_DEBOUNCE = 300;
  const HIST_STATS = 'xantaken,refills';
  const PDA_KEY = '###PDA-APIKEY###'; // replaced automatically by TornPDA
  const SAFE_HEADERS = ['content-type', 'accept', 'x-requested-with'];
  const LINK_SEL = 'a[href*="profiles.php?XID="]';
  const EXCLUDE_SEL = '#chatRoot, #sidebarroot, header, .tfr-wrap, .tfr-ui';

  const DEFAULTS = {
    keys: [],                        // [{ key, label, ownerId, ownerName, factionId }]
    perOwnerLimit: 60,               // API calls per minute per key owner (Torn allows 100 per player)
    ffsKey: '',
    myFactionId: 0,
    contactMode: 'mail',             // 'mail' | 'chat'
    pages: { search: true, faction: true },
    filters: {
      minLevel: 1, maxLevel: 100, maxInactiveDays: 3, excludeFactioned: true,
      minBs: 0, maxBs: 0, allowUnknownBs: true, // FFScouter estimated total battle stats (0 = off)
      windowDays: 7, minXanPerDay: 0, minRefillsPerDay: 0,
      mode: 'dim',                   // dim | hide | off
    },
    sortBy: 'bs',                    // Next ▶ picks: bs | xan | page
    recontactDays: 3,                // don't message the same player again within this many days
    vars: { myfaction: '', perks: '' },
    templates: [{
      name: 'Default',
      text: 'Hi {name}! {myfaction} is recruiting active players. {perks} Interested? Reply here and I will send you the details.',
    }],
    activeTemplate: 0,
  };

  /* ================= storage ================= */
  const load = (k, fallback) => {
    try { return JSON.parse(localStorage.getItem(k)) ?? fallback; } catch { return fallback; }
  };
  const save = (k, v) => {
    try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch {
      // A lost cache write costs nothing; a lost setting or contacted entry does. alert, because a toast
      // would be replaced at once by "Settings saved." / "Compose opened".
      if (!k.startsWith(LS.cache)) alert('Torn Faction Recruiter could not save: browser storage is full. Press "Clear API cache" in ⚙ to free space.');
      return false;
    }
  };

  function loadSettings() {
    const s = load(LS.settings, {});
    return {
      ...DEFAULTS, ...s,
      keys: Array.isArray(s.keys) ? s.keys.filter(k => k && typeof k.key === 'string' && k.key) : [],
      pages: { ...DEFAULTS.pages, ...s.pages },
      filters: { ...DEFAULTS.filters, ...s.filters },
      vars: { ...DEFAULTS.vars, ...s.vars },
      templates: Array.isArray(s.templates) && s.templates.length ? s.templates : DEFAULTS.templates,
    };
  }

  let settings = loadSettings();

  /* ================= toast ================= */
  let toastEl, toastTimer;
  function toast(msg) {
    console.log('[TFR]', msg);
    if (!document.body) return;
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'tfr-toast';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, 4000);
  }

  /* ================= chat learning (only used in "chat" mode) ================= */
  let chatTpl = load(LS.chat, null) || load(LS.quickChat, null);
  let chatWs = null;

  const isOpenDm = s =>
    typeof s === 'string' && /"action"\s*:\s*"open"/.test(s) && /"type"\s*:\s*"dm"/.test(s);

  function safeHeaders(h) {
    const out = {};
    try { new Headers(h || {}).forEach((v, k) => { if (SAFE_HEADERS.includes(k)) out[k] = v; }); } catch { /* ignore */ }
    return out;
  }

  function learn(tpl) {
    const isNew = !chatTpl || chatTpl.kind !== tpl.kind || chatTpl.url !== tpl.url;
    chatTpl = tpl;
    save(LS.chat, tpl);
    if (isNew) toast('Chat request learned ✔');
  }

  const nativeFetch = W.fetch.bind(W);
  try {
    W.fetch = function (input, init) {
      try {
        if (init && isOpenDm(init.body)) {
          learn({
            kind: 'http',
            method: String(init.method || 'POST').toUpperCase(),
            url: new URL(String(input.url || input), location.href).href,
            headers: safeHeaders(init.headers),
            body: init.body,
          });
        } else if (!init && input instanceof W.Request && input.method !== 'GET') {
          input.clone().text().then(body => {
            if (isOpenDm(body)) {
              learn({ kind: 'http', method: input.method, url: input.url, headers: safeHeaders(input.headers), body });
            }
          }, () => {});
        }
      } catch { /* never break Torn's own requests */ }
      return nativeFetch.apply(W, arguments);
    };
  } catch (e) { console.warn('[TFR] fetch hook unavailable, chat learning limited', e); }

  try {
    const XP = W.XMLHttpRequest.prototype;
    const xOpen = XP.open, xSend = XP.send, xHeader = XP.setRequestHeader;
    XP.open = function (method, url) {
      this._tfr = { method: String(method).toUpperCase(), url: String(url), headers: {} };
      return xOpen.apply(this, arguments);
    };
    XP.setRequestHeader = function (k, v) {
      if (this._tfr && SAFE_HEADERS.includes(String(k).toLowerCase())) this._tfr.headers[k] = v;
      return xHeader.apply(this, arguments);
    };
    XP.send = function (body) {
      try {
        if (this._tfr && isOpenDm(body)) {
          learn({ kind: 'http', ...this._tfr, url: new URL(this._tfr.url, location.href).href, body });
        }
      } catch { /* ignore */ }
      return xSend.apply(this, arguments);
    };
  } catch (e) { console.warn('[TFR] XHR hook unavailable', e); }

  // Capture the chat socket when it is created, so chat mode works right after page load.
  let wsSend = null;
  try {
    const NativeWS = W.WebSocket;
    wsSend = NativeWS.prototype.send;
    W.WebSocket = new Proxy(NativeWS, {
      construct(target, args, newTarget) {
        const ws = Reflect.construct(target, args, newTarget);
        if (/chat/i.test(String(args[0]))) chatWs = ws;
        return ws;
      },
    });
    NativeWS.prototype.send = function (data) {
      try {
        if (isOpenDm(data)) { chatWs = this; learn({ kind: 'ws', body: data }); }
        else if ((!chatWs || chatWs.readyState !== 1) && /chat/i.test(this.url)) chatWs = this;
      } catch { /* ignore */ }
      return wsSend.apply(this, arguments);
    };
  } catch (e) { console.warn('[TFR] WebSocket hook unavailable', e); }

  /** Returns the learned payload with the target ID swapped in, or null if the format is unknown. */
  function swapId(text, id) {
    try {
      const obj = JSON.parse(text);
      let hit = false;
      (function walk(o) {
        if (!o || typeof o !== 'object') return;
        if (o.action === 'open' && o.type === 'dm' && 'id' in o) {
          o.id = typeof o.id === 'string' ? String(id) : Number(id);
          hit = true;
        }
        Object.values(o).forEach(walk);
      })(obj);
      return hit ? JSON.stringify(obj) : null;
    } catch {
      const a = /("type"\s*:\s*"dm"[^{}]*?"id"\s*:\s*"?)\d+/;
      const b = /("id"\s*:\s*"?)\d+("?[^{}]*?"type"\s*:\s*"dm")/;
      if (a.test(text)) return text.replace(a, '$1' + id);
      if (b.test(text)) return text.replace(b, '$1' + id + '$2');
      return null;
    }
  }

  async function openChat(id) {
    if (!chatTpl) throw new Error('Chat not learned yet: open any DM chat manually once, then retry.');
    const body = swapId(chatTpl.body, id);
    if (!body) throw new Error('Chat format changed: open any DM chat manually to re-learn it.');
    if (chatTpl.kind === 'ws') {
      if (!chatWs || chatWs.readyState !== 1 || !wsSend) throw new Error('Chat connection not ready yet, retry in a moment.');
      wsSend.call(chatWs, body);
    } else {
      const res = await nativeFetch(chatTpl.url, {
        method: chatTpl.method, headers: chatTpl.headers, body, credentials: 'include',
      });
      if (!res.ok) throw new Error('Chat request failed (HTTP ' + res.status + ').');
    }
  }

  /* ================= API key pool ================= */
  // Torn's limit (100 calls/min) is per player and shared by all of that player's keys, so the budget is
  // counted per key owner. Keys whose owner is not known yet count as their own owner until "Test keys".
  const pdaKey = () => (PDA_KEY.includes('#') ? '' : PDA_KEY);
  const keyState = new Map();   // key -> { coolUntil, dead }
  const ownerStamps = new Map(); // owner -> call timestamps of the last minute
  let pool = [], rr = 0;

  function buildPool() {
    pool = settings.keys.filter(k => k.key);
    const pk = pdaKey();
    if (pk && !pool.some(k => k.key === pk)) {
      const m = settings.pdaMeta && settings.pdaMeta.tail === pk.slice(-4) ? settings.pdaMeta : {};
      pool.push({ key: pk, label: 'TornPDA', pda: true, ownerId: m.ownerId, ownerName: m.ownerName, factionId: m.factionId });
    }
  }
  buildPool();

  const ownerOf = k => (k.ownerId ? 'o' + k.ownerId : 'k' + k.key);
  const mask = key => key.slice(0, 4) + '…' + key.slice(-4);
  const perOwnerLimit = () => Math.max(1, Math.min(100, Number(settings.perOwnerLimit) || 60));

  function kstate(k) {
    let s = keyState.get(k.key);
    if (!s) keyState.set(k.key, s = { coolUntil: 0, dead: '' });
    return s;
  }

  function stampsOf(owner, now) {
    let a = ownerStamps.get(owner);
    if (!a) ownerStamps.set(owner, a = []);
    while (a.length && now - a[0] >= 60e3) a.shift();
    return a;
  }

  function mergeStamps(from, to) {
    if (from === to || !ownerStamps.has(from)) return;
    const a = stampsOf(to, Date.now());
    a.push(...ownerStamps.get(from));
    a.sort((x, y) => x - y);
    ownerStamps.delete(from);
  }

  // All tabs of this browser spend the same owners' budget, so each call is announced to the other tabs.
  // shortcut: two tabs calling in the same instant can overshoot by a few calls; the cap's headroom absorbs it.
  const callsChannel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('tfr_calls') : null;
  if (callsChannel) {
    callsChannel.onmessage = e => {
      const [owner, t] = Array.isArray(e.data) ? e.data : [];
      if (typeof owner !== 'string' || !Number.isFinite(t)) return;
      const a = stampsOf(owner, Date.now());
      a.push(t);
      a.sort((x, y) => x - y);
    };
  }

  /** Counts one Torn API call against the key's owner, here and in the other tabs. */
  function spend(k) {
    const now = Date.now();
    stampsOf(ownerOf(k), now).push(now);
    if (callsChannel) callsChannel.postMessage([ownerOf(k), now]);
  }

  const liveKeys = () => pool.filter(k => !kstate(k).dead);
  const hasKeys = () => liveKeys().length > 0;
  const liveOwners = () => new Set(liveKeys().map(ownerOf)).size;
  const maxParallel = () => Math.max(1, Math.min(MAX_PARALLEL, PARALLEL_PER_OWNER * liveOwners()));

  /** A usable key whose owner has the most budget left this minute; round-robin on ties. */
  function pickKey(now) {
    let best = null, bestLeft = 0;
    const n = pool.length;
    for (let i = 0; i < n; i++) {
      const k = pool[(rr + i) % n];
      const s = kstate(k);
      if (s.dead || s.coolUntil > now) continue;
      const left = perOwnerLimit() - stampsOf(ownerOf(k), now).length;
      if (left > bestLeft) { best = k; bestLeft = left; }
    }
    if (best) rr = (pool.indexOf(best) + 1) % n;
    return best;
  }

  /** Earliest time any live key can make a call again. */
  function nextFreeAt(now) {
    let t = Infinity;
    const lim = perOwnerLimit();
    for (const k of liveKeys()) {
      const st = stampsOf(ownerOf(k), now);
      const budgetAt = st.length >= lim ? st[st.length - lim] + 60e3 : now;
      t = Math.min(t, Math.max(kstate(k).coolUntil, budgetAt));
    }
    return t;
  }

  function killKey(k, reason) {
    const s = kstate(k);
    const first = !s.dead;
    s.dead = reason || 'error';
    if (!hasKeys()) {
      queue.clear();
      toast(`API key ${k.label || mask(k.key)} disabled (${s.dead}). No working key left: check ⚙ settings.`);
      refreshAll();
    } else if (first) {
      toast(`API key ${k.label || mask(k.key)} disabled (${s.dead}). Using the other keys.`);
    }
    refreshUiState();
  }

  function coolOwner(k, ms) {
    const owner = ownerOf(k), until = Date.now() + ms;
    for (const x of pool) if (ownerOf(x) === owner) kstate(x).coolUntil = Math.max(kstate(x).coolUntil, until);
  }

  let testing = false;
  /** Looks up each key's owner (and their faction) so the budget is shared correctly. */
  async function testKeys(onlyUnknown) {
    if (testing) return null;
    testing = true;
    let ok = 0, bad = 0;
    try {
      for (const k of pool.filter(x => !onlyUnknown || !x.ownerId)) {
        spend(k);
        try {
          const res = await nativeFetch(`https://api.torn.com/user/?selections=profile&comment=TFR&key=${encodeURIComponent(k.key)}`);
          const json = await res.json();
          if (json.error) {
            bad++;
            if (DEAD_KEY_ERRORS.includes(json.error.code)) killKey(k, json.error.error);
            else console.warn('[TFR] key test:', json.error);
          } else {
            ok++;
            const before = ownerOf(k);
            k.ownerId = Number(json.player_id) || 0;
            k.ownerName = json.name || '';
            k.factionId = Number(json.faction && json.faction.faction_id) || 0;
            mergeStamps(before, ownerOf(k));
            kstate(k).dead = '';
            // Public is all this script needs; a stronger key exposes its owner's private data if it leaks.
            spend(k);
            const info = await nativeFetch(`https://api.torn.com/key/?selections=info&comment=TFR&key=${encodeURIComponent(k.key)}`)
              .then(r => r.json()).catch(() => ({}));
            k.access = info.access_level > 1 ? info.access_type || 'above Public' : '';
          }
        } catch (e) {
          bad++;
          console.warn('[TFR] key test failed:', e);
        }
      }
    } finally {
      testing = false;
    }
    const pda = pool.find(k => k.pda && k.ownerId);
    if (pda) settings.pdaMeta = { tail: pda.key.slice(-4), ownerId: pda.ownerId, ownerName: pda.ownerName, factionId: pda.factionId };
    if (!settings.myFactionId) {
      const first = pool.find(k => k.factionId);
      if (first) settings.myFactionId = first.factionId;
    }
    save(LS.settings, settings);
    refreshUiState();
    onRoute();
    refreshAll();
    pump();
    return { ok, bad };
  }

  /* ================= data kinds + caches ================= */
  //   f: FFScouter battle-stat estimate        12 h, batched, costs no Torn calls
  //   p: v1 profile + current personal stats    1 h
  //   c: v2 current xantaken/refills            1 h, only if p came without personal stats
  //   h: v2 xantaken/refills N days ago        12 h, only for players who pass every other filter
  const nowSec = () => Math.floor(Date.now() / 1e3);
  const windowDays = () => Math.max(1, Math.min(90, Math.round(Number(settings.filters.windowDays)) || 7));
  const KINDS = {
    f: { ttl: 12 * 3600e3 },
    p: { ttl: 3600e3, url: id => `https://api.torn.com/user/${id}?selections=profile,personalstats&comment=TFR&`, parse: slim },
    c: { ttl: 3600e3, url: id => `https://api.torn.com/v2/user/${id}/personalstats?stat=${HIST_STATS}&timestamp=${nowSec()}&comment=TFR&`, parse: parseStats },
    h: {
      ttl: 12 * 3600e3, tag: windowDays, parse: parseStats,
      url: (id, days) => `https://api.torn.com/v2/user/${id}/personalstats?stat=${HIST_STATS}&timestamp=${nowSec() - days * 86400}&comment=TFR&`,
    },
  };
  const store = {};
  for (const kind in KINDS) {
    store[kind] = new Map();
    for (const [id, v] of Object.entries(load(LS.cache + kind, {}))) {
      if (v && Date.now() - v.t < KINDS[kind].ttl) store[kind].set(id, v);
    }
  }

  const fresh = (id, kind) => {
    const c = store[kind].get(id), K = KINDS[kind];
    return c && Date.now() - c.t < K.ttl && (!K.tag || c.tag === K.tag()) ? c : null;
  };

  function setEntry(kind, id, d, err, tag) {
    const e = { t: Date.now(), d };
    if (err) e.err = err;
    if (tag != null) e.tag = tag;
    store[kind].set(id, e);
    persistCacheSoon();
  }

  let saveTimer = 0;
  function writeCache() {
    if (!saveTimer) return;
    clearTimeout(saveTimer);
    saveTimer = 0;
    const now = Date.now();
    for (const kind in KINDS) {
      const live = [...store[kind]].filter(([, v]) => now - v.t < KINDS[kind].ttl); // "not available" answers too
      live.sort((a, b) => b[1].t - a[1].t);
      save(LS.cache + kind, Object.fromEntries(live.slice(0, CACHE_CAP)));
    }
  }
  function persistCacheSoon() {
    if (!saveTimer) saveTimer = setTimeout(writeCache, 2000);
  }
  window.addEventListener('pagehide', writeCache);

  function clearCaches() {
    for (const kind in KINDS) { store[kind].clear(); save(LS.cache + kind, {}); }
  }

  /** Keep only what the UI needs (small cache, no unrelated personal data). */
  function slim(p) {
    if (!p || !p.name) return null;
    const fac = p.faction || {};
    const ps = p.personalstats || {};
    const n = v => (v != null && Number.isFinite(+v) ? +v : null);
    const facName = fac.faction_name && fac.faction_name !== 'None' ? fac.faction_name : '';
    return {
      name: p.name,
      level: Number(p.level) || 0,
      age: p.age,
      last: (p.last_action && p.last_action.timestamp) || 0,
      lastRel: (p.last_action && p.last_action.relative) || '?',
      status: (p.status && (p.status.description || p.status.state)) || '',
      facId: Number(fac.faction_id) || 0,
      facName,
      facDays: fac.days_in_faction,
      xan: n(ps.xantaken),
      refills: n(ps.refills),
    };
  }

  /** v2 personalstats (stat=...&timestamp=...) -> { xantaken, refills }, or null. */
  function parseStats(json) {
    const ps = json && json.personalstats;
    const want = HIST_STATS.split(',');
    const out = {};
    if (Array.isArray(ps)) {
      for (const s of ps) {
        if (s && want.includes(s.name) && Number.isFinite(+s.value)) out[s.name] = +s.value;
      }
    } else if (ps && typeof ps === 'object') {
      for (const name of want) if (Number.isFinite(+ps[name])) out[name] = +ps[name];
    }
    return Object.keys(out).length ? out : null;
  }

  /* ================= Torn API queue (rotates keys) ================= */
  const queue = new Set();    // task keys "p:123" / "h:123", in request order
  const inflight = new Set();
  const netFails = new Map();
  let running = 0, pauseUntil = 0, pumpTimer = 0;

  const onPage = id => !!document.querySelector(`[data-tfr="${id}"]`);

  function want(id, kind) {
    const task = kind + ':' + id;
    if (fresh(id, kind) || inflight.has(task) || queue.has(task) || !hasKeys()) return;
    queue.add(task);
    pump();
  }

  function pump() {
    clearTimeout(pumpTimer);
    pumpTimer = 0;
    if (testing) return; // owners not known yet: testKeys() calls pump() when done
    const now = Date.now();
    if (now < pauseUntil) { pumpTimer = setTimeout(pump, pauseUntil - now); return; }
    const max = maxParallel();
    for (const task of queue) {
      if (running >= max) break;
      const [kind, id] = task.split(':');
      if (!onPage(id)) { queue.delete(task); continue; } // row no longer on the page
      const key = pickKey(now);
      if (!key) break;
      queue.delete(task);
      fetchApi(kind, id, key);
    }
    if (queue.size && running < max) {
      const t = nextFreeAt(Date.now());
      if (Number.isFinite(t)) pumpTimer = setTimeout(pump, Math.max(50, t - Date.now() + 50));
    }
  }

  async function fetchApi(kind, id, k) {
    const task = kind + ':' + id;
    const K = KINDS[kind];
    const tag = K.tag ? K.tag() : undefined;
    running++;
    inflight.add(task);
    spend(k);
    try {
      const res = await nativeFetch(K.url(id, tag) + 'key=' + encodeURIComponent(k.key));
      const json = await res.json();
      if (json.error) onApiError(json.error, kind, id, k);
      else {
        const d = K.parse(json);
        if (!d) console.warn(`[TFR] Unreadable ${kind} response for ${id}:`, json);
        setEntry(kind, id, d, d ? '' : 'Not returned by the API', tag);
        netFails.delete(task);
        applyRows(id);
      }
    } catch (err) {
      console.warn('[TFR] API request failed:', task, err);
      const n = (netFails.get(task) || 0) + 1;
      netFails.set(task, n);
      if (n <= NET_RETRIES) queue.add(task);
      else { netFails.delete(task); setTimeout(() => applyRows(id), 60e3); } // don't cache a blip: ask again in a minute
    } finally {
      running--;
      inflight.delete(task);
      pump();
    }
  }

  function onApiError({ code, error }, kind, id, k) {
    const task = kind + ':' + id;
    if (DEAD_KEY_ERRORS.includes(code)) {
      killKey(k, error);
      if (hasKeys()) queue.add(task);
    } else if (OWNER_COOL_ERRORS[code]) {
      coolOwner(k, OWNER_COOL_ERRORS[code]);
      console.warn(`[TFR] ${k.label || mask(k.key)}: ${error}. Owner rests ${OWNER_COOL_ERRORS[code] / 1e3}s.`);
      queue.add(task);
    } else if (KEY_COOL_ERRORS[code]) {
      kstate(k).coolUntil = Date.now() + KEY_COOL_ERRORS[code];
      toast(`API key ${k.label || mask(k.key)}: ${error}. Resting it ${KEY_COOL_ERRORS[code] / 60e3} min.`);
      queue.add(task);
    } else if (GLOBAL_PAUSE_ERRORS[code]) {
      pauseUntil = Date.now() + GLOBAL_PAUSE_ERRORS[code];
      queue.add(task);
      toast(`API paused ${Math.round(GLOBAL_PAUSE_ERRORS[code] / 60e3)} min: ${error}`);
    } else {
      setEntry(kind, id, null, error, KINDS[kind].tag ? KINDS[kind].tag() : undefined); // e.g. bad ID
      applyRows(id);
    }
    refreshUiState();
  }

  /* ================= FFScouter (batched, separate key) ================= */
  const ffsWant = new Set(), ffsInflight = new Set(), ffsStamps = [];
  let ffsTimer = 0, ffsPauseUntil = 0, ffsError = '';
  const ffsOn = () => !!settings.ffsKey.trim();

  function wantFfs(id) {
    if (!ffsOn() || ffsError || fresh(id, 'f') || ffsWant.has(id) || ffsInflight.has(id)) return;
    ffsWant.add(id);
    if (!ffsTimer) ffsTimer = setTimeout(ffsFlush, FFS_DEBOUNCE);
  }

  function parseHeaders(h) {
    const out = {};
    if (typeof h === 'string') {
      for (const line of h.split(/\r?\n/)) {
        const i = line.indexOf(':');
        if (i > 0) out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
      }
    } else if (h && typeof h === 'object') {
      for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = String(v);
    }
    return out;
  }

  /** GET JSON from another site: GM_xmlhttpRequest (Tampermonkey etc.), PDA_httpGet (TornPDA), else fetch. */
  function httpGetJson(url) {
    const parse = (status, text, headers) => {
      let json = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      return { status, json, headers: parseHeaders(headers) };
    };
    /* global GM_xmlhttpRequest, GM, PDA_httpGet */
    const gmXhr = typeof GM_xmlhttpRequest === 'function' ? GM_xmlhttpRequest
      : typeof GM !== 'undefined' && GM && typeof GM.xmlHttpRequest === 'function' ? GM.xmlHttpRequest : null;
    if (gmXhr) {
      return new Promise((resolve, reject) => gmXhr({
        method: 'GET', url, timeout: 20e3,
        onload: r => resolve(parse(r.status, r.responseText, r.responseHeaders)),
        onerror: () => reject(new Error('network error')),
        ontimeout: () => reject(new Error('timeout')),
      }));
    }
    const pda = typeof PDA_httpGet === 'function' ? PDA_httpGet : W.PDA_httpGet;
    if (typeof pda === 'function') {
      return Promise.resolve(pda(url)).then(r => parse(r.status, r.responseText, r.responseHeaders));
    }
    return nativeFetch(url).then(async r => {
      const h = {};
      r.headers.forEach((v, k) => { h[k] = v; });
      return { status: r.status, json: await r.json().catch(() => null), headers: h };
    });
  }

  async function ffsFlush() {
    ffsTimer = 0;
    const now = Date.now();
    while (ffsStamps.length && now - ffsStamps[0] >= 60e3) ffsStamps.shift();
    const wait = Math.max(ffsPauseUntil - now, ffsStamps.length >= FFS_PER_MIN ? ffsStamps[0] + 60e3 - now : 0);
    if (wait > 0) { ffsTimer = setTimeout(ffsFlush, wait + 50); return; }
    for (const id of ffsWant) if (!onPage(id)) ffsWant.delete(id);
    const ids = [...ffsWant].slice(0, FFS_BATCH);
    if (!ids.length || !ffsOn() || ffsError) return;
    ids.forEach(id => { ffsWant.delete(id); ffsInflight.add(id); });
    ffsStamps.push(now);
    const requeue = pauseMs => {
      ids.forEach(id => ffsWant.add(id));
      ffsPauseUntil = Math.max(ffsPauseUntil, Date.now() + pauseMs);
    };
    try {
      const { status, json, headers } = await httpGetJson(
        `${FFS_URL}?key=${encodeURIComponent(settings.ffsKey.trim())}&targets=${ids.join(',')}`);
      if (headers['x-ratelimit-remaining'] === '0') {
        let reset = Number(headers['x-ratelimit-reset-timestamp']) || 0;
        if (reset && reset < 1e12) reset *= 1e3;
        ffsPauseUntil = Math.min(Date.now() + 5 * 60e3, Math.max(ffsPauseUntil, reset || Date.now() + 60e3));
      }
      if (Array.isArray(json)) {
        const got = new Set();
        for (const r of json) {
          const pid = r && String(r.player_id);
          if (!pid || !ids.includes(pid)) continue;
          got.add(pid);
          const bs = Number(r.bs_estimate);
          setEntry('f', pid, r.fair_fight == null || !Number.isFinite(bs) || r.bs_estimate == null ? null : {
            bs, h: r.bs_estimate_human || compact(bs), ff: Number(r.fair_fight), u: Number(r.last_updated) || 0,
          });
        }
        for (const id of ids) if (!got.has(id)) setEntry('f', id, null, 'Not returned by FFScouter');
      } else {
        const msg = (json && (json.error && (json.error.error || json.error))) || `HTTP ${status}`;
        if (status === 429 || /rate|limit|too many/i.test(String(msg))) requeue(60e3);
        else if (status >= 500 || !json) requeue(60e3);
        else {
          ffsError = String(msg);
          toast(`FFScouter: ${ffsError}. Check the FFScouter key in ⚙.`);
          refreshUiState();
        }
      }
    } catch (err) {
      console.warn('[TFR] FFScouter request failed:', err);
      requeue(60e3);
    } finally {
      ids.forEach(id => { ffsInflight.delete(id); applyRows(id); });
      if (ffsWant.size && !ffsTimer) ffsTimer = setTimeout(ffsFlush, Math.max(FFS_DEBOUNCE, ffsPauseUntil - Date.now()));
    }
  }

  /* ================= filters ================= */
  const pageType = () => {
    const path = location.pathname.toLowerCase();
    if (/sid=userlist/i.test(location.search)) return 'search';
    if (path.endsWith('/factions.php') && /step=profile/i.test(location.search + location.hash)) return 'faction';
    return null;
  };
  const pageFactionId = () => {
    const m = (location.search + location.hash).match(/[?&#/]ID=(\d+)/i);
    return m ? Number(m[1]) : 0;
  };
  const ownFactionPage = () =>
    pageType() === 'faction' && !!settings.myFactionId && pageFactionId() === Number(settings.myFactionId);

  const bsFilterOn = () => ffsOn() && (settings.filters.minBs > 0 || settings.filters.maxBs > 0);

  /** 'pending' | 'pass' | 'fail' for the FFScouter battle-stat filter. */
  function bsCheck(id) {
    if (!bsFilterOn()) return 'pass';
    const f = fresh(id, 'f');
    if (!f) return ffsError ? (settings.filters.allowUnknownBs ? 'pass' : 'fail') : 'pending';
    if (!f.d) return settings.filters.allowUnknownBs ? 'pass' : 'fail';
    const { minBs, maxBs } = settings.filters;
    return (!minBs || f.d.bs >= minBs) && (!maxBs || f.d.bs <= maxBs) ? 'pass' : 'fail';
  }

  function bsReason(id) {
    const f = fresh(id, 'f');
    if (!f || !f.d) return 'no FFScouter estimate (allow unknown is off)';
    return `battle stats ~${f.d.h} are outside your ${filterSummary(true)} range`;
  }

  /** Profile filters: level, activity, faction. */
  function evaluate(d) {
    const f = settings.filters;
    const days = (Date.now() / 1e3 - d.last) / 86400;
    let why = '';
    if (d.level < f.minLevel || d.level > f.maxLevel) why = `level ${d.level} is outside ${f.minLevel}–${f.maxLevel}`;
    else if (days > f.maxInactiveDays) why = `inactive for ${Math.floor(days)} days`;
    else if (settings.myFactionId && d.facId === Number(settings.myFactionId)) why = 'already in your faction';
    else if (f.excludeFactioned && pageType() === 'search' && d.facId) why = `already in a faction (${d.facName || d.facId})`;
    return { pass: !why, why, days };
  }

  /** Current lifetime counters: from the profile call, or the v2 fallback. undefined = loading, null = n/a. */
  function currentStats(id) {
    const p = fresh(id, 'p');
    if (p && p.d && p.d.xan != null) return { xantaken: p.d.xan, refills: p.d.refills };
    const c = fresh(id, 'c');
    return c ? c.d : undefined;
  }

  /** Averages per day over the window. undefined = still loading, null = unavailable. */
  function averages(id) {
    const now = currentStats(id);
    const h = fresh(id, 'h');
    if (now === undefined || !h) return undefined;
    if (!now || !h.d) return null;
    const days = h.tag || windowDays();
    const delta = k => (now[k] != null && h.d[k] != null ? Math.max(0, now[k] - h.d[k]) : null);
    const dx = delta('xantaken'), dr = delta('refills');
    return {
      dx, dr, days, total: now.xantaken,
      xan: dx == null ? null : dx / days,
      refills: dr == null ? null : dr / days,
    };
  }

  /** 'pass' | 'fail' | 'pending' for the Xanax/refill minimums (strict: unavailable fails). */
  function activityCheck(id) {
    const { minXanPerDay: mx, minRefillsPerDay: mr } = settings.filters;
    if (!mx && !mr) return 'pass';
    const a = averages(id);
    if (a === undefined) return 'pending';
    if (a === null) return 'fail';
    if (mx && !(a.xan != null && a.xan >= mx)) return 'fail';
    if (mr && !(a.refills != null && a.refills >= mr)) return 'fail';
    return 'pass';
  }

  function activityReason(id) {
    const a = averages(id);
    if (!a) return 'Xanax/refill history unavailable from the API';
    const { minXanPerDay: mx, minRefillsPerDay: mr } = settings.filters;
    if (mx && !(a.xan >= mx)) return `${fmtAvg(a.xan)} Xanax/day (last ${a.days} d) is below your ${mx} minimum`;
    return `${fmtAvg(a.refills)} refills/day (last ${a.days} d) is below your ${mr} minimum`;
  }

  /**
   * The single gate used by the row button AND Next ▶: why this player must not be messaged now,
   * or '' if they may. Minimums are strict: still loading or unknown blocks (except "allow unknown" BS).
   */
  function blockReason(id) {
    const sent = contactedAt(id);
    if (sent) return `already messaged ${ago(sent / 1e3)} ago`;
    if (ownFactionPage()) return 'this is your own faction';
    const bs = bsCheck(id);
    if (bs === 'pending') return 'battle stats still loading';
    if (bs === 'fail') return bsReason(id);
    const f = settings.filters;
    const p = fresh(id, 'p'); // read before the key check: cached verdicts still apply when every key has died
    if (!p && !hasKeys()) return f.minXanPerDay || f.minRefillsPerDay ? 'no working API key, so Xanax/refills can\'t be checked' : '';
    if (!p) return 'profile still loading';
    if (!p.d) return 'profile unavailable from the API';
    const ev = evaluate(p.d);
    if (!ev.pass) return ev.why;
    const act = activityCheck(id);
    if (act === 'pending') return 'Xanax/refill history still loading';
    if (act === 'fail') return activityReason(id);
    return '';
  }

  /* ================= formatting ================= */
  function compact(n) {
    if (!Number.isFinite(n)) return '?';
    const a = Math.abs(n);
    for (const [v, s] of [[1e12, 't'], [1e9, 'b'], [1e6, 'm'], [1e3, 'k']]) {
      if (a >= v) {
        const x = n / v;
        return (x >= 100 ? Math.round(x) : +x.toFixed(x >= 10 ? 1 : 2)) + s;
      }
    }
    return String(Math.round(n));
  }

  /** "500m", "1.2b", "1,5b", "750k", "2,000,000" -> number (0 if empty or unreadable). */
  function parseAmount(v) {
    const m = String(v || '').trim().toLowerCase()
      .replace(/,(?!\d{3}(?:\D|$))/g, '.') // a comma is a decimal point unless 3 digits follow ("2,000,000")
      .replace(/[,_\s]/g, '').match(/^(\d+(?:\.\d+)?)([kmbt]?)$/);
    if (!m) return 0;
    return Math.round(parseFloat(m[1]) * { '': 1, k: 1e3, m: 1e6, b: 1e9, t: 1e12 }[m[2]]);
  }

  const fmtAvg = v => (v == null ? '?' : v >= 10 ? String(Math.round(v)) : v.toFixed(1));

  function ago(ts) {
    const s = Math.max(0, Date.now() / 1e3 - ts);
    return s < 3600 ? Math.floor(s / 60) + 'm' : s < 86400 ? Math.floor(s / 3600) + 'h' : Math.floor(s / 86400) + 'd';
  }

  function filterSummary(bsOnly) {
    const f = settings.filters, out = [];
    if (bsFilterOn()) {
      out.push(f.minBs && f.maxBs ? `BS ${compact(f.minBs)}–${compact(f.maxBs)}`
        : f.minBs ? `BS ≥ ${compact(f.minBs)}` : `BS ≤ ${compact(f.maxBs)}`);
    }
    if (bsOnly) return out.join('');
    if (f.minXanPerDay) out.push(`X ≥ ${f.minXanPerDay}/d`);
    if (f.minRefillsPerDay) out.push(`R ≥ ${f.minRefillsPerDay}/d`);
    return out.join(' · ') || 'No stat filters';
  }

  /* ================= contacted log: id -> timestamp (ms); blocks for recontactDays, kept 90+ days ================= */
  let contactedLog = {};
  const recontactMs = () => Math.max(0, Number(settings.recontactDays) || 0) * 86400e3;

  /** Reload from storage (picks up other tabs) and drop old entries. */
  function loadContacted() {
    const raw = load(LS.contacted, {});
    // Fixed horizon, so shortening the cooldown (even to 0) never deletes history; contactedAt applies the cooldown.
    const now = Date.now(), keep = Math.max(recontactMs(), 90 * 86400e3);
    contactedLog = {};
    for (const [id, t] of Object.entries(raw)) if (now - t < keep) contactedLog[id] = t;
    if (Object.keys(raw).length !== Object.keys(contactedLog).length) save(LS.contacted, contactedLog);
  }

  const contactedAt = id => {
    const t = contactedLog[id];
    return t && Date.now() - t < recontactMs() ? t : 0;
  };

  function markContacted(id) {
    loadContacted(); // merge with writes from other tabs first
    contactedLog[id] = Date.now();
    save(LS.contacted, contactedLog);
    applyRows(id);
  }

  loadContacted();

  /* ================= rows ================= */
  const xidOf = a => (a.href.match(/XID=(\d+)/i) || [])[1];

  /** Where the button + badge go. Adjust here if Torn's layout changes. */
  function place(row, nameLink, wrap) {
    nameLink.after(wrap);
  }

  function processLink(link) {
    const id = xidOf(link);
    if (!id || link.closest(EXCLUDE_SEL)) return;
    const row = link.closest('li, tr');
    if (!row) return;
    if (row.dataset.tfr === id && row.querySelector('.tfr-wrap')) return; // already done (fast path)
    const ids = new Set([...row.querySelectorAll('a[href*="XID="]')].map(xidOf));
    if (ids.size !== 1) return; // container of several players, not a player row

    row.querySelector('.tfr-wrap')?.remove(); // row re-used for another player
    row.classList.remove('tfr-dim', 'tfr-hide', 'tfr-done');
    row.dataset.tfr = id;

    const links = [...row.querySelectorAll(`a[href*="XID=${id}"]`)];
    const named = links.find(a => a.dataset.placeholder || a.textContent.trim()) || link;
    row.dataset.tfrName = (named.dataset.placeholder || named.textContent).replace(/\[\d+\]/g, '').trim() || id;

    const wrap = document.createElement('span');
    wrap.className = 'tfr-wrap';
    wrap.innerHTML = '<button type="button" class="tfr-cbtn"></button><span class="tfr-badge"></span>';
    place(row, named, wrap);

    applyRow(row);
  }

  /** Draws one row and asks for the next piece of data it needs, cheapest lookups first. */
  function applyRow(row) {
    const badge = row.querySelector('.tfr-badge');
    const btn = row.querySelector('.tfr-cbtn');
    if (!badge || !btn) return;
    const id = row.dataset.tfr;
    const sent = contactedAt(id);
    const sentNote = sent &&
      `Messaged ${ago(sent / 1e3)} ago. Blocked until ${new Date(sent + recontactMs()).toLocaleString()} (Shift+click to override).`;

    row.classList.remove('tfr-dim', 'tfr-hide');
    row.classList.toggle('tfr-done', !!sent);
    btn.textContent = sent ? '✓' : '💬';
    btn.title = sent ? sentNote : `Contact ${row.dataset.tfrName} [${id}]`;
    badge.className = 'tfr-badge';

    const keys = hasKeys();
    // 1. FFScouter: batched and free of Torn calls, so it runs first.
    if (ffsOn()) wantFfs(id);
    const bs = bsCheck(id);
    // 2. Profile, unless battle stats already rule the player out (or they were messaged).
    if (!sent && keys && bs === 'pass') want(id, 'p');
    const p = fresh(id, 'p');
    const ev = p && p.d ? evaluate(p.d) : null;
    // 3. Xanax/refill history, only for players who pass everything else.
    const histWanted = !sent && keys && bs === 'pass' && ev && ev.pass;
    if (histWanted) {
      if (p.d.xan == null) want(id, 'c');
      want(id, 'h');
    }
    const a = averages(id);
    const act = activityCheck(id);
    const pass = !sent && bs !== 'fail' && !(ev && !ev.pass) && act !== 'fail';

    const f = fresh(id, 'f');
    const parts = [];
    if (p && p.d) {
      parts.push(ago(p.d.last), 'L' + p.d.level);
      if (p.d.facId && pageType() === 'search') parts.push('Factioned');
    } else if (p) parts.push('?');
    else if (!sent && keys && bs === 'pass') parts.push('…');
    if (ffsOn()) parts.push(f ? (f.d ? 'BS ' + f.d.h : 'BS ?') : ffsError ? 'BS ?' : 'BS …');
    if (a) parts.push(`X ${fmtAvg(a.xan)}/d`, `R ${fmtAvg(a.refills)}/d`);
    else if (a === null) parts.push('X ?');
    else if (histWanted) parts.push('X …');
    badge.textContent = parts.join(' · ');

    if (!pass) badge.classList.add('tfr-bad');
    else if (ev && ev.days < 1 && bs === 'pass' && act === 'pass') badge.classList.add('tfr-good');
    else if (ev) badge.classList.add('tfr-ok');

    const reason = !sent && blockReason(id);
    const d = p && p.d;
    badge.title = [
      d && `${d.name} [${id}]`,
      d && `Level ${d.level} · ${d.age} days old`,
      d && `Last action: ${d.lastRel}`,
      d && d.status && `Status: ${d.status}`,
      d && `Faction: ${d.facName ? d.facName + (d.facDays != null ? ` (${d.facDays} days)` : '') : 'none'}`,
      p && !d && `Profile unavailable: ${p.err}`,
      f && (f.d
        ? `Battle stats (FFScouter): ~${f.d.h} · fair fight ${Number.isFinite(f.d.ff) ? f.d.ff.toFixed(2) : '?'}${f.d.u ? ` · updated ${ago(f.d.u)} ago` : ''}`
        : 'Battle stats: no FFScouter estimate'),
      ffsError && `FFScouter error: ${ffsError}`,
      a && `Last ${a.days} days: ${a.dx ?? '?'} Xanax (${fmtAvg(a.xan)}/day), ${a.dr ?? '?'} refills (${fmtAvg(a.refills)}/day)`,
      a && a.total != null && `Xanax taken, all time: ${a.total.toLocaleString()}`,
      a === null && 'Xanax/refill history unavailable',
      reason && `Not eligible: ${reason}`,
      sentNote,
    ].filter(Boolean).join('\n');

    const mode = settings.filters.mode;
    if (!pass && mode !== 'off') row.classList.add(mode === 'hide' ? 'tfr-hide' : 'tfr-dim');
  }

  const applyRows = id => document.querySelectorAll(`[data-tfr="${id}"]`).forEach(applyRow);
  const refreshAll = () => document.querySelectorAll('[data-tfr]').forEach(applyRow);

  function removeAll() {
    document.querySelectorAll('.tfr-wrap').forEach(w => w.remove());
    document.querySelectorAll('[data-tfr]').forEach(r => {
      delete r.dataset.tfr;
      delete r.dataset.tfrName;
      r.classList.remove('tfr-dim', 'tfr-hide', 'tfr-done');
    });
  }

  /* ================= contact ================= */
  const fill = (text, vars) =>
    text.replace(/\{(\w+)\}/g, (m, k) => (vars[k] != null && vars[k] !== '' ? String(vars[k]) : m));

  function legacyCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { /* ignore */ }
    ta.remove();
    return ok;
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(() => true, () => legacyCopy(text));
    }
    return Promise.resolve(legacyCopy(text));
  }

  /** One click = one player: copy the filled template and open mail compose or chat. */
  function contact(row, force = false) {
    const id = row.dataset.tfr;
    const d = fresh(id, 'p')?.d;
    const name = (d && d.name) || row.dataset.tfrName || id;
    loadContacted();
    const reason = blockReason(id);
    if (reason && !force) {
      applyRows(id);
      return toast(`${name}: ${reason}. Skipped (Shift+click to override).`);
    }
    const tpl = settings.templates[settings.activeTemplate] || settings.templates[0];
    const chat = settings.contactMode === 'chat';
    const f = fresh(id, 'f')?.d;
    const a = averages(id);

    // Both start synchronously, inside the click, so the browser allows them.
    const copied = copyText(fill(tpl.text, {
      ...settings.vars, name, id, level: d && d.level, faction: d && d.facName,
      bs: f ? f.h : '', xan: a && a.xan != null ? fmtAvg(a.xan) : '', refills: a && a.refills != null ? fmtAvg(a.refills) : '',
    }));
    const opened = chat
      ? openChat(id)
      : window.open(`/messages.php#/p=compose&XID=${id}`, '_blank')
        ? Promise.resolve()
        : Promise.reject(new Error('Pop-up blocked: allow pop-ups for torn.com.'));

    Promise.all([copied, opened]).then(([ok]) => {
      markContacted(id);
      toast(`${chat ? 'Chat' : 'Compose'} opened for ${name}. ` +
        (ok ? 'Message copied: paste and send.' : 'Copy failed: type your message.'));
    }, err => toast(err.message));
  }

  function eligible(row) {
    return !!row.querySelector('.tfr-cbtn') && row.offsetParent !== null && !blockReason(row.dataset.tfr);
  }

  function score(id) {
    if (settings.sortBy === 'bs') return fresh(id, 'f')?.d?.bs ?? -1;
    if (settings.sortBy === 'xan') { const a = averages(id); return a && a.xan != null ? a.xan : -1; }
    return 0; // page order
  }

  /** Best first (by the "Next picks" setting) among eligible rows; page order on ties / unknown. */
  function nextCandidate() {
    const rows = [...document.querySelectorAll('[data-tfr]')].filter(eligible);
    if (!rows.length) return toast('No more eligible candidates on this page (some may still be loading).');
    const row = rows.reduce((best, r) => (score(r.dataset.tfr) > score(best.dataset.tfr) ? r : best));
    row.scrollIntoView({ block: 'center', behavior: 'smooth' });
    contact(row);
  }

  /* ================= page detection + DOM watching ================= */
  const enabled = () => { const t = pageType(); return !!t && !!settings.pages[t] && !ownFactionPage(); };

  let isOn = false, raf = 0, fullScan = false, autoTested = false;
  const pendingNodes = new Set();

  function schedule(node) {
    if (!isOn) return;
    if (node) pendingNodes.add(node); else fullScan = true;
    if (!raf) raf = requestAnimationFrame(flush);
  }

  function flush() {
    raf = 0;
    const scope = document.querySelector('#mainContainer') || document.body;
    const nodes = fullScan ? [scope] : [...pendingNodes];
    pendingNodes.clear();
    fullScan = false;
    for (const n of nodes) {
      if (!n.isConnected) continue;
      const root = n.contains(scope) ? scope : scope.contains(n) ? n : null;
      if (!root) continue;
      if (root.matches(LINK_SEL)) processLink(root);
      else root.querySelectorAll(LINK_SEL).forEach(processLink);
    }
  }

  let ui;
  function onRoute() {
    if (ui) ui.hidden = !pageType() || ownFactionPage();
    const was = isOn;
    isOn = enabled();
    if (!isOn && was) removeAll();
    else if (isOn && !was) {
      schedule();
      // Learn the owner of keys that were never tested, once per page load.
      if (!autoTested && pool.some(k => !k.ownerId && !kstate(k).dead)) { autoTested = true; testKeys(true); }
    }
  }

  /* ================= UI: toolbar + settings ================= */
  const CSS = `
    .tfr-wrap{display:inline-flex;align-items:center;gap:4px;margin-left:4px;vertical-align:middle;white-space:nowrap;font:10px/1.3 Arial,sans-serif}
    .tfr-cbtn{all:unset;box-sizing:border-box;width:22px;height:20px;display:inline-flex;align-items:center;justify-content:center;
      background:#6a1b9a;color:#fff;border-radius:4px;cursor:pointer;font-size:12px}
    .tfr-cbtn:hover{background:#8e24aa}
    .tfr-done .tfr-cbtn{background:#2e7d32}
    .tfr-badge{padding:1px 4px;border-radius:3px;background:#616161;color:#fff;cursor:help}
    .tfr-badge:empty{display:none}
    .tfr-badge.tfr-good{background:#2e7d32}.tfr-badge.tfr-ok{background:#a67c00}.tfr-badge.tfr-bad{background:#c62828}
    .tfr-dim{opacity:.35}.tfr-hide{display:none!important}
    .tfr-ui[hidden],.tfr-panel[hidden],.tfr-toast[hidden]{display:none!important}
    .tfr-ui{position:fixed;right:12px;bottom:104px;z-index:2147483646;font:12px/1.4 Arial,sans-serif;color:#ddd}
    .tfr-ui button,.tfr-ui select,.tfr-ui input,.tfr-ui textarea{font:inherit;color:#eee;background:#333;border:1px solid #555;border-radius:4px;padding:3px 6px;box-sizing:border-box}
    .tfr-ui button{cursor:pointer}.tfr-ui button:hover{background:#444}
    .tfr-bar{display:flex;gap:4px;justify-content:flex-end;align-items:center}
    .tfr-bar select{max-width:130px}
    .tfr-min{background:#333;border:1px solid #555;border-radius:4px;padding:3px 6px;white-space:nowrap}
    .tfr-min.tfr-warn{background:#c62828;border-color:#c62828;color:#fff}
    .tfr-bar [data-act=next],.tfr-primary{background:#6a1b9a!important;border-color:#6a1b9a!important}
    .tfr-panel{position:absolute;right:0;bottom:34px;width:min(360px,calc(100vw - 24px));max-height:72vh;overflow:auto;
      background:#1e1e1e;border:1px solid #444;border-radius:8px;padding:10px;box-shadow:0 6px 24px rgba(0,0,0,.5)}
    .tfr-panel h3{margin:0 0 8px;font-size:14px;color:#fff}
    .tfr-panel fieldset{border:1px solid #3a3a3a;border-radius:6px;margin:8px 0;padding:6px 8px}
    .tfr-panel legend{padding:0 4px;color:#b9a}
    .tfr-panel label{display:block;margin:4px 0}
    .tfr-panel input:not([type=checkbox]):not([type=radio]),.tfr-panel textarea,.tfr-panel select{width:100%;margin-top:2px}
    .tfr-panel input[type=number],.tfr-panel input.tfr-short{width:90px!important;margin-left:6px}
    .tfr-panel textarea{resize:vertical}
    .tfr-panel small{color:#999;display:block}
    .tfr-secret{-webkit-text-security:disc}
    .tfr-keys{font:11px/1.5 monospace;color:#bbb;margin:4px 0;white-space:pre-wrap;word-break:break-all}
    .tfr-keys .tfr-dead{color:#ef5350}.tfr-keys .tfr-cool{color:#ffb300}
    .tfr-row{display:flex;gap:4px;align-items:center}
    .tfr-row select{flex:1}
    .tfr-actions{margin-top:8px}.tfr-row > span:empty{flex:1}
    .tfr-toast{position:fixed;bottom:150px;left:50%;transform:translateX(-50%);max-width:90vw;background:#2a1533;color:#fff;
      padding:8px 14px;border-radius:6px;z-index:2147483647;font:13px Arial,sans-serif;box-shadow:0 2px 10px rgba(0,0,0,.4)}`;

  const UI_HTML = `
    <div class="tfr-ui" hidden>
      <div class="tfr-bar">
        <button type="button" data-act="next" title="Contact the best eligible candidate on this page">Next ▶</button>
        <span class="tfr-min" data-role="keys"></span>
        <span class="tfr-min" data-role="filters" title="Stat filters in force (change in ⚙)"></span>
        <select data-role="tpl" title="Message template"></select>
        <button type="button" data-act="toggle" title="Faction Recruiter settings">⚙</button>
      </div>
      <form class="tfr-panel" hidden novalidate>
        <h3>Faction Recruiter settings</h3>
        <fieldset><legend>Torn API keys</legend>
          <label>One key per line, optionally followed by a name
            <textarea name="apiKeys" rows="4" class="tfr-secret" autocomplete="off" spellcheck="false" placeholder="AbCd1234EfGh5678 Bob"></textarea></label>
          <label><input type="checkbox" name="showKeys"> Show keys</label>
          <label>Max calls/min per key owner<input name="perOwnerLimit" type="number" min="1" max="100"></label>
          <small>Public access is enough. Torn allows 100 calls/min per player across all of that player's keys,
            so two keys from the same player don't add speed. Ask key owners first and tell them what the key is used for.</small>
          <div class="tfr-keys" data-role="key-status"></div>
          <div class="tfr-row"><span></span><button type="button" data-act="test-keys" title="Saves the key list and looks up each key's owner">Save &amp; test keys</button></div>
        </fieldset>
        <fieldset><legend>FFScouter (battle stats)</legend>
          <label>FFScouter key<input name="ffsKey" type="password" autocomplete="off" spellcheck="false"></label>
          <small>Your Torn key registered at ffscouter.com. Leave empty to turn battle stats off.</small>
        </fieldset>
        <fieldset><legend>Your faction</legend>
          <label>My faction ID<input name="myFactionId" type="number" min="0"></label>
          <small>Filled in from your first key. Your members are skipped and your own faction page shows no buttons.</small>
        </fieldset>
        <fieldset><legend>Contact via</legend>
          <label><input type="radio" name="contactMode" value="mail"> Mail compose (new tab)</label>
          <label><input type="radio" name="contactMode" value="chat"> Chat (open any DM once to teach it)</label>
        </fieldset>
        <fieldset><legend>Filters</legend>
          <label>Min level<input name="minLevel" type="number" min="1" max="100"></label>
          <label>Max level<input name="maxLevel" type="number" min="1" max="100"></label>
          <label>Max inactive days<input name="maxInactiveDays" type="number" min="0" step="any"></label>
          <label><input type="checkbox" name="excludeFactioned"> Exclude players already in a faction (Advanced Search only)</label>
          <label>Min battle stats<input name="minBs" class="tfr-short" placeholder="e.g. 500m"></label>
          <label>Max battle stats<input name="maxBs" class="tfr-short" placeholder="e.g. 5b"></label>
          <label><input type="checkbox" name="allowUnknownBs"> Allow players with no FFScouter estimate</label>
          <small>FFScouter estimated total stats; k, m, b, t accepted. Empty or 0 = off.</small>
          <label>Activity window (days)<input name="windowDays" type="number" min="1" max="90"></label>
          <label>Min Xanax per day<input name="minXanPerDay" type="number" min="0" step="any"></label>
          <label>Min energy refills per day<input name="minRefillsPerDay" type="number" min="0" step="any"></label>
          <small>Averages over the window, looked up only for players who pass the other filters. 0 = off.
            With a minimum set, players whose history can't be read are filtered out.</small>
          <label>Non-matching rows
            <select name="filterMode"><option value="dim">Dim</option><option value="hide">Hide</option><option value="off">Show normally</option></select></label>
          <label>Next ▶ picks
            <select name="sortBy"><option value="bs">Highest battle stats</option><option value="xan">Most Xanax per day</option><option value="page">Page order</option></select></label>
        </fieldset>
        <fieldset><legend>Message templates</legend>
          <div class="tfr-row">
            <select name="tplSel"></select>
            <button type="button" data-act="tpl-add" title="New template">+</button>
            <button type="button" data-act="tpl-del" title="Delete template">−</button>
          </div>
          <input name="tplName" placeholder="Template name">
          <textarea name="tplText" rows="4"></textarea>
          <small>Placeholders: {name} {id} {level} {bs} {xan} {refills} {faction} {myfaction} {perks}</small>
          <label>My faction name<input name="myfaction"></label>
          <label>Perks<input name="perks" placeholder="e.g. Free Xanax, 10% bank interest, chain bonuses"></label>
        </fieldset>
        <fieldset><legend>Contacted players</legend>
          <label>Don't re-message for (days)<input name="recontactDays" type="number" min="0" step="any"></label>
          <div class="tfr-row"><small data-role="contacted-count"></small><span></span>
            <button type="button" data-act="clear-contacted">Clear list</button></div>
        </fieldset>
        <fieldset><legend>Show buttons on</legend>
          <label><input type="checkbox" name="pg_search"> Advanced Search</label>
          <label><input type="checkbox" name="pg_faction"> Faction profiles</label>
        </fieldset>
        <div class="tfr-row tfr-actions">
          <button type="button" data-act="clear-cache" title="Also re-enables keys disabled after errors">Clear API cache</button><span></span>
          <button type="button" data-act="toggle">Cancel</button>
          <button type="submit" class="tfr-primary">Save</button>
        </div>
      </form>
    </div>`;

  let refreshUiState = () => {}; // set once the toolbar exists

  function parseKeys(text) {
    const prev = new Map(settings.keys.map(k => [k.key, k]));
    const out = [], seen = new Set();
    for (const line of String(text).split(/\r?\n/)) {
      const m = line.match(/(?:^|[^A-Za-z0-9])([A-Za-z0-9]{16})(?![A-Za-z0-9])/);
      if (!m || seen.has(m[1])) continue;
      seen.add(m[1]);
      const label = line.replace(m[1], '').replace(/^[\s:|,;-]+|[\s:|,;-]+$/g, '').trim();
      out.push({ ...prev.get(m[1]), key: m[1], label });
    }
    return out;
  }
  const keysToText = keys => keys.map(k => (k.label ? `${k.key} ${k.label}` : k.key)).join('\n');

  function buildUi() {
    const tpl = document.createElement('template');
    tpl.innerHTML = UI_HTML.trim();
    const root = tpl.content.firstElementChild;
    const form = root.querySelector('form');
    const f = form.elements;
    const barSelect = root.querySelector('[data-role=tpl]');
    const keysBadge = root.querySelector('[data-role=keys]');
    const filtersBadge = root.querySelector('[data-role=filters]');
    const keyList = root.querySelector('[data-role=key-status]');
    let draft = [], draftIdx = 0, statusTimer = 0;

    const options = (list, selected) =>
      list.map((t, i) => new Option(t.name || 'Untitled', i, false, i === selected));

    function renderKeyStatus() {
      const now = Date.now();
      if (!pool.length) { keyList.textContent = 'No keys yet.'; return; }
      keyList.replaceChildren(...pool.map(k => {
        const s = kstate(k);
        const line = document.createElement('div');
        const who = k.ownerName ? `${k.ownerName} [${k.ownerId}]` : 'owner not checked';
        const state = s.dead ? `dead: ${s.dead}` : s.coolUntil > now ? `resting ${Math.ceil((s.coolUntil - now) / 1e3)}s` : 'ok';
        line.className = s.dead ? 'tfr-dead' : s.coolUntil > now || k.access ? 'tfr-cool' : '';
        line.textContent = `${mask(k.key)}${k.label ? ' · ' + k.label : ''} · ${who} · ${state} · ` +
          `${stampsOf(ownerOf(k), now).length}/${perOwnerLimit()} this min` +
          (k.access ? ` · ⚠ ${k.access}: ask for a Public key` : '');
        return line;
      }));
    }

    const refreshBar = () => {
      barSelect.replaceChildren(...options(settings.templates, settings.activeTemplate));
      const owners = liveOwners();
      keysBadge.textContent = owners ? `${owners} key owner${owners > 1 ? 's' : ''} · ~${owners * perOwnerLimit()}/min` : 'No API key';
      keysBadge.title = owners
        ? `${liveKeys().length} working key(s) from ${owners} player(s), up to ${perOwnerLimit()} calls/min each`
        : 'Add a Torn API key in ⚙';
      keysBadge.classList.toggle('tfr-warn', !owners);
      filtersBadge.textContent = ffsError ? 'FFScouter error' : filterSummary();
      filtersBadge.title = ffsError ? `FFScouter: ${ffsError}` : 'Stat filters in force (change in ⚙)';
      filtersBadge.classList.toggle('tfr-warn', !!ffsError);
      if (!form.hidden) renderKeyStatus();
    };
    refreshUiState = refreshBar;

    const renderTplEditor = () => {
      f.tplSel.replaceChildren(...options(draft, draftIdx));
      f.tplName.value = draft[draftIdx].name;
      f.tplText.value = draft[draftIdx].text;
    };
    const commitTpl = () => {
      draft[draftIdx] = { name: f.tplName.value.trim() || 'Untitled', text: f.tplText.value };
    };

    function closePanel() {
      form.hidden = true;
      clearInterval(statusTimer);
    }

    function openPanel() {
      const s = settings, fl = s.filters;
      f.apiKeys.value = keysToText(s.keys);
      f.showKeys.checked = false;
      f.apiKeys.classList.add('tfr-secret');
      f.perOwnerLimit.value = perOwnerLimit();
      f.ffsKey.value = s.ffsKey;
      f.myFactionId.value = s.myFactionId || '';
      f.contactMode.value = s.contactMode;
      f.minLevel.value = fl.minLevel;
      f.maxLevel.value = fl.maxLevel;
      f.maxInactiveDays.value = fl.maxInactiveDays;
      f.excludeFactioned.checked = fl.excludeFactioned;
      f.minBs.value = fl.minBs ? compact(fl.minBs) : '';
      f.maxBs.value = fl.maxBs ? compact(fl.maxBs) : '';
      f.allowUnknownBs.checked = fl.allowUnknownBs;
      f.windowDays.value = windowDays();
      f.minXanPerDay.value = fl.minXanPerDay;
      f.minRefillsPerDay.value = fl.minRefillsPerDay;
      f.filterMode.value = fl.mode;
      f.sortBy.value = s.sortBy;
      f.recontactDays.value = s.recontactDays;
      showContactedCount();
      f.myfaction.value = s.vars.myfaction;
      f.perks.value = s.vars.perks;
      f.pg_search.checked = s.pages.search;
      f.pg_faction.checked = s.pages.faction;
      draft = s.templates.map(t => ({ ...t }));
      draftIdx = Math.min(s.activeTemplate, draft.length - 1);
      renderTplEditor();
      form.hidden = false;
      renderKeyStatus();
      clearInterval(statusTimer);
      statusTimer = setInterval(renderKeyStatus, 1000);
    }

    const num = (v, fallback) => (Number.isFinite(parseFloat(v)) ? parseFloat(v) : fallback);
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

    function showContactedCount() {
      loadContacted();
      root.querySelector('[data-role=contacted-count]').textContent =
        `${Object.keys(contactedLog).filter(contactedAt).length} player(s) on cooldown`;
    }

    /** Applies a new key list: new keys start fresh, removed keys are forgotten. */
    function applyKeys(keys) {
      settings.keys = keys;
      buildPool();
      save(LS.settings, settings);
    }

    const actions = {
      next: nextCandidate,
      toggle: () => (form.hidden ? openPanel() : closePanel()),
      'test-keys': async () => {
        applyKeys(parseKeys(f.apiKeys.value));
        f.apiKeys.value = keysToText(settings.keys);
        if (!pool.length) return toast('Paste at least one API key first.');
        toast(`Testing ${pool.length} key(s)…`);
        const r = await testKeys(false);
        if (!r) return;
        if (!f.myFactionId.value && settings.myFactionId) f.myFactionId.value = settings.myFactionId;
        renderKeyStatus();
        const wide = pool.filter(k => k.access).map(k => k.label || mask(k.key));
        toast(`Keys tested: ${r.ok} working, ${r.bad} with problems.` +
          (wide.length ? ` Above Public access: ${wide.join(', ')}. Ask the owner for a Public key.` : ''));
      },
      'tpl-add': () => {
        commitTpl();
        draft.push({ name: 'New template', text: '' });
        draftIdx = draft.length - 1;
        renderTplEditor();
        f.tplText.focus();
      },
      'tpl-del': () => {
        if (draft.length < 2) return toast('Keep at least one template.');
        draft.splice(draftIdx, 1);
        draftIdx = Math.max(0, draftIdx - 1);
        renderTplEditor();
      },
      'clear-cache': () => {
        clearCaches();
        keyState.clear();
        ffsError = '';
        pauseUntil = 0;
        ffsPauseUntil = 0;
        refreshUiState();
        refreshAll();
        toast('API cache cleared, key errors reset.');
      },
      'clear-contacted': () => {
        const n = Object.keys(contactedLog).length;
        if (!n || !confirm(`Forget all ${n} contacted player(s)? They can be messaged again.`)) return;
        contactedLog = {};
        save(LS.contacted, contactedLog);
        showContactedCount();
        refreshAll();
      },
    };

    root.addEventListener('click', e => {
      const el = e.target.closest('[data-act]');
      if (!el || !actions[el.dataset.act]) return;
      e.preventDefault();
      actions[el.dataset.act]();
    });

    f.showKeys.addEventListener('change', () => f.apiKeys.classList.toggle('tfr-secret', !f.showKeys.checked));
    f.tplSel.addEventListener('change', () => { commitTpl(); draftIdx = +f.tplSel.value; renderTplEditor(); });

    barSelect.addEventListener('change', () => {
      settings.activeTemplate = +barSelect.value;
      save(LS.settings, settings);
    });

    form.addEventListener('submit', e => {
      e.preventDefault();
      commitTpl();
      const oldFfs = settings.ffsKey;
      const keys = parseKeys(f.apiKeys.value);
      settings = {
        ...settings, // keeps pdaMeta
        keys,
        perOwnerLimit: clamp(Math.round(num(f.perOwnerLimit.value, 60)), 1, 100),
        ffsKey: f.ffsKey.value.trim(),
        myFactionId: Math.max(0, Math.round(num(f.myFactionId.value, 0))),
        contactMode: f.contactMode.value === 'chat' ? 'chat' : 'mail',
        pages: { search: f.pg_search.checked, faction: f.pg_faction.checked },
        filters: {
          minLevel: num(f.minLevel.value, 1),
          maxLevel: num(f.maxLevel.value, 100),
          maxInactiveDays: num(f.maxInactiveDays.value, 3),
          excludeFactioned: f.excludeFactioned.checked,
          minBs: parseAmount(f.minBs.value),
          maxBs: parseAmount(f.maxBs.value),
          allowUnknownBs: f.allowUnknownBs.checked,
          windowDays: clamp(Math.round(num(f.windowDays.value, 7)), 1, 90),
          minXanPerDay: Math.max(0, num(f.minXanPerDay.value, 0)),
          minRefillsPerDay: Math.max(0, num(f.minRefillsPerDay.value, 0)),
          mode: f.filterMode.value,
        },
        sortBy: ['bs', 'xan', 'page'].includes(f.sortBy.value) ? f.sortBy.value : 'bs',
        recontactDays: num(f.recontactDays.value, 3),
        vars: { myfaction: f.myfaction.value.trim(), perks: f.perks.value.trim() },
        templates: draft,
        activeTemplate: draftIdx,
      };
      const saved = save(LS.settings, settings);
      buildPool();
      if (settings.ffsKey !== oldFfs) ffsError = '';
      loadContacted(); // cooldown length may have changed
      closePanel();
      refreshBar();
      onRoute();
      refreshAll();
      schedule();
      if (saved) toast('Settings saved.');
      if (pool.some(k => !k.ownerId && !kstate(k).dead)) testKeys(true);
    });

    refreshBar();
    return root;
  }

  /* ================= boot ================= */
  // Self-check of the pure parsers: a failure shows as "Assertion failed" in the console.
  console.assert(swapId('{"action":"open","type":"dm","id":1}', 7) === '{"action":"open","type":"dm","id":7}', '[TFR] swapId (JSON)');
  console.assert(swapId('42["x",{"type":"dm","id":1,"action":"open"}]', 7) === '42["x",{"type":"dm","id":7,"action":"open"}]', '[TFR] swapId (text)');
  console.assert(parseAmount('1,5b') === 1.5e9 && parseAmount('2,000,000') === 2e6 && parseAmount('750K') === 75e4, '[TFR] parseAmount');

  function init() {
    const style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);

    ui = buildUi();
    document.body.appendChild(ui);

    // One delegated listener for every row button; capture so Torn's row handlers don't also fire.
    document.addEventListener('click', e => {
      const btn = e.target instanceof Element && e.target.closest('.tfr-cbtn');
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      const row = btn.closest('[data-tfr]');
      if (row) contact(row, e.shiftKey);
    }, true);

    // Keep the contacted list in sync when another Torn tab messages someone.
    window.addEventListener('storage', e => {
      if (e.key !== LS.contacted) return;
      loadContacted();
      refreshAll();
    });

    // Expire cooldowns while the page stays open.
    setInterval(() => { loadContacted(); refreshAll(); }, 10 * 60e3);

    new MutationObserver(muts => {
      if (!isOn) return;
      for (const m of muts) {
        if (m.type === 'attributes') schedule(m.target);
        else for (const n of m.addedNodes) if (n.nodeType === 1 && !n.classList.contains('tfr-wrap')) schedule(n);
      }
    }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] });

    const hist = W.history;
    for (const fn of ['pushState', 'replaceState']) {
      try {
        const orig = hist[fn];
        hist[fn] = function () {
          const r = orig.apply(this, arguments);
          queueMicrotask(onRoute);
          return r;
        };
      } catch { /* hashchange/popstate still cover most navigation */ }
    }
    window.addEventListener('hashchange', onRoute);
    window.addEventListener('popstate', onRoute);
    onRoute();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
