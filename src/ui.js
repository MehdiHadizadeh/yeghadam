/*
 * Yeghadam page layer. Runs inside app.snapp.taxi or app.tapsi.cab: as the extension content script (page world) or
 * inside the Android WebView. Needs YeghadamCore (src/core.js) loaded first.
 * Snapp network: POST /api/v3/price with the user's own token, and GET public map tiles from tile.snappmaps.ir.
 * Tapsi network: POST /api/v3.1/ride/preview with the page's own session cookie, and GET the public map tiles named by
 * Tapsi's own map style.
 * It never requests a ride.
 */
(() => {
  'use strict';
  // The Android app hands its bridge key to the page's main frame with this script; calls that change something carry
  // it. Take it off the page right away.
  const KEY = typeof window.__yeghadamKey === 'string' ? window.__yeghadamKey : '';
  try { delete window.__yeghadamKey; } catch (e) {}
  const TAPSI = location.hostname === 'app.tapsi.cab';
  if (window.__YEGHADAM__ || (location.hostname !== 'app.snapp.taxi' && !TAPSI)) return;
  window.__YEGHADAM__ = true;

  const C = window.YeghadamCore;
  const NATIVE = window.YeghadamNative || null;
  // Set by the userscript build: a single page has no way to reach the other service's tab, so the price comparison is off.
  const NO_PEER = window.YeghadamNoPeer === true;
  const NAME = TAPSI ? 'تپسی' : 'اسنپ';
  const PRICE_PATH = TAPSI ? '/api/v3.1/ride/preview' : '/api/v3/price';
  const TILE_URL = 'https://tile.snappmaps.ir/data/v4/';
  // The app version Tapsi sends in its x-agent header (its bundle builds the header the same way). The default is the
  // version this was written against; the page's own analytics requests carry the live one, which replaces it.
  let tapsiVersion = '7.87.1';
  const noteTapsiVersion = (body) => { const m = /"appVersion":"(\d+(?:\.\d+)*)"/.exec(body); if (m) tapsiVersion = m[1]; };
  const tapsiAgent = () => `v2.2|passenger|WEBAPP|${tapsiVersion}||${String(navigator.appVersion || '').split(' ')[0]}`;
  const SETTINGS_KEY = 'yeghadam:settings';
  const ROUTE_KEY = 'yeghadam:route';
  const BUDGETS = [100, 200, 300];
  // The price page also prefetches the delivery tab (category 3). The car route is tracked, and the user picks
  // user pick what to price on it: car (1) or motorbike (2). Never box.
  const CAR = 1, BIKE = 2;
  // Motorbikes are not offered in every city: offer the switch only when the quote for
  // this route lists category 2, and fall back to car otherwise.
  const bikeOffered = () => !!(state.snapp && (state.snapp.categories || []).some((c) => c.id === BIKE));
  const cat = () => (settings.category === BIKE && bikeOffered() ? BIKE : CAR);

  const nativeFetch = window.fetch.bind(window);
  // How many quotes one search may spend. `quick` is for riders who want an answer sooner, or want to spend fewer of
  // their account's quotes; `full` is the default plan. `secs` is the range the panel quotes for one search.
  const DEPTH = {
    quick: { max: 15, both: 5, one: 10, secs: [6, 12], label: 'سریع' },
    full: { max: 25, both: 8, one: 12, secs: [10, 20], label: 'کامل' },
  };
  const depth = () => DEPTH[settings.depth] || DEPTH.full;
  // When a cheaper point is worth a card: every saving, only when it is worth the walk, or only big ones (core WORTH).
  const WORTH_LABEL = { any: 'همه', normal: 'به‌صرفه', strict: 'فقط بزرگ' };
  const WORTH_NOTE = {
    any: 'هر نقطه‌ای که دست‌کم ۱٬۰۰۰ تومان ارزون‌تر باشه.',
    normal: 'دست‌کم ۵٪ کرایه، و برای هر دقیقه پیاده‌روی دست‌کم ۱٬۵۰۰ تومان.',
    strict: 'دست‌کم ۱۰٪ کرایه، و برای هر دقیقه پیاده‌روی دست‌کم ۳٬۰۰۰ تومان.',
  };
  const worthRule = () => C.WORTH[settings.worth] === undefined ? C.WORTH.normal : C.WORTH[settings.worth];
  const defaults = { budgets: { origin: 200, dest: 200 }, category: CAR, services: {}, seenGuide: false, peer: null, auto: false, depth: 'full', worth: 'normal' };
  // Settings the Android app keeps for both services (see pullShared), each with how it is written as a short string.
  const flag = { get: (v) => v === '1', put: (v) => (v ? '1' : '') };
  const SHARED = {
    seenIntro: flag, seenGuide: flag, auto: flag,
    peer: { get: (v) => v, put: (v) => v || '' },
    depth: { get: (v) => v, put: (v) => v || '' },
    worth: { get: (v) => v, put: (v) => v || '' },
    budgets: { // "origin:dest" in meters, e.g. "100:300"
      get: (v) => { const m = /^(\d+):(\d+)$/.exec(v); return m ? { origin: +m[1], dest: +m[2] } : undefined; },
      put: (b) => (b ? b.origin + ':' + b.dest : ''),
    },
  };
  let settings = Object.assign({}, defaults, safeJSON(lsGet(SETTINGS_KEY)) || {});
  pullShared();
  if (NATIVE && NATIVE.getFlag) pushShared(); // an install that only had local values hands them to the app
  // Anything stored, here or in the app, that this version does not know falls back to the default.
  function checkSettings() {
    if (settings.category !== CAR && settings.category !== BIKE) settings.category = CAR;
    if (!DEPTH[settings.depth]) settings.depth = 'full';
    if (!WORTH_LABEL[settings.worth]) settings.worth = 'normal';
    settings.auto = settings.auto === true;
    if (!settings.services || typeof settings.services !== 'object') settings.services = {};
    settings.budgets = C.normalizeBudgets(settings, BUDGETS);
    if (settings.peer !== 'on' && settings.peer !== 'off') settings.peer = null; // asked once, then remembered
  }

  const state = {
    route: TAPSI ? null : carRoute(safeJSON(ssGet(ROUTE_KEY))), // { points, category, t }
    snapp: null,        // the service's own latest quote for state.route: { prices, names }
    map: null,
    running: false,
    cancel: false,
    result: null,       // YeghadamCore.search result
    resultKey: '',      // route the result belongs to
    selected: null,     // candidate highlighted on the map
    error: null,
    sheet: false,
    setup: true,        // show the walking-distance chips in the sheet
    prefs: false,       // the settings view replaces the panel body
    probe: null,        // long-press quote: { kind, lat, lng, walk, dir, prices, base, approx }
    apply: null,        // { steps: [{ kind, c }], i, phase: 'fly'|'confirm'|'manual' }
    applied: null,
    toast: null,
  };

  // First run: what the app does, then the notice that it is unofficial, accepted before anything else runs.
  // NOTICE_V goes up only when the notice says something new (risk, data, what the app does). On Android the
  // acceptance is also kept by the app, so it survives Snapp clearing the page's storage at logout.
  const NOTICE_V = 1, CONSENT_KEY = 'yeghadam:consent';
  function consentVersion() {
    let v = 0;
    try { if (NATIVE && NATIVE.consentVersion) v = +NATIVE.consentVersion() || 0; } catch (e) {}
    const local = safeJSON(lsGet(CONSENT_KEY));
    return Math.max(v, (local && +local.v) || 0);
  }
  // 0: intro, 1: notice, null: done.
  state.intro = consentVersion() >= NOTICE_V ? null : settings.seenIntro ? 1 : 0;
  state.fromIntro = state.intro === 0;
  const introOpen = (open) => { try { if (NATIVE && NATIVE.introOpen) NATIVE.introOpen(KEY, open); } catch (e) {} };

  function carRoute(r) { return r && Array.isArray(r.points) && r.category === CAR ? r : null; }
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function ssGet(k) { try { return sessionStorage.getItem(k); } catch (e) { return null; } }
  function safeJSON(s) { try { return JSON.parse(s); } catch (e) { return null; } }
  // The first-run intro, the guide, the answer about the other service's price and the settings belong to the rider,
  // not to one service: on Android the app keeps them, so Snapp and Tapsi share them. Elsewhere each site keeps its own.
  function pullShared() {
    if (NATIVE && NATIVE.getFlag) {
      for (const k of Object.keys(SHARED)) {
        let v = '';
        try { v = String(NATIVE.getFlag(k) || ''); } catch (e) {}
        if (v === '') continue; // nothing stored in the app yet: keep what this site had
        const val = SHARED[k].get(v);
        if (val !== undefined) settings[k] = val;
      }
    }
    checkSettings();
  }
  function pushShared() {
    if (!NATIVE || !NATIVE.setFlag) return;
    for (const k of Object.keys(SHARED)) {
      try { NATIVE.setFlag(KEY, k, SHARED[k].put(settings[k])); } catch (e) {}
    }
  }
  function saveSettings() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (e) {}
    pushShared();
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const routeKey = (r) => (r ? r.points.map((p) => (+p.lat).toFixed(5) + ',' + (+p.lng).toFixed(5)).join(';') + '|' + r.category : '');

  /* ---------------- watch Snapp's own price requests ---------------- */
  const isPriceUrl = (url) => url.includes(PRICE_PATH) && !url.includes('/transparency');
  function onSnappRequest(bodyText) {
    try {
      const b = JSON.parse(bodyText);
      if (TAPSI) {
        if (!b.origin || !Array.isArray(b.destinations) || !b.destinations.length) return null;
        const ll = (p) => ({ lat: +p.latitude, lng: +p.longitude });
        return { points: [ll(b.origin)].concat(b.destinations.map(ll)), category: CAR, t: Date.now() };
      }
      if (!Array.isArray(b.points) || b.points.length < 2) return null;
      const cats = Array.isArray(b.categories) ? b.categories.map(Number) : [CAR];
      if (!cats.includes(CAR)) return null; // delivery and motorbike quotes do not change the car route
      return { points: b.points.map((p) => ({ lat: +p.lat, lng: +p.lng })), category: CAR, t: Date.now() };
    } catch (e) { return null; }
  }
  function onSnappResponse(route, json) {
    if (!route) return;
    if (TAPSI) {
      setTimeout(() => onRoute(route, json && json.data ? C.parseTapsiPrices(json, CAR) : null), 0);
      return;
    }
    const services = json && json.data && json.data.services;
    if (Array.isArray(services)) json.data.services = services.filter((s) => s.category_id == null || s.category_id === CAR);
    setTimeout(() => onRoute(route, json ? C.parsePrices(json) : null), 0);
  }
  window.fetch = function (input, init) {
    let route = null;
    try {
      const url = typeof input === 'string' ? input : input ? String(input.url || input.href || input) : ''; // string, Request or URL
      if (isPriceUrl(url) && init && typeof init.body === 'string') route = onSnappRequest(init.body);
      else if (TAPSI && url.includes('/actionlog/send') && init && typeof init.body === 'string') noteTapsiVersion(init.body);
    } catch (e) {}
    const p = nativeFetch(input, init);
    if (route) p.then((r) => r.clone().json()).then((j) => onSnappResponse(route, j), () => onSnappResponse(route, null));
    return p;
  };
  const xOpen = XMLHttpRequest.prototype.open, xSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) { this.__yeghadamUrl = String(u || ''); return xOpen.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function (body) {
    try {
      if (this.__yeghadamUrl && isPriceUrl(this.__yeghadamUrl) && typeof body === 'string') {
        const route = onSnappRequest(body);
        // once per send; responseText throws for a 'json' responseType, so read `response` then
        if (route) this.addEventListener('loadend', () => {
          let json = null;
          try { json = this.responseType === 'json' ? this.response : safeJSON(this.responseText); } catch (e) {}
          onSnappResponse(route, json);
        }, { once: true });
      }
    } catch (e) {}
    return xSend.apply(this, arguments);
  };

  // Snapp also prices previews while a pin is dragged in edit mode, and the edit may be abandoned. The confirmed route
  // is the latest request whose first and last points sit on the origin and destination markers on the map.
  const recent = [];
  function onRoute(route, quote) {
    if (quote && Object.keys(quote.prices).length) route.quote = Object.assign(quote, { at: Date.now() });
    recent.push(route);
    if (recent.length > 40) recent.shift();
    syncRoute();
  }
  // Screen positions of Snapp's labelled markers of one kind (a route with a stop has two destination markers).
  function markerPx(kind) {
    const out = [];
    for (const m of document.querySelectorAll('.mapboxgl-marker')) {
      if (!C.normalizeFa(m.textContent).includes(LABEL[kind])) continue;
      const t = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/.exec(m.style.transform || '');
      if (t) out.push([+t[1], +t[2]]);
    }
    return out;
  }
  // Tapsi keeps the route in the URL: /preview?origin=[lng,lat]&destinations=[[lng,lat],...]
  const onTapsiPreview = () => location.pathname.startsWith('/preview');
  const tapsiUrlPoints = () => (onTapsiPreview() ? C.tapsiRoutePoints(location.search) : null);
  function tapsiConfirmedRoute() {
    const pts = tapsiUrlPoints();
    if (!pts) return null;
    const key = routeKey({ points: pts, category: CAR });
    // newest quoted request for exactly this route, else the route already tracked, else a bare one
    const same = state.route && routeKey(state.route) === key;
    for (let i = recent.length - 1; i >= 0; i--) {
      if (!recent[i].quote || routeKey(recent[i]) !== key) continue;
      if (!same) return recent[i];
      state.route.quote = recent[i].quote; // the page re-quotes every few seconds: same route, newer prices
      return state.route;
    }
    return same ? state.route : { points: pts, category: CAR, t: Date.now() };
  }
  function confirmedRoute() {
    if (TAPSI) return tapsiConfirmedRoute();
    const map = state.map;
    if (!map) return recent[recent.length - 1] || null; // no map yet: best guess
    const o = markerPx('origin'), d = markerPx('dest');
    if (!o.length || !d.length) return null; // markers hidden (edit mode): nothing is confirmed right now
    // marker positions are whole pixels: 2 px allows rounding, yet rejects a preview 15 m away at zoom 13
    const on = (p, list) => { const q = map.project([p.lng, p.lat]); return list.some((px) => Math.hypot(q.x - px[0], q.y - px[1]) < 2); };
    for (let i = recent.length - 1; i >= 0; i--) {
      const r = recent[i];
      if (on(r.points[0], o) && on(r.points[r.points.length - 1], d)) return r;
    }
    return null;
  }
  function syncRoute() {
    const route = confirmedRoute();
    if (!route) { if (TAPSI && state.route) { state.route = null; emit(); } return; }
    if (route.quote) state.snapp = Object.assign({}, route.quote, { key: routeKey(route) });
    if (route === state.route) return;
    state.route = route;
    try { sessionStorage.setItem(ROUTE_KEY, JSON.stringify({ points: route.points, category: route.category, t: route.t })); } catch (e) {}
    if (state.apply) { advanceApply(route); emit(); return; }
    const key = routeKey(route);
    if (state.resultKey && key !== state.resultKey) {
      if (state.running) cancelSearch();
      state.result = null; state.resultKey = ''; state.selected = null; state.error = null;
      state.probe = null; state.applied = null; state.setup = true; state.showAll = null;
      drawMap();
    }
    if (settings.auto && key !== state.resultKey) autoRun(key);
    emit();
  }
  // Auto search: a newly confirmed route is searched on its own once it has held still for a moment, so a pin that is
  // still being moved does not spend quotes. It never runs past the per-account limits; when they say wait, the rider
  // still gets the usual button.
  let autoTimer = 0;
  const AUTO_LIMITS = [[10 * 60e3, 3], [60 * 60e3, 13]]; // LIMITS.search minus two
  function autoRun(key) {
    clearTimeout(autoTimer);
    autoTimer = setTimeout(() => {
      if (!settings.auto || !state.route || routeKey(state.route) !== key || state.resultKey === key) return;
      if (state.running || state.apply || state.intro != null || state.guide != null || state.off || !signedIn()) return;
      if (state.probe && state.probe.loading) return;
      // automatic searches leave room under the limits for at least two searches the rider starts by hand
      if (waitFor('search') || C.limitWait(usage().search, AUTO_LIMITS, Date.now())) return;
      state.sheet = true;
      startRun();
    }, 1200);
  }

  /* ---------------- the service's map ---------------- */
  function patchMapbox(mb) {
    if (!mb || !mb.Map || mb.Map.prototype.__yeghadam) return;
    const P = mb.Map.prototype;
    P.__yeghadam = true;
    for (const k of ['_render', 'triggerRepaint', 'fire', 'getCenter']) {
      const orig = P[k];
      if (typeof orig !== 'function') continue;
      P[k] = function () {
        if (state.map !== this) {
          try { if (this.getContainer && document.contains(this.getContainer())) { badgeSig = ''; clearBadges(); state.map = this; onMapFound(this); } } catch (e) {}
        }
        return orig.apply(this, arguments);
      };
    }
  }
  // Both services bundle their map library (Tapsi MapLibre, Snapp Mapbox GL since its web app v19) and expose no global,
  // but the page's React tree holds the Map: Tapsi in a context value, Snapp in the state of the component around the
  // container. Tapsi builds a new map on each page of its flow, so look again whenever the current one left the document.
  const MAP_BOX = TAPSI ? '.maplibregl-map' : '.mapboxgl-map';
  const isMap = (o) => o && typeof o === 'object' && typeof o.getCenter === 'function' && typeof o.project === 'function' && typeof o.getContainer === 'function';
  const fiberOf = (node) => { const k = Object.keys(node).find((x) => x.startsWith('__reactFiber$')); return k ? node[k] : null; };
  function scanForMap(o, d, seen) {
    if (!o || typeof o !== 'object' || d > 4 || seen.has(o)) return null;
    seen.add(o);
    try { if (isMap(o)) return o; } catch (e) { return null; } // an exotic object (revoked Proxy) must not stop the scan
    let keys;
    try { keys = Object.keys(o).slice(0, 40); } catch (e) { return null; }
    for (const k of keys) {
      let v;
      try { v = o[k]; } catch (e) { continue; }
      const m = scanForMap(v, d + 1, seen);
      if (m) return m;
    }
    return null;
  }
  function findMap() {
    const el = document.querySelector(MAP_BOX);
    if (!el) return null;
    // Snapp creates the container itself and puts it inside an element React rendered, so the way in is a parent
    let f = null;
    for (let node = el, up = 0; node && !f && up < 6; node = node.parentElement, up++) f = fiberOf(node);
    const seen = new Set();
    for (let n = 0; f && n < 60; n++, f = f.return) {
      const roots = [f.memoizedProps];
      // a component's hooks are a linked list: start from each one, so the depth limit does not depend on their order
      let h = f.memoizedState, i = 0;
      if (h && typeof h === 'object' && 'next' in h) for (; h && i < 60; h = h.next, i++) roots.push(h.memoizedState);
      else roots.push(h);
      for (const r of roots) {
        const m = scanForMap(r, 0, seen);
        if (!m) continue;
        // Tapsi's context holds a react-map-gl style handle; getMap() returns the MapLibre Map itself
        try {
          const real = typeof m.getMap === 'function' ? m.getMap() : m;
          if (real && real.getContainer() === el) return real;
        } catch (e) {}
      }
    }
    return null;
  }
  setInterval(() => {
    try {
      if (state.map && document.contains(state.map.getContainer())) return;
      const m = findMap();
      if (m && m !== state.map) { badgeSig = ''; clearBadges(); state.map = m; onMapFound(m); }
    } catch (e) {}
  }, 1000);
  if (!TAPSI) { // Snapp's web app before v19, which a browser may still have cached, has a global mapboxgl
    if (window.mapboxgl) patchMapbox(window.mapboxgl);
    else {
      try {
        let mb;
        Object.defineProperty(window, 'mapboxgl', { configurable: true, enumerable: true, get() { return mb; }, set(v) { mb = v; try { patchMapbox(v); } catch (e) {} } });
      } catch (e) {}
    }
    let pollN = 0;
    const poll = setInterval(() => { if (window.mapboxgl) patchMapbox(window.mapboxgl); if (state.map || ++pollN > 240) clearInterval(poll); }, 500);
  }

  let needsDraw = false;
  function onMapFound(map) {
    if (!map.__yeghadamBound) {
      map.__yeghadamBound = true;
      map.on('style.load', () => { needsDraw = true; drawMap(); });
      map.on('idle', () => { if (needsDraw) drawMap(); });
      map.on('move', positionTapHint);
      map.on('contextmenu', (e) => probeAt(e.lngLat));
      bindLongPress(map);
    }
    drawMap();
    emit();
  }

  // Long press on the map (touch): quote that single point.
  function bindLongPress(map) {
    const el = map.getCanvasContainer();
    let timer = 0, x0 = 0, y0 = 0;
    const clear = () => { clearTimeout(timer); timer = 0; };
    el.addEventListener('touchstart', (e) => {
      clear();
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      x0 = t.clientX; y0 = t.clientY;
      timer = setTimeout(() => {
        timer = 0;
        const r = el.getBoundingClientRect();
        probeAt(map.unproject([x0 - r.left, y0 - r.top]));
      }, 650);
    }, { passive: true });
    el.addEventListener('touchmove', (e) => { const t = e.touches[0]; if (t && Math.hypot(t.clientX - x0, t.clientY - y0) > 10) clear(); }, { passive: true });
    el.addEventListener('touchend', clear, { passive: true });
    el.addEventListener('touchcancel', clear, { passive: true });
  }

  /* ---------------- data sources ---------------- */
  function authHeader() {
    let t = lsGet('accessToken');
    if (!t) return null;
    const j = safeJSON(t);
    if (typeof j === 'string') t = j;
    return /^bearer /i.test(t) ? t : 'Bearer ' + t;
  }
  // Signed in? Snapp keeps a bearer token in localStorage; Tapsi's session cookie is not readable, so use its own flag.
  const signedIn = () => (TAPSI ? lsGet('isSignedIn') === 'true' : !!authHeader());
  // `category` defaults to the user's pick. A quote asked for by the other service's page (see askPeer) is always a car
  // quote and is not part of a search, so it ignores the search's cancel flag.
  // Each attempt gets QUOTE_MS: on a slow or filtered network a request can stall with no answer at all, and a search
  // must still end (and "stop" must still work) instead of waiting on it.
  const QUOTE_MS = 15000;
  // A retry pause that a stopped search does not have to sit out.
  async function pause(ms, standalone) {
    for (let left = ms; left > 0 && (standalone || !state.cancel); left -= 100) await sleep(Math.min(100, left));
  }
  // A search counts quotes, but one quote can take several requests. run() sets `state.sends`: how many requests the
  // whole search may still send, retries included, and the time by which it must be done.
  const SEARCH_RETRIES = 6;
  const SEARCH_MS = 3 * 60e3;
  async function quote(points, category, standalone) {
    const catId = category || cat();
    const body = JSON.stringify(TAPSI ? C.tapsiPriceBody(points) : C.priceBody(points, catId));
    // A standalone quote answers the other service's page, which stops waiting after 40 s: two tries fit in that.
    const tries = standalone ? 2 : 4;
    for (let attempt = 0; attempt < tries; attempt++) {
      if (!standalone && state.cancel) throw new C.SearchError('cancel');
      if (!standalone && state.sends) {
        if (state.sends.left <= 0 || Date.now() > state.sends.until) throw new C.SearchError('network');
        state.sends.left--;
      }
      const auth = TAPSI ? null : authHeader();
      if (!TAPSI && !auth) throw new C.SearchError('auth');
      const headers = TAPSI ? { 'content-type': 'application/json', 'x-agent': tapsiAgent() } : { 'content-type': 'application/json', authorization: auth };
      // AbortController is missing in old Android WebViews (before Chrome 66); the race below still ends the wait there.
      const ctl = typeof AbortController === 'function' ? new AbortController() : null;
      let timer = 0;
      const late = new Promise((_, reject) => { timer = setTimeout(() => { if (ctl) ctl.abort(); reject(new Error('timeout')); }, QUOTE_MS); });
      if (!standalone) state.abort = ctl; // cancelSearch() aborts the request in flight
      let r, text;
      try {
        const init = { method: 'POST', credentials: 'include', headers, body };
        if (ctl) init.signal = ctl.signal;
        r = await Promise.race([nativeFetch(TAPSI ? 'https://api.tapsi.cab' + PRICE_PATH : PRICE_PATH, init), late]);
        if (r.ok) text = await Promise.race([r.text(), late]);
      } catch (e) {
        if (!standalone && state.cancel) throw new C.SearchError('cancel');
        await pause(1500 * (attempt + 1), standalone);
        continue;
      } finally {
        clearTimeout(timer);
        if (state.abort === ctl) state.abort = null;
      }
      if (r.status === 401 || r.status === 403) throw new C.SearchError('auth');
      if (r.status === 400) throw new C.SearchError('unavailable'); // e.g. no motorbikes on this route, or a point the service refuses
      // The service is limiting this account: asking again only adds to it. Pause new searches for a while.
      if (r.status === 429) { noteUsage('cool'); throw new C.SearchError('rate'); }
      if (!r.ok) { await pause(1000 * (attempt + 1), standalone); continue; }
      const json = safeJSON(text);
      if (TAPSI) {
        if (!json || !json.data || !Array.isArray(json.data.tabs)) throw new C.SearchError('changed');
        const q = C.parseTapsiPrices(json, catId);
        if (!q.categories.some((c) => c.id === catId)) throw new C.SearchError('unavailable');
        return q;
      }
      if (!json || !json.data || !Array.isArray(json.data.services)) throw new C.SearchError('changed');
      return C.parsePrices(json);
    }
    // No answer or server errors on every attempt is a connection problem, not a reason to lock the rider out.
    throw new C.SearchError('network');
  }
  // Stops the running search, including the price request it is waiting on.
  function cancelSearch() {
    state.cancel = true;
    if (state.abort) state.abort.abort();
  }

  /* ---------------- the other service's price ---------------- */
  // A rider may have both services open (two browser tabs, or the app's two tabs). Each page only ever calls its own
  // service's API. To compare, the shell (extension relay or Android bridge) hands the route to the page of the other
  // service, which quotes it with its own session and hands the price back. No token or cookie leaves its page.
  const PEER_NAME = TAPSI ? 'اسنپ' : 'تپسی';
  const peerWait = {};
  // ids start at a random point per page load: on Android a late answer for a page that has since reloaded must not
  // resolve the new page's question with the same id (kept within a Java int)
  let peerSeq = Math.floor(Math.random() * 1e9);
  // a coordinate given as a number or a numeric string: null, '' and true would otherwise pass as 0 or 1
  const coord = (v) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? +v : NaN);
  const validPoints = (pts) => Array.isArray(pts) && pts.length >= 2 && pts.length <= 6
    && pts.every((p) => p && isFinite(coord(p.lat)) && isFinite(coord(p.lng)) && Math.abs(+p.lat) <= 90 && Math.abs(+p.lng) <= 180);
  function askPeer(points) {
    return new Promise((resolve) => {
      const id = ++peerSeq;
      const timer = setTimeout(() => finish(null), 45000);
      const finish = (answer) => { clearTimeout(timer); delete peerWait[id]; resolve(answer); };
      peerWait[id] = finish;
      try {
        if (NATIVE && NATIVE.peerQuote) NATIVE.peerQuote(KEY, id, JSON.stringify(points));
        else window.postMessage({ yeghadam: 'peer-quote', id, points }, location.origin);
      } catch (e) { finish(null); }
    });
  }
  // The answer to the other page's question: this service's car price for the route. status is ok, auth or none.
  async function answerPeer(points) {
    if (!validPoints(points)) return { status: 'none' };
    if (!signedIn()) return { status: 'auth' };
    // Any script that reaches the shell can ask this question, so these quotes have a cap of their own on this account.
    if (waitFor('peer')) return { status: 'none' };
    noteUsage('peer');
    try {
      const q = await quote(points.map((p) => ({ lat: +p.lat, lng: +p.lng })), CAR, true);
      const ids = Object.keys(q.prices);
      const price = q.prices[1] || (ids.length ? Math.min(...ids.map((i) => q.prices[i])) : 0);
      return price > 0 ? { status: 'ok', price } : { status: 'none' };
    } catch (e) { return { status: e && e.code === 'auth' ? 'auth' : 'none' }; }
  }
  // Android: the app calls these in the WebViews of the two services.
  window.__yeghadamPeerQuote = (points) => answerPeer(points);
  window.__yeghadamPeerDone = (id, answer) => { const f = peerWait[id]; if (f) f(typeof answer === 'string' ? safeJSON(answer) : answer); };
  // Extension: the relay content script posts the other tab's question and answer here.
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (e.source !== window || !d || d.yeghadamRelay !== true) return;
    if (d.type === 'ask') answerPeer(d.points).then((answer) => window.postMessage({ yeghadam: 'peer-answer', id: d.id, answer }, location.origin));
    else if (d.type === 'answer') { const f = peerWait[d.id]; if (f) f(d.answer); }
  });
  function refreshPeer() {
    const r = state.route;
    if (!r) return;
    const key = routeKey(r);
    state.peer = { key, status: 'loading', t: Date.now() };
    askPeer(r.points).then((a) => {
      if (!state.peer || state.peer.key !== key) return;
      state.peer = { key, status: (a && a.status) || 'none', why: a && a.why, price: a && a.price, t: Date.now() };
      emit();
    });
  }
  // Ask once per route, when the panel is open. Coming back to this tab asks again when the last answer was not a
  // price or is over a minute old: the other service may have been opened or signed in to in the meantime.
  function maybePeer() {
    if (settings.peer !== 'on' || !state.sheet || !state.route || !signedIn() || cat() !== CAR) return;
    if (state.peer && state.peer.key === routeKey(state.route)) return;
    refreshPeer();
  }
  function repeerOnReturn() {
    const p = state.peer;
    if (document.visibilityState === 'hidden' || !p || p.status === 'loading' || !state.sheet || !state.route) return;
    if (p.status !== 'ok' || Date.now() - p.t > 60000) { refreshPeer(); emit(); }
  }
  document.addEventListener('visibilitychange', repeerOnReturn);
  window.addEventListener('focus', repeerOnReturn);
  // Android: the app calls this when it brings this service's tab forward. Settings may have changed in the other tab.
  window.__yeghadamFocus = () => {
    if (NATIVE && NATIVE.getFlag) { pullShared(); emit(); }
    repeerOnReturn();
  };

  /* ---------------- a route carried over from the other service ---------------- */
  // Snapp keeps no route in its URL. On its start page the pin is the centre of the map and a confirm button (first for the
  // origin, then for the destination) sets it, so a route is placed by moving the map and pressing that button, twice. Only the first and
  // last points are used, as everywhere else here. Tapsi takes the route in its URL and needs none of this.
  let carry = null; // { points: [origin, destination, second destination?], step, moved, opened, added, t }
  let carryTimer = 0; // one chain of steps at a time, also when a second route arrives during the first
  const nextCarry = (ms) => { clearTimeout(carryTimer); carryTimer = setTimeout(stepCarry, ms); };
  // Snapp's confirm button takes whatever is under the pin, and it is on screen before the map gets there. True once
  // the map rests with its centre on the point.
  function mapRestsOn(p) {
    const m = state.map;
    if (!m || m.isMoving()) return false;
    const c = m.getCenter();
    return C.distance({ lat: c.lat, lng: c.lng }, p) < 3;
  }
  const SECOND = 'مقصد دوم';
  const confirmButton = (step) => [...document.querySelectorAll('button')].find((b) => {
    if (!b.getClientRects().length) return false;
    const t = C.normalizeFa(b.textContent);
    if (step === 0) return t.includes('تایید مبدا');
    if (step === 1) return t.includes('تایید مقصد') && !t.includes(SECOND);
    return t.includes('تایید ' + SECOND);
  }) || null;
  // The control that adds Snapp's second destination: a short, visible, clickable label that is not a map marker.
  // querySelectorAll lists outer elements first; the last match is the deepest, so its click bubbles through every wrapper
  // up to whichever element Snapp listens on. A real control (button, link) wins over a plain wrapper.
  const addSecondControl = () => {
    const found = [...document.querySelectorAll('button,[role="button"],a,div,span')].filter((e) => {
      if (e.closest('.mapboxgl-marker') || !e.getClientRects().length || e.children.length > 3) return false;
      const t = C.normalizeFa(e.textContent);
      return t.length < 40 && t.includes(SECOND) && !t.includes('تایید') && !RIDE_ACTION.test(t);
    });
    const controls = found.filter((e) => e.matches('button,[role="button"],a'));
    const list = controls.length ? controls : found;
    return list.length ? list[list.length - 1] : null;
  };
  // Snapp keeps that control in its ride options sheet, which opens with this button.
  const optionsButton = () => [...document.querySelectorAll('button')].find((b) => {
    const t = C.normalizeFa(b.textContent);
    return b.getClientRects().length && t.length < 30 && t.includes('گزینههای سفر') && !RIDE_ACTION.test(t);
  }) || null;
  function startCarry(points) {
    if (TAPSI || !validPoints(points)) return;
    // Snapp takes at most two destinations: with more stops keep the first and the last
    const rest = points.slice(1);
    const dests = rest.length > 2 ? [rest[0], rest[rest.length - 1]] : rest;
    carry = { points: [points[0]].concat(dests).map((p) => ({ lat: +p.lat, lng: +p.lng })), step: 0, moved: false, opened: false, added: false, t: Date.now() };
    notify('دارم مسیر تپسی رو توی اسنپ می‌ذارم…');
    stepCarry();
  }
  function stepCarry() {
    const c = carry;
    if (!c) return;
    if (Date.now() - c.t > 90000) {
      carry = null;
      notify(c.step >= 2 ? 'مقصد دوم رو خودت توی اسنپ اضافه کن.' : 'مسیر خودکار ننشست؛ مبدا و مقصد رو توی اسنپ خودت انتخاب کن.');
      return;
    }
    if (!state.map) { nextCarry(500); return; }
    if (c.step === 2 && !c.added) { // the second destination is added with its own control, once the first is confirmed
      const add = addSecondControl();
      if (!add) {
        const options = c.opened ? null : optionsButton();
        if (options) { options.click(); c.opened = true; }
        nextCarry(600);
        return;
      }
      add.click();
      c.added = true;
      nextCarry(1200);
      return;
    }
    const at = c.points[c.step];
    if (!c.moved) {
      moveMapTo(at, 500);
      c.moved = true;
      nextCarry(1000);
      return;
    }
    if (!mapRestsOn(at)) { // still on its way, or the page moved it (see confirm in enterConfirm): send it again once it stops
      if (!state.map.isMoving()) c.moved = false;
      nextCarry(300);
      return;
    }
    const btn = confirmButton(c.step);
    if (!btn) { nextCarry(500); return; }
    btn.click();
    c.step++;
    c.moved = false;
    if (c.step >= c.points.length) {
      carry = null;
      // the options sheet has a confirm button of its own; it changes the price, so it stays the rider's to press
      notify(c.opened ? 'مسیر تپسی با مقصد دوم گذاشته شد؛ توی گزینه‌های سفر «تأیید» رو بزن.' : 'مسیر تپسی توی اسنپ گذاشته شد؛ قیمت‌ها رو ببین.');
      return;
    }
    nextCarry(1500); // the next step renders after this one is confirmed
  }
  window.__yeghadamStartRoute = startCarry; // Android: the app calls this once the page is ready
  // Extension: ask the background for a route waiting for this tab, and take the relay's answer.
  if (!TAPSI && !NATIVE) {
    const askPending = () => window.postMessage({ yeghadam: 'route-pending' }, location.origin);
    document.addEventListener('DOMContentLoaded', () => setTimeout(askPending, 800));
  }
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (e.source === window && d && d.yeghadamRelay === true && d.type === 'route' && d.points) startCarry(d.points);
  });

  // Map data is a GET that may stall like a quote can. Give up after TILE_MS, so the search falls back to the roads the
  // map has already drawn instead of waiting with no end. `read` turns the response into its body.
  const TILE_MS = 8000;
  function getWithin(url, init, read) {
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    let timer = 0;
    const late = new Promise((_, reject) => { timer = setTimeout(() => { if (ctl) ctl.abort(); reject(new Error('timeout')); }, TILE_MS); });
    const got = nativeFetch(url, ctl ? Object.assign({ signal: ctl.signal }, init) : init)
      .then((r) => (r.ok ? read(r) : Promise.reject(new Error('map ' + r.status))));
    // no Promise.prototype.finally: old Android WebViews lack it
    return Promise.race([got, late]).then((v) => { clearTimeout(timer); return v; }, (e) => { clearTimeout(timer); throw e; });
  }
  // Tapsi's tile URL carries a release stamp that changes; read it from the map's own style instead of hardcoding it.
  let tapsiTemplate = null;
  function tapsiTileUrl(t) {
    if (!tapsiTemplate) {
      const src = state.map && state.map.getStyle && state.map.getStyle().sources.openmaptiles;
      if (!src) return Promise.reject(new Error('no style'));
      tapsiTemplate = (src.tiles && src.tiles[0] ? Promise.resolve(src.tiles[0]) : getWithin(src.url, { credentials: 'omit' }, (r) => r.json()).then((j) => j.tiles[0]))
        .catch((e) => { tapsiTemplate = null; throw e; });
    }
    return tapsiTemplate.then((tpl) => tpl.replace('{z}', t.z).replace('{x}', t.x).replace('{y}', t.y));
  }
  const tiles = new Map();
  function loadTile(t) {
    const k = t.z + '/' + t.x + '/' + t.y;
    if (!tiles.has(k)) {
      if (tiles.size > 24) tiles.delete(tiles.keys().next().value);
      const body = (r) => r.arrayBuffer();
      const p = (TAPSI ? tapsiTileUrl(t).then((u) => getWithin(u, { credentials: 'omit' }, body)) : getWithin(TILE_URL + k + '.pbf', {}, body))
        .then((b) => {
          const u8 = new Uint8Array(b), roads = C.decodeTile(u8, t);
          // Tapsi keeps street names in their own layer
          return TAPSI ? C.nameRoads(roads, C.decodeTile(u8, t, 'transportation_name')) : roads;
        });
      p.catch(() => tiles.delete(k));
      tiles.set(k, p);
    }
    return tiles.get(k);
  }
  async function getFeatures(center, R) {
    try {
      const parts = await Promise.all(C.tilesAround(center, R).map(loadTile));
      return [].concat(...parts);
    } catch (e) {
      // fall back to whatever the map has loaded
      const map = state.map;
      if (!map) return [];
      try {
        const read = (layer) => map.querySourceFeatures('openmaptiles', { sourceLayer: layer }).map((f) => ({
          props: f.properties,
          lines: f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.type === 'MultiLineString' ? f.geometry.coordinates : [],
        }));
        const roads = read('transportation');
        return TAPSI ? C.nameRoads(roads, read('transportation_name')) : roads;
      } catch (e2) { return []; }
    }
  }

  /* ---------------- account safety ---------------- */
  // Every search sends up to 25 quotes from the user's own account. Keep the pace well below anything that looks
  // automated: a few searches per 10 minutes, a cap per hour, single-point quotes counted separately, and a pause
  // after the server answers 429. `peer` counts the quotes this page makes when the other service's page asks for its price.
  const USAGE_KEY = 'yeghadam:usage';
  const LIMITS = {
    search: [[10 * 60e3, 5], [60 * 60e3, 15]], probe: [[10 * 60e3, 20]], peer: [[10 * 60e3, 20], [60 * 60e3, 60]], cool: [[5 * 60e3, 1]],
  };
  function usage() {
    const u = safeJSON(lsGet(USAGE_KEY)) || {};
    const now = Date.now();
    for (const k of Object.keys(LIMITS)) u[k] = (Array.isArray(u[k]) ? u[k] : []).filter((t) => now - t < 60 * 60e3);
    return u;
  }
  function noteUsage(kind) {
    const u = usage();
    u[kind].push(Date.now());
    try { localStorage.setItem(USAGE_KEY, JSON.stringify(u)); } catch (e) {}
  }
  // minutes to wait before another `kind` action, 0 when allowed
  function waitFor(kind) {
    const u = usage(), now = Date.now();
    return Math.ceil(Math.max(C.limitWait(u.cool, LIMITS.cool, now), C.limitWait(u[kind], LIMITS[kind], now)) / 60e3);
  }

  /* ---------------- search ---------------- */
  async function run() {
    syncRoute();
    if (state.running || !state.route || state.intro != null || state.off) return;
    const wait = waitFor('search');
    if (wait) { state.error = 'slow'; state.waitMin = wait; state.setup = true; emit(); return; }
    noteUsage('search');
    state.running = true; state.cancel = false; state.error = null; state.selected = null;
    state.probe = null; state.applied = null; state.setup = false; state.showAll = null;
    state.resultKey = routeKey(state.route);
    state.result = null;
    emit(); drawMap();
    state.sends = { left: depth().max + SEARCH_RETRIES, until: Date.now() + SEARCH_MS };
    const res = await C.search({
      route: { points: state.route.points, category: cat() },
      budgets: settings.budgets,
      maxRequests: depth().max,
      perEnd: settings.budgets.origin && settings.budgets.dest ? depth().both : depth().one,
      serviceId: settings.services[cat()] || undefined,
      quote, getFeatures,
      delay: TAPSI ? 500 : undefined, // Tapsi's limits are unknown: go slower than the Snapp pace
      isCancelled: () => state.cancel,
      onProgress: (r) => { if (state.resultKey === keyOf(r)) { ensureIds(r); state.result = r; scheduleDraw(); emit(); } },
    });
    state.sends = null;
    state.running = false;
    state.cancel = false;
    if (keyOf(res) !== state.resultKey) { emit(); return; } // route changed meanwhile
    ensureIds(res);
    state.result = res;
    if (res.error && res.error !== 'cancel') state.error = res.error;
    const top = currentCards()[0];
    state.selected = top ? top.c : null;
    emit(); drawMap();
  }
  const keyOf = (r) => routeKey({ points: r.routePoints, category: CAR }); // result category is cleared on switch
  // stable ids, so the sheet and the map can refer to candidates
  function ensureIds(r) {
    r.origins.forEach((c, i) => { if (!c.id) c.id = 'o' + i; });
    r.dests.forEach((c, i) => { if (!c.id) c.id = 'd' + i; });
    if (r.combo && !r.combo.id) r.combo.id = 'b';
  }
  // service to compare: the user's pick for this category, else the first one Snapp lists (its default)
  const sid = () => {
    const want = settings.services[cat()], r = state.result;
    if (r && r.base) return r.base.prices[want] ? want : r.sid;
    const p = cat() === CAR && state.snapp ? state.snapp.prices : null;
    if (p) return p[want] ? want : +Object.keys(p)[0];
    return want;
  };
  // The rider's worth rule, unless they asked to see this result's small savings anyway.
  const showingAll = () => !!state.showAll && state.showAll === state.resultKey;
  const cardRule = () => (showingAll() ? null : worthRule());
  const currentCards = () => (state.result && state.result.base ? C.cards(state.result, sid(), 3, cardRule()) : []);
  const allQuoted = () => {
    const r = state.result;
    const list = r ? r.origins.concat(r.dests) : [];
    if (state.probe) list.push(state.probe);
    return list;
  };

  // Long press / right click: quote one point as the origin or the destination, whichever is nearer.
  async function probeAt(ll) {
    if (!ll || !state.route || state.running || state.apply || state.intro != null || state.off) return;
    // a long press also fires the map's contextmenu on touch screens: one press, one quote
    if (state.probe && state.probe.loading) return;
    const pts = state.route.points, O = pts[0], D = pts[pts.length - 1];
    const p = { lat: ll.lat, lng: ll.lng };
    const dO = C.distance(p, O), dD = C.distance(p, D);
    if (Math.min(dO, dD) > 600) { notify(`یه نقطه تا ${fa(600)} متری مبدا یا مقصد انتخاب کن.`); return; }
    const wait = waitFor('probe');
    if (wait) { notify(`برای امنیت حسابت، ${fa(wait)} دقیقه دیگه دوباره امتحان کن.`); return; }
    noteUsage('probe');
    const kind = dO <= dD ? 'origin' : 'dest', from = kind === 'origin' ? O : D;
    const pr = C.projector(from), [x, y] = pr.xy(p.lng, p.lat);
    const probe = { id: 'p' + Date.now(), kind, lat: p.lat, lng: p.lng, walk: Math.round(Math.hypot(x, y)), dir: C.direction(x, y), approx: true, probe: true, loading: true };
    state.probe = probe; state.sheet = false; emit(); drawMap();
    try {
      const np = pts.slice();
      np[kind === 'origin' ? 0 : np.length - 1] = p;
      const q = await quote(np);
      probe.prices = q.prices;
      probe.names = q.names;
      // compare with the newest price for the current route: what Snapp shows now, or the last search if newer
      const key = routeKey(state.route), r = state.result;
      const ours = r && r.base && key === state.resultKey ? { prices: r.base.prices, at: r.at } : null;
      const snapp = cat() === CAR && state.snapp && state.snapp.key === key ? state.snapp : null;
      const base = ours && (!snapp || ours.at >= snapp.at) ? ours : snapp;
      probe.base = base ? base.prices : null;
    } catch (e) { probe.error = e.code || 'unknown'; }
    probe.loading = false;
    if (state.probe === probe) { emit(); drawMap(); }
  }

  /* ---------------- drawing on Snapp's map ---------------- */
  let drawTimer = 0;
  function scheduleDraw() { if (!drawTimer) drawTimer = setTimeout(() => { drawTimer = 0; drawMap(); }, 120); }
  const lineOf = (path) => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: path.map((p) => [p.lng, p.lat]) }, properties: {} });
  function drawMap() {
    const map = state.map;
    if (!map) return;
    try {
      if (!map.style || !(map.style._loaded || (map.isStyleLoaded && map.isStyleLoaded()))) { needsDraw = true; return; }
      needsDraw = false;
      const r = state.result, s = sid();
      const pts = { type: 'FeatureCollection', features: [] }, paths = { type: 'FeatureCollection', features: [] };
      const basePrice = r && r.base ? C.priceOf(r.base, s) : Infinity;
      for (const c of state.away ? [] : allQuoted()) {
        if (!c.prices && !c.loading) continue;
        const ref = c.probe && c.base ? c.base[s] || Infinity : basePrice;
        const delta = c.loading ? 0 : C.priceOf(c, s) - ref;
        pts.features.push({
          type: 'Feature', geometry: { type: 'Point', coordinates: [c.lng, c.lat] },
          properties: { id: c.id || '', tone: c.loading ? 0 : delta <= -C.MIN_SAVING ? 1 : delta >= C.MIN_SAVING ? 3 : 2, sel: c === state.selected || c === state.probe ? 1 : 0 },
        });
      }
      const sel = state.away ? null : state.selected;
      if (sel) {
        if (sel.kind === 'both') { paths.features.push(lineOf(sel.origin.path), lineOf(sel.dest.path)); }
        else if (sel.path && sel.path.length > 1) paths.features.push(lineOf(sel.path));
      }
      drawBadges();
      const src = map.getSource('yeghadam-pts');
      if (src) { src.setData(pts); map.getSource('yeghadam-path').setData(paths); return; }
      if (!pts.features.length) return;
      map.addSource('yeghadam-pts', { type: 'geojson', data: pts });
      map.addSource('yeghadam-path', { type: 'geojson', data: paths });
      map.addLayer({ id: 'yeghadam-path', type: 'line', source: 'yeghadam-path', layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#15192e', 'line-width': 4, 'line-dasharray': [0.6, 1.6], 'line-opacity': 0.9 } });
      map.addLayer({
        id: 'yeghadam-pts', type: 'circle', source: 'yeghadam-pts',
        paint: {
          'circle-radius': ['case', ['==', ['get', 'sel'], 1], 10, 6],
          'circle-color': ['match', ['get', 'tone'], 1, '#65a30d', 3, '#dc2626', 0, '#15192e', '#94a3b8'],
          'circle-stroke-color': ['case', ['==', ['get', 'sel'], 1], '#0f172a', '#ffffff'],
          'circle-stroke-width': ['case', ['==', ['get', 'sel'], 1], 3, 1.5],
          'circle-opacity': 0.95,
        },
      });
      if (map.__yeghadamClick) return;
      map.__yeghadamClick = true;
      map.on('click', 'yeghadam-pts', (e) => {
        const f = e.features && e.features[0];
        const c = f && allQuoted().find((x) => x.id && x.id === f.properties.id);
        if (c && !state.apply) { state.selected = c; state.sheet = true; state.setup = false; drawMap(); emit(); if (phone()) moveMapTo(c, null, true); }
      });
    } catch (e) { needsDraw = true; console.warn('[yeghadam] draw', e); }
  }
  // Numbered badges on the map, matching the result cards (1, 2, 3).
  let badges = [], badgeSig = '', badgeLayer = null;
  function clearBadges() {
    badges.forEach((m) => { try { m.remove(); } catch (e) {} });
    badges = [];
    if (badgeLayer) { try { badgeLayer.remove(); } catch (e) {} badgeLayer = null; }
  }
  // The map library's Marker class is not reachable when the service bundles it, so badges are plain elements laid over
  // the map and re-placed on move.
  function overlayBadge(map, el, lng, lat) {
    if (!badgeLayer || !badgeLayer.isConnected) {
      badgeLayer = document.createElement('div');
      badgeLayer.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;overflow:hidden;z-index:5';
      map.getContainer().appendChild(badgeLayer);
    }
    el.style.position = 'absolute';
    el.style.pointerEvents = 'auto';
    badgeLayer.appendChild(el);
    const place = () => {
      try {
        const p = map.project([lng, lat]);
        el.style.transform = `translate(${Math.round(p.x - el.offsetWidth / 2)}px,${Math.round(p.y - el.offsetHeight - 8)}px)`;
      } catch (e) {}
    };
    place();
    map.on('move', place);
    return { remove() { try { map.off('move', place); } catch (e) {} el.remove(); } };
  }
  function drawBadges() {
    const map = state.map;
    const want = state.result && state.result.base && !state.running && !state.apply && !state.away ? currentCards().map((k, i) => ({ card: k.c, at: k.c.kind === 'both' ? k.c.dest : k.c, n: i + 1 })) : [];
    const sig = want.map((w) => w.card.id + (w.card === state.selected ? '*' : '')).join(',');
    if (sig === badgeSig) return;
    badgeSig = sig;
    clearBadges();
    if (!map) return;
    for (const w of want) {
      const on = w.card === state.selected, el = document.createElement('div');
      el.textContent = fa(w.n);
      el.style.cssText = `width:${on ? 32 : 28}px;height:${on ? 32 : 28}px;border-radius:50%;box-sizing:border-box;border:2.5px solid #15192e;background:${on ? '#c5f04a' : '#fff'};color:#15192e;font:800 ${on ? 15 : 13.5}px/1 ${FONT};display:grid;place-items:center;box-shadow:0 6px 14px -4px rgba(15,18,40,.5);cursor:pointer`;
      el.addEventListener('click', (e) => { e.stopPropagation(); state.selected = w.card; state.sheet = true; state.setup = false; drawMap(); emit(); if (phone()) moveMapTo(w.at, null, true); });
      badges.push(overlayBadge(map, el, w.at.lng, w.at.lat));
    }
  }
  // lift: centre the point in the part of the map left visible above the phone's bottom sheet. The guided apply
  // never lifts: Snapp's pin must land exactly on the point.
  function moveMapTo(c, ms, lift) {
    if (!state.map || !c) return false;
    const opt = { center: [c.lng, c.lat], zoom: Math.max(state.map.getZoom(), 16.5), duration: ms == null ? 700 : ms };
    const dy = lift ? liftOffset() : 0;
    if (dy) opt.offset = [0, dy];
    state.map.easeTo(opt);
    return true;
  }
  function liftOffset() {
    const map = state.map, pn = root && root.querySelector('.pn');
    if (!map || !pn || !phone()) return 0;
    try {
      const box = map.getContainer().getBoundingClientRect(), c = map.project(map.getCenter());
      const top = box.top + 56, bottom = pn.getBoundingClientRect().top; // 56: Snapp's own buttons at the top
      if (bottom - top < 80) return 0;
      return Math.round((top + bottom) / 2 - (box.top + c.y));
    } catch (e) { return 0; }
  }

  /* ---------------- guided apply ---------------- */
  const LABEL = { origin: 'مبدا', dest: 'مقصد' };
  // A route can have a stop between the ends (Snapp labels the last pin "second destination"). Only the first and last points move.
  const multiStop = () => !!state.route && state.route.points.length > 2;
  const endName = (kind) => (kind === 'dest' && multiStop() ? 'مقصد آخر' : LABEL[kind]);  // our wording
  const markerName = (kind) => (kind === 'dest' && multiStop() ? 'مقصد دوم' : LABEL[kind]); // what the page writes on its pin
  function findSnappLabel(kind) {
    const multi = !!state.route && state.route.points.length > 2;
    const has = (el) => {
      const t = C.normalizeFa(el.textContent);
      if (kind === 'origin') return t.includes(LABEL.origin);
      const second = t.includes('مقصد دوم');
      return t.includes(LABEL.dest) && (multi ? second : !second); // the last point is the second destination
    };
    for (const m of document.querySelectorAll('.mapboxgl-marker')) {
      if (!has(m)) continue;
      let el = m, found = true; // deepest element that still contains the label text
      while (found) {
        found = false;
        for (const ch of el.children) if (has(ch)) { el = ch; found = true; break; }
      }
      return el;
    }
    return null;
  }
  function tap(el) {
    const r = el.getBoundingClientRect();
    const o = { bubbles: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, pointerId: 1, pointerType: 'touch', isPrimary: true };
    try { el.dispatchEvent(new PointerEvent('pointerdown', o)); } catch (e) {}
    el.dispatchEvent(new MouseEvent('mousedown', o));
    try { el.dispatchEvent(new PointerEvent('pointerup', o)); } catch (e) {}
    el.dispatchEvent(new MouseEvent('mouseup', o));
    el.dispatchEvent(new MouseEvent('click', o));
  }
  function stepsFor(c) { return c.kind === 'both' ? [{ kind: 'origin', c: c.origin }, { kind: 'dest', c: c.dest }] : [{ kind: c.kind, c }]; }
  // Tapsi keeps the route in the URL, so applying a point is opening the same preview page with new coordinates: no pin
  // to drag or confirm. The page's router picks the change up and prices the new route itself.
  function applyTapsi(c) {
    const pts = state.route.points.slice();
    for (const s of stepsFor(c)) pts[s.kind === 'origin' ? 0 : pts.length - 1] = { lat: s.c.lat, lng: s.c.lng };
    if (state.running) cancelSearch(); // the route changes here, so the search for the old one is moot
    history.pushState(history.state, '', location.pathname + '?' + C.tapsiRouteSearch(location.search, pts));
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    state.resultKey = routeKey({ points: pts, category: CAR }); // the result now describes the applied route; keep showing it
    state.applied = c; state.sheet = false; state.probe = null; state.selected = null;
    notify('اعمال شد. قیمت تازه توی تپسیه.');
    syncRoute(); emit(); drawMap();
  }
  function startApply(c) {
    if (TAPSI) { applyTapsi(c); return; }
    state.apply = { steps: stepsFor(c), i: 0, phase: 'fly', target: c };
    state.sheet = false; state.probe = c.probe ? c : null;
    emit();
    doApplyStep();
  }
  function doApplyStep() {
    const a = state.apply;
    if (!a) return;
    const s = a.steps[a.i];
    const label = findSnappLabel(s.kind);
    if (!label) { a.phase = 'manual'; emit(); return; }
    tap(label);
    a.phase = 'fly';
    emit();
    setTimeout(() => {
      if (state.apply !== a) return;
      moveMapTo(s.c, 650);
      setTimeout(() => enterConfirm(a), 750);
    }, 650);
  }
  function continueManual() {
    const a = state.apply;
    if (!a) return;
    moveMapTo(a.steps[a.i].c, 650);
    setTimeout(() => enterConfirm(a), 750);
  }
  // The pin sits on the point. Confirm it the way a rider would, with Snapp's own confirm button when the page shows one,
  // else by tapping the pin at the map's centre. If neither takes, the guide below still asks the rider to tap the pin.
  function enterConfirm(a) {
    if (state.apply !== a) return;
    a.phase = 'confirm';
    a.hint = false;
    emit();
    positionTapHint();
    const step = a.i;
    // If neither automatic way took within a few seconds, ask the rider to tap the pin.
    setTimeout(() => { if (state.apply === a && a.phase === 'confirm' && a.i === step) { a.hint = true; emit(); positionTapHint(); } }, 3500);
    const confirm = (left) => {
      if (state.apply !== a || a.i !== step) return;
      // Never confirm a point the map is only passing over. Snapp may also pull the pin to the nearest street once its
      // lookup of the first position returns; it does that once per move of its own, so sending the map again holds.
      if (!mapRestsOn(a.steps[step].c)) {
        if (left <= 0) return; // the manual guide stays
        if (state.map && !state.map.isMoving()) moveMapTo(a.steps[step].c, 300);
        setTimeout(() => confirm(left - 1), 500);
        return;
      }
      // the last point of a route with a stop is Snapp's second destination, which has a confirm button of its own
      const btn = a.steps[step].kind === 'origin' ? confirmButton(0) : (multiStop() && confirmButton(2)) || confirmButton(1);
      if (btn) { btn.click(); return; }
      try {
        const m = state.map, c = m.getCenter(), pt = m.project([c.lng, c.lat]), rect = m.getContainer().getBoundingClientRect();
        const x = rect.left + pt.x, y = rect.top + pt.y, el = document.elementFromPoint(x, y);
        if (pinTappable(el, y, m.getContainer())) tap(el);
      } catch (e) { /* the manual guide stays */ }
    };
    setTimeout(() => confirm(6), 500);
  }
  // The fallback confirm taps whatever sits at the map's centre, which should be Snapp's pin. Whatever the page shows
  // there, that tap must never land on our own UI, on Snapp's ride sheet, or on a control that requests, cancels or pays
  // for a ride. Outside the map itself only a plain element (the pin drawn over the map) qualifies: any button, link or
  // field there is something else, whatever its text says. When in doubt it does nothing and the rider is asked to tap the pin.
  const RIDE_ACTION = /درخواست|لغو|پرداخت/;
  const CONTROL = 'button,a,input,select,textarea,label,[role="button"],[role="link"],[role="menuitem"],[role="tab"],[role="checkbox"],[role="switch"]';
  function pinTappable(el, y, mapBox) {
    if (!el || (host && (el === host || host.contains(el)))) return false;
    if (sheetSeen && y >= lastSheet) return false;
    const control = el.closest(CONTROL);
    if (!control) return true;
    if (!mapBox || !mapBox.contains(control)) return false;
    return !RIDE_ACTION.test(C.normalizeFa(control.textContent));
  }
  function advanceApply(route) {
    const a = state.apply, s = a.steps[a.i];
    const p = s.kind === 'origin' ? route.points[0] : route.points[route.points.length - 1];
    if (C.distance(p, s.c) > 12) return;
    a.i++;
    if (a.i < a.steps.length) {
      a.phase = 'fly';
      setTimeout(() => { if (state.apply === a) doApplyStep(); }, 1100);
      return;
    }
    state.apply = null;
    state.applied = a.target;
    state.resultKey = routeKey(route); // the result now describes the applied route; keep showing it
    notify('اعمال شد. حالا برو سر نقطه جدید؛ قیمت تازه توی اسنپه.');
  }
  function cancelApply() { state.apply = null; emit(); }

  /* ---------------- UI ---------------- */
  const fa = (n) => Number(n).toLocaleString('fa-IR');
  const toman = (rial) => (isFinite(rial) ? fa(Math.round(rial / 10)) + ' تومان' : '—');
  const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const reach = (b) => C.reachText(b);
  const ROAD = { primary: 'خیابان', secondary: 'خیابان', tertiary: 'خیابان', minor: 'کوچه', service: 'کوچه' };
  function placeText(c) {
    if (c.approx) return `${fa(c.walk)} متر ${c.dir} (خط هوایی)`;
    const street = c.street || ROAD[c.cls] || 'خیابان';
    return c.crossed ? `اون‌ور ${street}` : `${street}، ${c.dir}`;
  }
  const ERR = {
    auth: `وارد حساب ${NAME} نیستی یا نشستت تموم شده. یه بار خارج شو و دوباره وارد شو.`,
    rate: `${NAME} موقتاً استعلام‌ها رو محدود کرده. چند دقیقه بعد دوباره امتحان کن.`,
    network: `${NAME} جواب نداد. اینترنت یا فیلترشکنت رو بررسی کن و دوباره امتحان کن.`,
    noprice: 'برای این مسیر قیمتی برنگشت. چند لحظه بعد دوباره امتحان کن.',
    budget: 'تعداد استعلام‌های مجاز این جستجو تموم شد.',
    nothing: 'یکی از مبدا یا مقصد رو باید بگردی.',
    unavailable: `${NAME} این سرویس رو برای این مسیر نداره.`,
    changed: `${NAME} چیزی رو عوض کرده و این نسخه دیگه درست قیمت نمی‌گیره. نسخه جدید رو نصب کن.`,
    slow: 'برای امنیت حسابت، جستجوی بعدی رو کمی بعد انجام بده.',
    unknown: 'خطای غیرمنتظره. دوباره امتحان کن.',
  };
  const errText = (code) => (ERR[code] || ERR.unknown) + (code === 'slow' && state.waitMin ? ` (حدود ${fa(state.waitMin)} دقیقه)` : '');
  function notify(msg) {
    if (NATIVE && NATIVE.toast) { try { NATIVE.toast(KEY, msg); return; } catch (e) {} }
    state.toast = msg; emit();
    setTimeout(() => { if (state.toast === msg) { state.toast = null; emit(); } }, 2600);
  }

  // Vazirmatn (SIL OFL 1.1, Persian subset), inlined by scripts/build.js so Snapp and Tapsi show the same type. It is
  // added from bytes, which no page font-src policy covers, and document fonts also apply inside the shadow root.
  const FONT_DATA = '__YEGHADAM_FONT__';
  const FONT = "Yeghadam, Vazirmatn, Tahoma, 'Segoe UI', sans-serif";
  (function loadFont() {
    if (FONT_DATA.charAt(0) === '_' || typeof FontFace !== 'function' || !document.fonts) return;
    try {
      const bin = atob(FONT_DATA), buf = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
      const face = new FontFace('Yeghadam', buf.buffer, { weight: '100 900', display: 'swap' });
      document.fonts.add(face);
      face.load().catch(() => {});
    } catch (e) {}
  })();
  // brand mark: a ring (you are here) and, one step over, a lime dot (cheaper). Same drawing as the app icon.
  const LOGO = `<svg class="lg" viewBox="0 0 24 24" aria-hidden="true"><rect width="24" height="24" rx="5.6" fill="#15192e"/><circle cx="7.9" cy="15.8" r="2.6" fill="none" stroke="#fff" stroke-width="1.3"/><circle cx="15.9" cy="8.7" r="4.6" fill="#c5f04a"/></svg>`;
  // Long press on a phone, right click with a mouse.
  // Phones get the panel as a bottom sheet over Snapp's ride sheet; wider screens keep it floating over the map.
  const phone = () => window.innerWidth < 640;
  const TOUCH = (() => { try { return matchMedia('(pointer:coarse)').matches; } catch (e) { return true; } })();

  // Line icons on a 24 grid, 2 px stroke.
  const svgIcon = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const ICON = {
    collapse: svgIcon('<path d="m18 15-6-6-6 6"/>'),
    down: svgIcon('<path d="m6 9 6 6 6-6"/>'),
    help: svgIcon('<circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>'),
    close: svgIcon('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>'),
    gear: svgIcon('<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>'),
    next: svgIcon('<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>'),
    prev: svgIcon('<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>'),
    again: svgIcon('<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>'),
    shield: svgIcon('<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>'),
    info: svgIcon('<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>'),
    alert: svgIcon('<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>'),
    check: svgIcon('<path d="M20 6 9 17l-5-5"/>'),
    clock: svgIcon('<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>'),
    lock: svgIcon('<rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>'),
    hand: svgIcon('<path d="M18 11V6a2 2 0 0 0-4 0"/><path d="M14 10V4a2 2 0 0 0-4 0v2"/><path d="M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/>'),
    tune: svgIcon('<path d="M20 7h-9"/><path d="M14 17H5"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>'),
    fall: svgIcon('<path d="M22 17h-6"/><path d="M22 17v-6"/><path d="m22 17-8.5-8.5-5 5L2 7"/>'),
    rise: svgIcon('<path d="M22 7h-6"/><path d="M22 7v6"/><path d="m22 7-8.5 8.5-5-5L2 17"/>'),
    walk: svgIcon('<path d="M4 16v-2.38C4 11.5 2.97 10.5 3 8c.03-2.72 1.49-6 4.5-6C9.37 2 10 3.8 10 5.5c0 3.11-2 5.66-2 8.68V16a2 2 0 1 1-4 0Z"/><path d="M20 20v-2.38c0-2.12 1.03-3.12 1-5.62-.03-2.72-1.49-6-4.5-6C14.63 6 14 7.8 14 9.5c0 3.11 2 5.66 2 8.68V20a2 2 0 1 0 4 0Z"/><path d="M16 17h4"/><path d="M4 13h4"/>'),
    pin: svgIcon('<path d="M20 10c0 5-5.54 10.19-7.4 11.8a1 1 0 0 1-1.2 0C9.54 20.19 4 15 4 10a8 8 0 0 1 16 0"/><circle cx="12" cy="10" r="3"/>'),
    origin: svgIcon('<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2" fill="currentColor"/>'),
  };
  const KIND_ICON = { origin: ICON.origin, dest: ICON.pin, both: ICON.pin };
  const note = (kind, html, icon) => `<div class="note ${kind}">${icon || { ok: ICON.check, w: ICON.alert, e: ICON.alert, i: ICON.info }[kind]}<div>${html}</div></div>`;

  const CSS = `
  :host{all:initial}
  *{box-sizing:border-box;font-family:${FONT};-webkit-tap-highlight-color:transparent;margin:0;padding:0}
  .w{--ink:#15192e;--ink2:#3a4058;--mute:#636982;--line:#e7e9ef;--soft:#f2f3f7;--soft2:#e9ebf1;--lime:#c5f04a;--lime0:#f6fbe4;--leaf:#3f6212;
    --warn:#fff4e0;--warnI:#7a4606;--err:#fdeceb;--errI:#8f1f1f;--lift:0 18px 40px -14px rgba(15,18,40,.38),0 2px 6px rgba(15,18,40,.08);
    direction:rtl;color:var(--ink);font-size:14px;line-height:1.6;font-family:${FONT};font-variant-numeric:tabular-nums}
  button{font:inherit;color:inherit;cursor:pointer;border:0;background:none;text-align:inherit}
  button:focus-visible,input:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
  ::selection{background:var(--lime);color:var(--ink)}
  svg{display:block}
  .lg{width:24px;height:24px;flex:none}

  /* --sheet is the top edge of Snapp's bottom sheet (prices, ride button), measured at run time: stay above it */
  .pn{position:fixed;top:calc(env(safe-area-inset-top,0px) + 60px);left:10px;z-index:2147483000;width:min(380px,calc(100vw - 20px));
    background:#fff;border-radius:20px;box-shadow:var(--lift);overflow:hidden;display:flex;flex-direction:column;
    max-height:calc(var(--sheet,50vh) - 70px - env(safe-area-inset-top,0px));min-height:150px;transform-origin:50% 100%}
  .pn.in{animation:rise .32s cubic-bezier(.16,1,.3,1)}
  @keyframes rise{from{opacity:.3;transform:translateY(10px) scale(.97)}}
  .hd{display:flex;align-items:center;gap:8px;padding:8px 6px 6px 14px;padding-inline-start:14px;padding-inline-end:6px}
  .name{font-size:15px;font-weight:800;letter-spacing:-.01em}
  .unoff{font-size:10.5px;font-weight:700;color:var(--mute);border:1px solid var(--line);border-radius:999px;padding:0 7px;line-height:18px}
  .sp{flex:1}
  .ic{display:grid;place-items:center;width:36px;height:36px;border-radius:12px;color:var(--ink2);flex:none}
  .ic:hover{background:var(--soft)}
  .ic svg{width:20px;height:20px}
  .bd{flex:1;min-height:0;overflow:auto;padding:2px 14px 14px;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:#d3d6df transparent}
  .dock{flex:none;padding:10px 14px 12px;border-top:1px solid var(--line);background:#fff}

  .lbl{display:flex;align-items:baseline;gap:6px;font-size:13px;font-weight:700;color:var(--ink2);margin:14px 0 7px}
  .lbl:first-child{margin-top:4px}
  .lbl small{font-size:12px;font-weight:500;color:var(--mute)}
  .seg{display:flex;gap:3px;padding:3px;background:var(--soft);border-radius:13px}
  .seg button{flex:1;min-width:0;min-height:38px;border-radius:10px;font-size:13.5px;font-weight:700;color:var(--ink2);text-align:center;transition:background .15s,color .15s}
  .seg button:hover{color:var(--ink)}
  .seg button.on{background:var(--ink);color:#fff;box-shadow:0 1px 2px rgba(15,18,40,.25)}
  .seg.sm button{min-height:34px;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding:0 3px}
  .seg.sm button.on{background:#fff;color:var(--ink);box-shadow:0 1px 3px rgba(15,18,40,.16)}
  .seg.sm + .seg.sm{margin-top:6px}
  .brow{display:flex;align-items:center;gap:8px;margin-top:6px}
  .brow>span{min-width:38px;flex:none;font-size:13px;font-weight:700;color:var(--ink2)}
  .brow .seg{flex:1;min-width:0}
  .brow .seg button{white-space:nowrap;padding:0 2px;font-size:13px}
  .btn{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;min-height:46px;border-radius:14px;font-size:15px;font-weight:800;
    background:var(--ink);color:#fff;text-align:center;transition:transform .12s,background .15s}
  .btn:active{transform:scale(.985)}
  .btn svg{width:18px;height:18px;color:var(--lime)}
  .btn:disabled{background:#c5c9d5;cursor:default}
  .btn:disabled svg{color:#fff}
  .btn.ghost{background:var(--soft);color:var(--ink);font-weight:700;min-height:42px}
  .btn.ghost svg{color:currentColor}
  .fine{display:flex;gap:6px;align-items:flex-start;font-size:12px;line-height:1.6;color:var(--mute);margin-top:10px}
  .fine svg{width:14px;height:14px;flex:none;margin-top:2px}

  .note{display:flex;gap:8px;align-items:flex-start;border-radius:12px;padding:9px 11px;font-size:13px;line-height:1.65;margin-top:8px;background:var(--lime0);color:#2b3a0c}
  .note svg{width:16px;height:16px;flex:none;margin-top:2px}
  .note.w{background:var(--warn);color:var(--warnI)}
  .note.e{background:var(--err);color:var(--errI)}
  .note.i{background:var(--soft);color:var(--ink2)}
  .lnk{display:inline;font-size:13px;font-weight:800;color:inherit;text-decoration:underline;text-decoration-thickness:1.5px;text-underline-offset:3px;padding:0 2px}

  .now{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px;margin:2px 0 4px}
  .now .seg{flex:1 1 100%;min-width:0;overflow-x:auto;scrollbar-width:none}
  .now .seg.sm + .seg.sm{margin:0}
  .base{flex:none;text-align:left;line-height:1.3}
  .now .base{order:-1;flex:1 1 100%;display:flex;justify-content:flex-start;align-items:baseline;gap:8px;text-align:right}
  .base small{display:block;font-size:11.5px;color:var(--mute)}
  .now .base small{display:inline}
  .base b{font-size:17px;font-weight:800}
  .age{font-size:12px;color:var(--mute);margin:2px 0}
  /* One-line status under the price: what changed and the one action, without a box. */
  .slim{display:flex;align-items:center;gap:6px;min-height:32px;font-size:12.5px;line-height:1.5;color:var(--mute)}
  .slim svg{width:14px;height:14px;flex:none}
  .slim span{flex:1;min-width:0}
  .slim.w{color:var(--warnI)}
  .peer + .slim{margin-top:6px} /* the row's rule needs room under it */
  .slim .spin{width:14px;height:14px;flex:none}
  .done{display:flex;gap:10px;align-items:center;margin-top:10px;padding:10px 10px 10px 12px;border-radius:14px;background:var(--soft)}
  .done .dic{display:grid;place-items:center;width:28px;height:28px;flex:none;border-radius:50%;background:var(--lime);color:var(--ink)}
  .done .dic svg{width:16px;height:16px;stroke-width:2.8}
  .done .dtx{flex:1;min-width:0}
  .done b{display:block;font-size:14px;font-weight:800;color:var(--ink);line-height:1.5}
  .done small{display:block;font-size:12px;line-height:1.55;color:var(--mute)}
  .done .pgo{background:#fff}
  .done .pgo:hover{background:var(--soft2)}
  .pgo.sm{min-height:32px;padding:0 10px;font-size:12px}
  /* The search in progress: the count over a thin bar, then placeholders shaped like cards. */
  .prog{margin-top:10px}
  .prog .pt{display:flex;align-items:baseline;justify-content:space-between;gap:8px;font-size:13px;font-weight:700;color:var(--ink2)}
  .prog .pt b{font-size:12.5px;font-weight:800;color:var(--ink);white-space:nowrap}
  .prog .pb{height:4px;margin-top:6px;border-radius:2px;background:var(--soft2);overflow:hidden}
  .prog .pb i{display:block;height:100%;border-radius:2px;background:var(--ink)}
  .sk{margin-top:8px;padding:11px 12px 10px;border-radius:16px;background:var(--soft)}
  .sk i{display:block;height:12px;border-radius:6px;background:linear-gradient(90deg,var(--soft2) 30%,#f7f8fb 50%,var(--soft2) 70%);background-size:300% 100%;animation:sk 1.4s ease-in-out var(--skd,0s) infinite}
  .sk .a,.sk .b{display:flex;align-items:center;gap:8px}
  .sk .a{height:28px}
  .sk .b{height:40px;margin-top:8px}
  .sk .a i:nth-child(1){width:24px;height:24px;border-radius:50%}
  .sk .a i:nth-child(2){width:88px;height:18px}
  .sk .a i:nth-child(3){width:68px;height:22px;border-radius:999px}
  .sk .a i:nth-child(4){width:48px;margin-inline-start:auto}
  .sk .b i:nth-child(1){width:46%}
  .sk .b i:nth-child(2){width:76px;height:40px;border-radius:10px;margin-inline-start:auto}
  @keyframes sk{from{background-position:100% 0}to{background-position:0 0}}
  /* The other service, on one row; it becomes the main answer (.hero) when it is the cheaper way to go. */
  .peer{display:flex;align-items:center;gap:10px;margin-top:8px;min-height:44px;padding:4px 4px 4px 0;border-bottom:1px solid var(--line)}
  .peer .pnm{flex:none;font-size:13px;font-weight:700;color:var(--ink2)}
  .pp{font-size:15px;font-weight:800;white-space:nowrap}
  .peer .sp{flex:1}
  .ps{flex:1;min-width:0;font-size:12.5px;color:var(--mute);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .peer .spin{width:14px;height:14px}
  .pgo{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:40px;padding:0 12px;border-radius:10px;background:var(--soft);color:var(--ink);font-size:12.5px;font-weight:800;white-space:nowrap;flex:none}
  .pgo:hover{background:var(--soft2)}
  .pgo svg{width:14px;height:14px}
  .pgo.main{background:var(--ink);color:#fff}
  .pgo.main svg{color:var(--lime)}
  .peer.ask{padding-block:8px}
  .peer.ask .pq{flex:1;min-width:0}
  .peer.ask .pq b{display:block;font-size:13.5px;font-weight:800}
  .peer.ask .pq small{display:block;font-size:12px;color:var(--mute);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .peer.hero{margin-top:10px;padding:10px 10px 10px 12px;border:0;border-radius:16px;background:var(--lime0);box-shadow:inset 0 0 0 1.5px var(--lime)}
  .peer.hero .hl{flex:1;min-width:0}
  .peer.hero .hn{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;font-size:13.5px;font-weight:800;color:var(--ink)}
  .peer.hero .df.dn{background:#fff;box-shadow:inset 0 0 0 1px rgba(63,98,18,.18)}
  .peer.hero .pp{display:block;margin-top:2px;font-size:20px;font-weight:900;line-height:1.4}
  .peer.hero .pp small{font-size:12px;font-weight:600;color:var(--mute);margin-inline-start:3px}
  .peer.hero .pgo{min-height:44px;padding:0 14px;font-size:13.5px}

  .card{display:flex;align-items:center;gap:4px;width:100%;margin-top:8px;padding:10px 8px 10px 12px;border-radius:16px;background:#fff;border:1.5px solid var(--line);cursor:pointer;transition:background .15s,border-color .15s,box-shadow .2s}
  .card:hover{border-color:#cfd3dd}
  .card.sel{background:#fff;border-color:var(--ink);box-shadow:0 8px 18px -10px rgba(15,18,40,.35)}
  .cb{display:flex;align-items:center;gap:10px;flex:1;min-width:0;text-align:start;border-radius:10px}
  .ct{display:block;flex:1;min-width:0;overflow:hidden}
  .n{width:24px;height:24px;flex:none;display:grid;place-items:center;border-radius:50%;border:2px solid var(--ink);background:#fff;font-size:12px;font-weight:800;line-height:1}
  .card.sel .n{background:var(--lime)}
  .l1{display:flex;flex-wrap:wrap;align-items:center;gap:2px 8px}
  .pr{flex:none;font-size:17px;font-weight:900;letter-spacing:-.01em;white-space:nowrap}
  .pr small{font-size:12px;font-weight:600;color:var(--mute);margin-inline-start:3px}
  .df{flex:none;display:inline-flex;align-items:center;height:22px;padding:0 9px;border-radius:999px;font-size:11.5px;font-weight:800;line-height:1;white-space:nowrap;background:var(--soft2);color:var(--ink2)}
  .df.dn{background:#e4f4ad;color:var(--leaf)}
  .df svg{width:13px;height:13px;flex:none;stroke-width:2.6;margin-inline-end:3px}
  .vh{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
  .l2{display:flex;align-items:center;gap:5px;margin-top:3px;font-size:12px;color:var(--mute);white-space:nowrap;overflow:hidden}
  .wk{display:inline-flex;align-items:center;gap:3px;flex:none;font-weight:700;color:var(--ink2)}
  .wk svg{width:13px;height:13px}
  .l2 b{flex:none;font-weight:700;color:var(--ink2)}
  .l2 .pl{min-width:0;overflow:hidden;text-overflow:ellipsis}
  .trip{display:block;margin-top:1px;font-size:11.5px;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .trip.up{color:var(--leaf)}
  .trip.dn{color:var(--warnI)}
  .card .x,.peer .x{display:grid;place-items:center;width:40px;height:40px;flex:none;border-radius:10px;color:var(--mute)}
  .card.sel .l2{display:block;white-space:normal;line-height:1.6}
  .card.sel .l2 > *{margin-inline-end:4px}
  .card .x:hover,.peer .x:hover{background:rgba(15,18,40,.06);color:var(--ink)}
  .card .x svg,.peer .x svg{width:16px;height:16px}
  .peer.ask .x{margin-inline-start:-6px}
  .go{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:40px;padding:0 12px;border-radius:10px;font-size:13px;font-weight:800;background:var(--ink);color:#fff;flex:none;white-space:nowrap}
  .go svg{width:14px;height:14px;color:var(--lime)}
  .nb{min-height:40px;padding:0 10px;border-radius:10px;font-size:12.5px;font-weight:700;color:var(--mute);flex:none;white-space:nowrap}
  .nb:hover{background:rgba(15,18,40,.06);color:var(--ink)}
  .pguide{margin-top:14px}
  .foot{margin-top:12px;padding-top:12px;border-top:1px solid var(--line)}
  .foot .acts{display:flex;gap:8px}
  .foot .acts .pgo{flex:1}
  .tb{display:inline-flex;align-items:center;gap:6px;min-height:34px;padding:0 10px;margin-inline-start:-10px;border-radius:10px;font-size:13px;font-weight:800;color:var(--ink)}
  .tb:hover{background:var(--soft)}
  .tb svg{width:16px;height:16px}
  .foot .fine{margin:10px 0 0}
  .ptitle{font-size:16px;font-weight:800;margin:2px 0 -4px}
  .psec{font-size:14px;font-weight:800;color:var(--ink);margin:18px 0 0;padding-top:12px;border-top:1px solid var(--line)}
  .ptitle + .psec{border-top:0;padding-top:0;margin-top:12px}
  .pnote{margin-top:4px}
  .fine + .prow{margin-top:10px;border-top:1px solid var(--line)} /* the switches start after the defaults, with a rule instead of a title */
  .prow{display:flex;align-items:center;gap:12px;padding:10px 0;border-bottom:1px solid var(--line)}
  .prow .pl{flex:1;min-width:0}
  .prow .pl b{display:block;font-size:14px;font-weight:800}
  .prow .pl small{display:block;margin-top:2px;font-size:12px;line-height:1.6;color:var(--mute)}
  .tg{position:relative;width:46px;height:28px;flex:none;border-radius:14px;background:var(--soft2);transition:background .15s}
  .tg i{position:absolute;top:3px;inset-inline-start:3px;width:22px;height:22px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(15,18,40,.3);transition:inset-inline-start .15s}
  .tg.on{background:var(--ink)}
  .tg.on i{inset-inline-start:21px}
  .ic.on{background:var(--soft)}

  .pill{position:fixed;top:calc(var(--sheet,50vh) - 58px);left:10px;z-index:2147483000;display:flex;align-items:center;gap:9px;max-width:calc(100vw - 20px);min-height:44px;
    padding-inline-start:6px;padding-inline-end:16px;border-radius:999px;background:var(--ink);color:#fff;font-size:14px;font-weight:800;white-space:nowrap;
    box-shadow:0 12px 26px -10px rgba(15,18,40,.6),0 2px 4px rgba(15,18,40,.16);transition:transform .12s}
  .pill:active{transform:scale(.97)}
  .pill .lg{width:32px;height:32px}
  .pill .lg rect{fill:#2a3050}
  .pill em{font-style:normal;color:var(--lime)}
  .pill.plain{background:#fff;color:var(--ink)}
  .pill.plain .lg rect{fill:var(--ink)}
  .pill.bad{background:#b42318}
  .pill.bad .lg rect{fill:#8f1c13}
  .pill .spin{margin:0 8px}

  .spin{width:16px;height:16px;flex:none;border-radius:50%;border:2px solid rgba(21,25,46,.16);border-top-color:var(--ink);animation:s .8s linear infinite}
  .pill .spin,.ab .spin{border-color:rgba(255,255,255,.25);border-top-color:var(--lime)}
  @keyframes s{to{transform:rotate(360deg)}}

  .ab{position:fixed;left:10px;top:calc(env(safe-area-inset-top,0px) + 60px);z-index:2147483003;width:min(380px,calc(100vw - 20px));background:var(--ink);color:#fff;
    border-radius:20px;padding:13px 16px 12px;box-shadow:0 18px 40px -12px rgba(15,18,40,.6);font-size:14px}
  .ab .top{display:flex;align-items:center;gap:7px;font-size:12.5px;font-weight:700;color:var(--lime)}
  .ab .top svg{width:16px;height:16px;flex:none}
  .ab .top .sp{flex:1}
  .ab .top .t{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .steps{display:flex;gap:4px}
  .steps i{width:6px;height:6px;border-radius:3px;background:rgba(255,255,255,.25)}
  .steps i.on{width:16px;background:var(--lime)}
  .steps{align-items:center}
  .steps small{font-size:11.5px;font-weight:700;color:#b8bdd0;margin-inline-end:4px}
  .steps i.done{background:rgba(197,240,74,.55)}
  .ab .msg{display:flex;align-items:center;gap:10px;margin-top:7px;font-size:15px;font-weight:700;line-height:1.55}
  .ab .msg b{color:var(--lime)}
  .ab .sub{margin-top:3px;font-size:12.5px;color:#b8bdd0}
  .ab .big{display:flex;align-items:center;flex-wrap:wrap;gap:4px 10px;margin-top:6px}
  .ab .big b{font-size:21px;font-weight:800;letter-spacing:-.01em}
  .ab .df{background:rgba(255,255,255,.12);color:#e4e7f1}
  .ab .df.dn{background:var(--lime);color:var(--ink)}
  .ab .sub .wk{display:inline-flex;align-items:center;gap:3px;color:#e4e7f1;font-weight:700}
  .ab .acts{display:flex;gap:8px;margin-top:12px}
  .ab .go{flex:1;min-height:40px;background:var(--lime);color:var(--ink)}
  .ab .go svg{color:var(--ink)}
  .ab .nb{min-height:40px;padding:0 16px;background:rgba(255,255,255,.1);color:#fff}
  .ab .nb:hover{background:rgba(255,255,255,.16)}
  .ring{position:fixed;z-index:2147483000;width:72px;height:72px;margin:-36px 0 0 -36px;border-radius:50%;border:3px solid var(--lime);pointer-events:none;animation:p 1.3s cubic-bezier(.16,1,.3,1) infinite}
  @keyframes p{0%{transform:scale(.45);opacity:1}100%{transform:scale(1.35);opacity:0}}

  .toast{position:fixed;top:calc(env(safe-area-inset-top,0px) + 14px);left:50%;transform:translateX(-50%);z-index:2147483006;display:flex;align-items:center;gap:8px;
    background:var(--ink);color:#fff;border-radius:14px;padding:10px 14px;font-size:13.5px;font-weight:600;max-width:calc(100vw - 32px);width:max-content;box-shadow:var(--lift)}
  .toast svg{width:16px;height:16px;flex:none;color:var(--lime)}

  .gd{position:fixed;inset:0;z-index:2147483005;display:flex;align-items:flex-end;justify-content:center;background:rgba(12,14,30,.55)}
  .gd.in{animation:dim .25s ease-out}
  @keyframes dim{from{background:rgba(12,14,30,0)}}
  .gs{width:100%;max-width:440px;max-height:calc(100% - 24px);overflow:auto;background:#fff;border-radius:24px 24px 0 0;padding:8px 20px calc(18px + env(safe-area-inset-bottom,0px));
    box-shadow:0 -12px 40px rgba(12,14,30,.25)}
  .gd.in .gs{animation:up .42s cubic-bezier(.16,1,.3,1)}
  @keyframes up{from{transform:translateY(40px)}}
  @media(min-width:640px){.gd{align-items:center}.gs{border-radius:24px;padding-bottom:18px}}
  .gtop{display:flex;align-items:center;gap:8px;height:44px}
  .gtop .name{font-size:14px}
  .gtop .ic{margin-inline-end:-8px}
  .art{height:170px;border-radius:18px;overflow:hidden;background:var(--soft)}
  .art svg{width:100%;height:100%;animation:swap .28s cubic-bezier(.16,1,.3,1)}
  @keyframes swap{from{opacity:.2;transform:translateX(-14px)}}
  .art .pulse{transform-box:fill-box;transform-origin:center;animation:p 1.6s cubic-bezier(.16,1,.3,1) infinite}
  .gtx{min-height:132px}
  .gs h2{font-size:19px;font-weight:800;letter-spacing:-.01em;line-height:1.45;margin-top:16px;text-wrap:balance}
  .gs p{font-size:14px;line-height:1.8;color:var(--ink2);margin-top:6px;max-width:60ch}
  .gl{list-style:none;margin-top:8px}
  .gl li{display:flex;gap:10px;align-items:flex-start;font-size:13.5px;line-height:1.7;color:var(--ink2);padding:6px 0}
  .gl li svg{width:18px;height:18px;flex:none;margin-top:3px;color:var(--ink)}
  .gl li + li{border-top:1px solid var(--line)}
  .gnav{display:flex;align-items:center;gap:8px;margin-top:16px}
  .dots{display:flex;gap:5px;flex:1}
  .dots i{width:7px;height:7px;border-radius:4px;background:var(--soft2);transition:background .3s}
  .dots i.on{width:20px;background:var(--ink)}
  .gnav .btn{width:auto;min-height:44px;padding:0 20px}
  .gnav .btn.ghost{padding:0 14px}
  .io{position:fixed;inset:0;z-index:2147483647;background:var(--ink);color:#fff;overflow:hidden;display:flex;justify-content:center}
  .io .glow{position:absolute;width:640px;height:640px;border-radius:50%;background:radial-gradient(circle,rgba(197,240,74,.15),rgba(197,240,74,0) 65%);left:-200px;bottom:-280px;pointer-events:none}
  .icol{position:relative;width:100%;max-width:460px;height:100%;display:flex;flex-direction:column;padding:calc(env(safe-area-inset-top,0px) + 18px) 24px calc(env(safe-area-inset-bottom,0px) + 18px)}
  .ib{display:flex;align-items:center;gap:10px;flex:none}
  .ib .lg{width:34px;height:34px}
  .ib .lg rect{fill:#262b47}
  .ib b{font-size:18px;font-weight:900}
  .ichip{font-size:12px;font-weight:700;color:var(--lime);border:1px solid rgba(197,240,74,.45);border-radius:999px;padding:1px 10px}
  .imain{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;padding-top:min(9vh,64px);scrollbar-width:none}
  .imain.note-page{padding-top:min(6vh,40px)}
  .io h1{font-size:clamp(30px,8.8vw,40px);font-weight:900;line-height:1.32;letter-spacing:-.02em;text-wrap:balance;animation:ri .6s cubic-bezier(.16,1,.3,1)}
  .io h1 em{font-style:normal;color:var(--lime)}
  .io p{margin-top:14px;font-size:16px;line-height:1.85;color:#b8bdd0;max-width:36ch}
  .iart{margin-top:28px;border-radius:22px;overflow:hidden;box-shadow:inset 0 0 0 1px rgba(255,255,255,.06);animation:ri .7s .06s cubic-bezier(.16,1,.3,1) backwards}
  .iart svg{width:100%;height:auto}
  .il{list-style:none;margin-top:18px}
  .il li{display:flex;gap:14px;align-items:flex-start;padding:13px 0;font-size:15px;line-height:1.75;color:#e4e7f1}
  .il li + li{border-top:1px solid rgba(255,255,255,.08)}
  .il i{width:32px;height:32px;flex:none;display:grid;place-items:center;border-radius:50%;border:1.5px solid rgba(197,240,74,.55);color:var(--lime)}
  .il i svg{width:16px;height:16px}
  .iact{flex:none;display:flex;flex-direction:column;gap:6px;padding-top:16px;min-height:141px}
  .iact .dots{flex:none;justify-content:center;margin-bottom:10px}
  .io .dots i{background:rgba(255,255,255,.2)}
  .io .dots i.on{background:var(--lime)}
  .btn.lime{background:var(--lime);color:var(--ink);min-height:52px;font-size:16px}
  .btn.lime svg{color:var(--ink)}
  .io button:focus-visible{outline-color:var(--lime)}
  .itx{min-height:44px;text-align:center;font-size:14px;font-weight:700;color:#b8bdd0;border-radius:12px}
  .itx:hover{color:#fff}
  @media(max-height:720px){.io h1{font-size:28px}.imain.note-page{padding-top:16px}.il{margin-top:10px}.il li{padding:8px 0;font-size:14px;line-height:1.65}.io p{font-size:15px;margin-top:10px}.iart{margin-top:18px}.btn.lime{min-height:48px}}
  @keyframes ri{from{opacity:.2;transform:translateY(14px)}}
  .grab{display:none}
  @media(max-width:639px){
    .pn{top:auto;bottom:0;left:0;width:100%;min-height:0;max-height:min(64vh,calc(100vh - 150px));border-radius:22px 22px 0 0;
      padding-bottom:env(safe-area-inset-bottom,0px);box-shadow:0 -14px 36px -14px rgba(15,18,40,.4),0 -1px 0 rgba(15,18,40,.06)}
    .pn.in{animation:sheet .4s cubic-bezier(.16,1,.3,1)}
    .grab{display:grid;place-items:center;width:100%;height:16px;flex:none;cursor:grab}
    .grab i{width:40px;height:4px;border-radius:2px;background:#d3d6df}
    .hd{padding-top:0}
    .bd{padding-bottom:16px}
  }
  /* Narrow phones: the fare unit is already on the price above, so the card drops it to keep one row. */
  @media(max-width:400px){
    .pr small{display:none}
  }
  @media(max-width:360px){
    .go{padding:0 10px}
    .card .x{width:32px}
  }
  @keyframes sheet{from{transform:translateY(48px)}}
  @media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
  `;

  let host, root, view, lastHTML = '', wasGuide = false, pillHeld = false;
  function mount() {
    if (host || !document.body) return;
    host = document.createElement('div');
    host.id = 'yeghadam-host';
    root = host.attachShadow({ mode: 'open' });
    const styleEl = document.createElement('style'); // parsed once; render() only replaces the markup
    styleEl.textContent = CSS;
    root.appendChild(styleEl);
    view = document.createElement('div');
    root.appendChild(view);
    document.body.appendChild(host);
    root.addEventListener('click', onClick);
    layout();
    root.addEventListener('keydown', (e) => {
      if (state.guide == null) return;
      if (e.key === 'Escape') closeGuide();
      else if (e.key === 'ArrowLeft') guideGo(1); // right to left: forward is to the left
      else if (e.key === 'ArrowRight') guideGo(-1);
    });
    // swipe between guide steps
    // hold the pill (touch) or right-click it (mouse) for the settings; the click that ends the hold is not an "open"
    let pillTimer = 0;
    root.addEventListener('touchstart', (e) => {
      clearTimeout(pillTimer);
      pillHeld = false;
      if (!(e.target.closest && e.target.closest('.pill'))) return;
      pillTimer = setTimeout(() => { pillHeld = true; openPrefs(); }, 600);
    }, { passive: true });
    for (const ev of ['touchend', 'touchmove', 'touchcancel']) root.addEventListener(ev, () => clearTimeout(pillTimer), { passive: true });
    root.addEventListener('contextmenu', (e) => {
      if (!(e.target.closest && e.target.closest('.pill'))) return;
      e.preventDefault();
      openPrefs();
    });
    let sx = null, sy = null;
    root.addEventListener('touchstart', (e) => {
      const t = e.touches.length === 1 ? e.touches[0] : null;
      sx = t && state.guide != null ? t.clientX : null;
      sy = t && state.sheet && phone() && e.target.closest && e.target.closest('.grab,.hd') ? t.clientY : null;
    }, { passive: true });
    root.addEventListener('touchend', (e) => {
      const t = e.changedTouches[0];
      if (sy != null && t.clientY - sy > 48) { sy = null; state.sheet = false; emit(); return; }
      sy = null;
      if (sx == null || state.guide == null) return;
      const dx = t.clientX - sx;
      sx = null;
      if (Math.abs(dx) > 48) guideGo(dx > 0 ? 1 : -1);
    }, { passive: true });
    render();
  }
  const emit = () => { try { render(); } catch (e) { console.error('[yeghadam]', e); } };

  // Top edge of Snapp's bottom sheet: the outermost full-width box under the bottom of the screen that starts below
  // the top fifth of it. 0 when there is none, -1 when our own panel is in the way.
  function sheetTop() {
    const w = window.innerWidth, h = window.innerHeight;
    let top = 0;
    for (let el = document.elementFromPoint(w / 2, h - 4); el && el !== document.body; el = el.parentElement) {
      if (el === host) return -1; // our own panel covers the bottom: keep the last measure
      const r = el.getBoundingClientRect();
      if (r.width >= w * 0.9 && r.top >= h * 0.2 && r.top < h - 60 && (!top || r.top < top)) top = r.top;
    }
    return top;
  }
  // lastSheet: the top edge used for layout (half the screen when no sheet was found); sheetSeen: a sheet was really found
  let lastSheet = 0, sheetSeen = false;
  function layout() {
    if (!host) return;
    const found = Math.round(sheetTop());
    if (found < 0) return;
    sheetSeen = found > 0;
    const t = found || Math.round(window.innerHeight / 2);
    if (Math.abs(t - lastSheet) < 2) return;
    lastSheet = t;
    host.style.setProperty('--sheet', t + 'px');
  }
  window.addEventListener('resize', () => layout());

  function render() {
    if (!root) return;
    if (!state.off) maybePeer();
    let html;
    if (state.off) html = '';
    else if (state.intro != null) html = `<div class="w">${introHTML()}</div>`;
    else {
      const main = state.guide != null ? guideHTML(!wasGuide) : state.sheet && !state.apply && !state.probe ? panelHTML() : pillHTML();
      const toast = state.toast ? `<div class="toast" role="status">${ICON.check}<span>${esc(state.toast)}</span></div>` : '';
      html = `<div class="w">${main}${state.guide != null ? '' : probeHTML() + applyHTML()}${toast}</div>`;
    }
    state.anim = false; // the panel's entrance plays once per opening
    wasGuide = state.guide != null && !state.off && state.intro == null;
    if (html === lastHTML) return;
    const sc = root.querySelector('.bd'), top = sc ? sc.scrollTop : 0;
    const act = root.activeElement, focusId = act && act.id, caret = act && act.selectionStart;
    view.innerHTML = html;
    lastHTML = html;
    if (state.intro != null) { const b = root.getElementById('inext'); if (b) try { b.focus({ preventScroll: true }); } catch (e) {} }
    const s2 = root.querySelector('.bd');
    if (s2) s2.scrollTop = top;
    if (focusId) {
      const el = root.getElementById(focusId);
      if (el) { el.focus(); try { el.setSelectionRange(caret, caret); } catch (e) {} }
    }
    positionTapHint();
  }

  // The price page is up while Snapp shows both labelled markers on a visible map. Leaving it (back, clearing the
  // destination, another page) removes them, so the pill and panel go with it. Without the map (it was not found),
  // fall back to how recent the route is.
  function routeOnScreen() {
    if (TAPSI) return !!state.route && onTapsiPreview();
    const map = state.map;
    // A route restored from the last visit must not show the pill over Snapp's own loading screen: with or without the
    // map, the page counts as the price page only once both labelled markers are really on screen.
    if (map) {
      try {
        const el = map.getContainer();
        if (!document.contains(el) || !el.offsetWidth || !el.offsetHeight) return false;
      } catch (e) { return false; }
    }
    const shown = (kind) => [...document.querySelectorAll('.mapboxgl-marker')].some((m) => m.getClientRects().length && C.normalizeFa(m.textContent).includes(LABEL[kind]));
    return !!state.route && shown('origin') && shown('dest');
  }
  const onPricePage = () => routeOnScreen();
  const resultFresh = () => state.result && state.result.base && Date.now() - state.result.at < 5 * 60 * 1000;

  // one-line status, shown in the collapsed pill and the panel header
  function status() {
    const r = state.result;
    if (state.running) {
      const done = r ? r.requests : 0, total = r && r.planned ? r.planned : 0;
      return { cls: '', spin: true, text: `در حال بررسی ${total ? fa(done) + ' از ' + fa(total) : '…'}` };
    }
    if (state.compat) return { cls: 'bad', text: 'یه‌قدم: نسخه جدید لازمه' };
    if (state.error) return { cls: 'bad', text: 'یه‌قدم: خطا، بزن تا ببینی' };
    if (state.applied) return { cls: '', text: 'اعمال شد' };
    if (resultFresh() && priceMoved()) return { cls: '', text: 'قیمت عوض شد، دوباره بگرد' };
    if (resultFresh()) {
      const top = currentCards();
      if (top.length) {
        const best = top.reduce((a, b) => (b.saving > a.saving ? b : a));
        return { cls: '', html: `<em>${toman(best.saving)}</em> ارزون‌تر، ${fa(best.c.walk)} متر پیاده` };
      }
      return { cls: 'plain', text: 'همین‌جا بهترینه' };
    }
    if (onPricePage()) return { cls: '', text: 'ارزون‌ترش کن' };
    return null;
  }
  function pillHTML() {
    if (state.apply || state.probe || !signedIn() || !onPricePage()) return '';
    const s = status();
    if (!s) return '';
    // no aria-label: the status on the button is its name, so a screen reader hears the saving, not just "open"
    return `<button class="pill ${s.cls}" data-a="open">${s.spin ? '<span class="spin"></span>' : LOGO}<span>${s.html || esc(s.text)}</span></button>`;
  }

  function serviceSwitch(prices, names) {
    const ids = Object.keys(prices || {}).map(Number);
    if (ids.length < 2) return '';
    return `<div class="seg sm" role="group" aria-label="سرویس">${ids.map((id) => `<button class="${sid() === id ? 'on' : ''}" data-a="svc" data-k="${id}" aria-pressed="${sid() === id}">${esc(names[id] || id)}</button>`).join('')}</div>`;
  }

  function setupHTML() {
    const offered = bikeOffered() ? (state.snapp.categories || []).filter((c) => c.id === CAR || c.id === BIKE) : [];
    const cats = offered.length > 1 ? `<div class="seg sm" role="group" aria-label="نوع سفر">${offered.map((c) => `<button class="${cat() === c.id ? 'on' : ''}" data-a="cat" data-k="${c.id}" aria-pressed="${cat() === c.id}">${esc(c.name)}</button>`).join('')}</div>` : '';
    const sw = cat() === CAR && state.snapp ? serviceSwitch(state.snapp.prices, state.snapp.names) : '';
    const pick = cats || sw ? `<div class="lbl">مقایسه با</div>${cats}${sw}` : '';
    return `<div class="lbl">تا کجا حاضری پیاده بری؟</div>
      ${budgetRows()}
      ${pick}`;
  }
  const secsText = () => `${fa(depth().secs[0])} تا ${fa(depth().secs[1])} ثانیه`;
  // The walking-distance rows, shared by the search setup and the settings view.
  function budgetRows() {
    const row = (end, label) => `<div class="brow"><span${multiStop() ? ' style="min-width:58px"' : ''}>${label}</span><div class="seg" role="group" aria-label="فاصله پیاده‌روی از ${label}">${[0].concat(BUDGETS).map((b) => `<button class="${settings.budgets[end] === b ? 'on' : ''}" data-a="budget" data-k="${end}:${b}" aria-pressed="${settings.budgets[end] === b}"${b ? '' : ` aria-label="${label} همین‌جا بمونه"`}>${b ? fa(b) + ' متر' : 'همین‌جا'}</button>`).join('')}</div></div>`;
    return `${row('origin', 'مبدا')}${row('dest', endName('dest'))}${multiStop() ? `<div class="fine">${ICON.info}<span>مسیرت مقصد دوم هم داره. فقط مبدا و مقصد آخر جابه‌جا می‌شن، توقف وسط سر جاشه.</span></div>` : ''}`;
  }
  // Settings: everything a rider may want to change outside a search, in one place.
  function prefsHTML() {
    const sw = (a, on, label, sub) => `<div class="prow"><div class="pl"><b id="pl-${a}">${label}</b>${sub ? `<small>${sub}</small>` : ''}</div>
      <button class="tg${on ? ' on' : ''}" data-a="${a}" role="switch" aria-checked="${on}" aria-labelledby="pl-${a}"><i></i></button></div>`;
    const d = depth();
    // These are what every search starts with; the chips before "find" change the same values, so say so plainly.
    let h = `<div class="psec">پیش‌فرض هر جستجو</div>
      <div class="fine pnote">${ICON.info}<span>هر جستجو با همین‌ها شروع می‌شه. قبل از «پیدا کن» هم می‌تونی عوضشون کنی.</span></div>
      <div class="lbl">تا کجا حاضری پیاده بری؟</div>${budgetRows()}`;
    h += `<div class="lbl">عمق جستجو</div><div class="seg" role="group" aria-label="عمق جستجو">${Object.keys(DEPTH).map((k) => `<button class="${settings.depth === k ? 'on' : ''}" data-a="depth" data-k="${k}" aria-pressed="${settings.depth === k}">${DEPTH[k].label}</button>`).join('')}</div>
      <div class="fine">${ICON.clock}<span>تا ${fa(d.max)} استعلام، حدود ${secsText()}. ${settings.depth === 'quick' ? 'نقطه‌های کمتری بررسی می‌شه.' : 'بیشترین شانس برای قیمت ارزون‌تر.'}</span></div>`;
    h += `<div class="lbl">کدوم نقطه‌های ارزون‌تر رو نشون بدم؟</div><div class="seg" role="group" aria-label="کدوم نقطه‌های ارزون‌تر رو نشون بدم">${Object.keys(WORTH_LABEL).map((k) => `<button class="${settings.worth === k ? 'on' : ''}" data-a="worth" data-k="${k}" aria-pressed="${settings.worth === k}">${WORTH_LABEL[k]}</button>`).join('')}</div>
      <div class="fine">${ICON.info}<span>${WORTH_NOTE[settings.worth]}</span></div>`;
    h += sw('auto', settings.auto, 'جستجوی خودکار', 'وقتی مسیر رو تأیید کردی، خودش می‌گرده.');
    if (!NO_PEER) h += sw('peerSet', settings.peer === 'on', `قیمت ${PEER_NAME} هم بیاد`, `با حساب خودت توی ${PEER_NAME} قیمت همین مسیر رو می‌پرسه.`);
    h += `<div class="fine">${ICON.shield}<span>برای امنیت حسابت، تعداد جستجوها در هر ساعت محدوده؛ جستجوی خودکار هم همین محدودیت رو داره.</span></div>`;
    h += `<button class="tb pguide" data-a="guide">${ICON.help}راهنمای یه‌قدم</button>`;
    return h;
  }
  const runButton = () => `<button class="btn" data-a="run" ${state.route ? '' : 'disabled'}>پیدا کن${ICON.next}</button>`;

  const KIND = (k) => (k === 'both' ? 'هر دو' : endName(k));
  function placeShort(c) {
    if (c.kind === 'both') return `${placeText(c.origin)} / ${placeText(c.dest)}`;
    return placeText(c) + (c.twin ? ' (قیمت تازه)' : '');
  }
  // The service's own trip estimate moves in whole minutes, so a change of one minute is noise: only two or more show.
  function tripText(c) {
    const d = C.tripChange(state.result, c, sid());
    if (d == null || Math.abs(d) < 2) return '';
    return `<span class="trip ${d < 0 ? 'up' : 'dn'}">سفر ${fa(Math.abs(d))} دقیقه ${d < 0 ? 'کوتاه‌تر' : 'طولانی‌تر'}</span>`;
  }
  // Two lines: the final price with the saving, then the walk and where it is. Dismiss is a small cross, apply the button.
  function cardHTML(k, i) {
    const c = k.c, on = c === state.selected, id = esc(c.id);
    return `<div class="card${on ? ' sel' : ''}" data-a="pick" data-k="${id}" role="group" aria-label="پیشنهاد ${fa(i + 1)}">
      <button class="cb" data-a="pick" data-k="${id}" aria-pressed="${on}"><span class="n">${fa(i + 1)}</span><span class="ct">
        <span class="l1"><span class="pr">${fa(Math.round(k.price / 10))}<small>تومان</small></span>${delta(k.saving)}</span>
        <span class="l2"><span class="wk">${ICON.walk}${fa(c.walk)} متر</span><span aria-hidden="true">·</span><b>${KIND(c.kind)}:</b><span class="pl">${esc(placeShort(c))}</span></span>${tripText(c)}</span></button>
      <button class="x" data-a="dismiss" data-k="${id}" aria-label="نمی‌رم" title="این پیشنهاد رو نشون نده">${ICON.close}</button><button class="go" data-a="apply" data-k="${id}">اعمال${ICON.next}</button>
    </div>`;
  }

  // Tapsi's own page re-quotes the open route every few seconds, so its current price costs nothing to read. Snapp's page
  // does not, so there the search-time numbers are all there is.
  // True when the live price of the searched route is no longer the price the search started from.
  function priceMoved() {
    const r = state.result;
    if (!TAPSI || !r || !r.base || state.applied) return false;
    const live = livePrice(sid());
    return !!live && Math.abs(live - C.priceOf(r.base, sid())) >= C.MIN_SAVING;
  }
  // The price of the route that is open now. Tapsi's page re-quotes it all the time. Snapp's page only quotes it once,
  // but after an apply that one quote is the only price that describes the new route: the search-time price belongs to
  // the old one.
  function livePrice(s) {
    const q = state.snapp;
    if (!q || !state.route || q.key !== routeKey(state.route) || !q.prices[s]) return null;
    return TAPSI || state.applied ? q.prices[s] : null;
  }

  // The quoted price of service s for the open route, before any search.
  function quotedPrice(s) {
    const q = state.snapp;
    return q && q.prices && q.prices[s] && (!TAPSI || (state.route && q.key === routeKey(state.route))) ? q.prices[s] : null;
  }
  const nowHTML = (p) => (p ? `<div class="now"><div class="base"><small>قیمت الان</small><b>${toman(p)}</b></div></div>` : '');
  // This service's price as the panel shows it as the current price: the result's on the result screen (live when the page
  // re-quotes), otherwise the page's latest quote. The other service is compared with this same number.
  function ownPrice() {
    const r = state.result, s = sid();
    const p = r && r.base && (!state.setup || state.running) ? livePrice(s) || C.priceOf(r.base, s)
      : quotedPrice(s) || (r && r.base && resultFresh() ? C.priceOf(r.base, s) : null);
    return isFinite(p) && p > 0 ? p : null;
  }
  // The other service's price for this route, when it beats every card here: then it is the answer, not a footnote.
  // No walking is involved, so any real saving counts.
  function peerWins(cs) {
    const p = state.peer, own = ownPrice();
    if (NO_PEER || settings.peer !== 'on' || !p || p.status !== 'ok' || !own || !state.route || p.key !== routeKey(state.route)) return false;
    if (own - p.price < C.MIN_SAVING) return false;
    return !cs.length || cs.every((k) => p.price < k.price);
  }
  // How one price compares with another. Cards and the other service use this same chip.
  // A falling line and the amount; the words stay for screen readers only. d > 0 means cheaper.
  const delta = (d) => (Math.abs(d) < C.MIN_SAVING ? '<span class="df">هم‌قیمت</span>'
    : `<span class="df${d > 0 ? ' dn' : ''}">${d > 0 ? ICON.fall : ICON.rise}${fa(Math.round(Math.abs(d) / 10))}<span class="vh"> تومان ${d > 0 ? 'ارزون‌تر' : 'گرون‌تر'}</span></span>`);
  // mode: 'setup' before a search, 'row' under the result, 'hero' when it wins. Cheaper before a search leads too.
  function peerHTML(mode) {
    const p = state.peer;
    if (NO_PEER || state.running || cat() !== CAR || !state.route || !signedIn() || settings.peer === 'off') return '';
    // Asking the other service uses the rider's account there, so it starts only after a yes, which is remembered.
    if (settings.peer !== 'on') {
      return `<div class="peer ask" role="group" aria-label="مقایسه با ${PEER_NAME}"><span class="pq"><b>مقایسه با ${PEER_NAME}</b><small>قیمت همین مسیر، با حساب خودت</small></span>
        <button class="pgo main" data-a="peerOn">مقایسه کن</button><button class="x" data-a="peerOff" aria-label="نه، لازم نیست" title="نه، لازم نیست">${ICON.close}</button></div>`;
    }
    if (!p || p.key !== routeKey(state.route)) return '';
    const own = ownPrice(), diff = p.status === 'ok' && own ? own - p.price : 0;
    const open = (label, main) => `<button class="pgo${main ? ' main' : ''}" data-a="peerOpen" aria-label="باز کردن ${PEER_NAME} با همین مسیر">${label}${ICON.next}</button>`;
    const row = (body, aside) => `<div class="peer" role="group" aria-label="${PEER_NAME}، همین مسیر">${body}<span class="sp"></span>${aside}</div>`;
    if (p.status === 'loading') return slim('', `قیمت ${PEER_NAME} رو می‌گیرم…`, '<span class="spin"></span>');
    if (p.status === 'auth') return row(`<span class="ps">وارد ${PEER_NAME} نشدی.</span>`, open(`ورود به ${PEER_NAME}`));
    if (p.status === 'closed') return row(`<span class="ps">${p.why === 'unreachable' ? `${PEER_NAME} جواب نداد.` : `${PEER_NAME} باز نیست.`}</span>`, open(`باز کردن ${PEER_NAME}`));
    if (p.status !== 'ok') return row(`<span class="ps">${PEER_NAME} قیمتی نداد.</span>`, `<button class="pgo" data-a="peerRefresh">دوباره بپرس</button>`);
    if (mode === 'hero' || (mode === 'setup' && diff >= C.MIN_SAVING)) {
      return `<div class="peer hero" role="group" aria-label="${PEER_NAME} ارزون‌تره"><div class="hl"><span class="hn">قیمت ${PEER_NAME}${delta(diff)}</span>
        <b class="pp">${fa(Math.round(p.price / 10))}<small>تومان</small></b></div>${open(`با ${PEER_NAME} برو`, true)}</div>`;
    }
    // dearer or the same: the same row; the rider may still prefer the other service
    return row(`<span class="pnm">${PEER_NAME}</span><b class="pp">${fa(Math.round(p.price / 10))}</b>${own ? delta(diff) : ''}`, open(`با ${PEER_NAME} برو`));
  }

  // Why the cards may no longer hold, the most important reason only. No search starts by itself: each one counts
  // toward the rider's limits, so the dock offers it instead.
  function staleText() {
    const r = state.result;
    if (!r || !r.base || state.running || state.applied) return '';
    if (priceMoved()) return `قیمت الان ${toman(livePrice(sid()))} شده؛ پیشنهادها قدیمی‌ان.`;
    if (r.drift && Math.abs(r.drift) >= C.MIN_SAVING) return `قیمت وسط جستجو ${toman(Math.abs(r.drift))} ${r.drift > 0 ? 'گرون' : 'ارزون'} شد.`;
    const age = Math.floor((Date.now() - r.at) / 60000);
    return age >= 5 ? `این قیمت‌ها مال ${fa(age)} دقیقه پیشن.` : '';
  }
  const slim = (kind, html, icon) => `<div class="slim ${kind}">${icon || ICON.info}<span>${html}</span></div>`;
  function resultHTML() {
    const r = state.result, s = sid();
    let h = '';
    const bp = C.priceOf(r.base, s);
    const live = livePrice(s);
    const sw = serviceSwitch(r.base.prices, r.names);
    const cs = state.applied && live ? [] : C.cards(r, s, 3, cardRule());
    const hero = !state.running && peerWins(cs);
    h += `<div class="now">${sw}<div class="base"><small>قیمت الان</small><b>${toman(live || bp)}</b></div></div>`;
    h += peerHTML(hero ? 'hero' : 'row'); // the other service's price sits right under the price it is compared with
    if (state.applied && live) {
      // the search described the route before the change; what matters now is the live price of the applied point
      const saved = bp - live;
      h += slim('', `اعمال شد${saved >= C.MIN_SAVING ? `؛ ${toman(saved)} کمتر از قبل` : ''}.`, ICON.check);
      return h;
    }
    const old = staleText();
    if (old) h += slim('w', old, ICON.clock);
    else if (r.baseLock && r.twin && !state.running && !hero) {
      const left = Math.round(r.baseLock.left - (Date.now() - r.baseLock.at) / 1000);
      const now = C.priceOf(r.twin, s);
      if (left > 0 && now - bp >= C.MIN_SAVING) h += slim('', `قیمتت تا ${fa(Math.ceil(left / 60))} دقیقه قفله و از الان ارزون‌تره.`, ICON.lock);
      else if (bp - now >= C.MIN_SAVING) h += slim('', 'قیمت الان ارزون‌تره؛ پین رو یه کم جابه‌جا کن.', ICON.lock);
    }
    if (!old && (r.approx.origin || r.approx.dest)) h += slim('w', 'فاصله‌ها خط هوایی‌ان؛ قبل از اعمال روی نقشه ببین.', ICON.alert);
    // cards the rider's rule held back, opened on request: say why they were hidden and where that is set
    if (cs.length && showingAll()) h += `<div class="slim">${ICON.info}<span>کمتر از حدیه که توی تنظیمات گذاشتی.</span><button class="pgo sm" data-a="prefs">تنظیمات</button></div>`;
    if (cs.length) h += cs.map(cardHTML).join('');
    else if (!state.running) {
      const spread = r.origins.concat(r.dests).filter((c) => isFinite(C.priceOf(c, s))).reduce((m, c) => Math.max(m, Math.abs(C.priceOf(c, s) - bp)), 0);
      // A small saving that did not make a card is still worth naming: the search looked and chose not to bother you.
      const low = C.bestOf(r.origins.concat(r.dests).filter((c) => !c.dismissed), s);
      const small = low && bp - C.priceOf(low, s) >= C.MIN_SAVING ? low : null;
      const sub = small ? `یه نقطه ${toman(bp - C.priceOf(small, s))} ارزون‌تره، با ${fa(small.walk)} متر پیاده‌روی.`
        : `${fa(r.origins.length + r.dests.length)} نقطه‌ی اطراف رو گشتم.${spread < 2 * C.MIN_SAVING ? ' این ساعت قیمت‌ها تقریباً یکیه.' : ''}`;
      h += hero ? slim('', 'اطرافت نقطه‌ی ارزون‌تری نبود.', ICON.check)
        : `<div class="done" role="status"><i class="dic">${ICON.check}</i><div class="dtx"><b>جای خودت بهترینه</b><small>${sub}</small></div>${small ? '<button class="pgo" data-a="showAll">نمایش پیشنهاد</button>' : ''}</div>`;
    }
    return h;
  }
  // The search in progress: one line with the count and a bar, then placeholders shaped like the cards that replace
  // them, so the panel keeps its height when they arrive.
  function progressHTML(done, total, cards) {
    const pct = Math.min(1, done / Math.max(1, total)) * 100;
    const bone = '<div class="sk"><div class="a"><i></i><i></i><i></i><i></i></div><div class="b"><i></i><i></i></div></div>';
    return `<div class="prog" role="status" aria-live="polite"><div class="pt"><span>نقطه‌های اطراف رو می‌سنجم</span><b>${fa(done)} از ${fa(total)}</b></div>
      <div class="pb"><i style="width:${pct.toFixed(1)}%"></i></div></div>${cards ? '' : `<div aria-hidden="true" style="--skd:-${(Date.now() % 1400) / 1000}s">${bone.repeat(2)}</div>`}`;
  }

  /* ---------------- first run ---------------- */
  // Full-screen navy, like the app's banners: one idea per screen, a big headline with one lime word.
  const NOTICE = [
    [ICON.info, `یه‌قدم برنامه‌ی رسمی ${NAME} نیست و هیچ ربطی بهش نداره.`],
    [ICON.shield, `فقط قیمت می‌پرسه، با حساب خودت و روی دستگاه خودت. هیچ‌وقت سفر درخواست یا لغو نمی‌کنه و اطلاعاتت جز به خود اسنپ و تپسی جایی فرستاده نمی‌شه.`],
    [ICON.check, `قیمت ${PEER_NAME} رو فقط وقتی اجازه بدی می‌پرسه. قیمت نهایی همونیه که ${NAME} موقع درخواست سفر نشون می‌ده.`],
    [ICON.alert, `بعیده، ولی ممکنه ${NAME} استعلام خودکار رو خلاف قوانینش بدونه و حسابت رو محدود کنه. استفاده با مسئولیت خودته.`],
  ];
  const introArt = () => `<rect width="320" height="190" fill="#1d2240"/><path d="M0 92H320" stroke="#262c4d" stroke-width="18"/><path d="M110 0V190M228 0V190" stroke="#262c4d" stroke-width="10"/>
    <path d="M78 92H194" stroke="#fff" stroke-opacity=".6" stroke-width="3.5" stroke-linecap="round" stroke-dasharray="0.5 8"/>
    <circle cx="62" cy="92" r="12" fill="#1d2240" stroke="#fff" stroke-width="3.5"/><circle cx="212" cy="92" r="15" fill="#c5f04a"/>
    <g transform="translate(62 50)"><rect x="-40" y="-16" width="80" height="30" rx="10" fill="#262c4d"/>${T(0, 5, fa(85000), 13, 700, '#b8bdd0')}<path d="M-26 0H26" stroke="#b8bdd0" stroke-width="1.5"/></g>
    <g transform="translate(212 48)"><rect x="-46" y="-17" width="92" height="32" rx="11" fill="#c5f04a"/>${T(0, 5, fa(72000), 14, 800, '#15192e')}</g>
    <g transform="translate(137 122)"><rect x="-32" y="-13" width="64" height="22" rx="11" fill="#262c4d"/>${T(0, 3, fa(40) + ' متر', 11, 700, '#e4e7f1')}</g>
    <g transform="translate(160 162)"><rect x="-128" y="-17" width="256" height="34" rx="17" fill="#15192e" stroke="#2f3658"/><text y="5" font-size="12.5" font-weight="700" fill="#fff" text-anchor="middle" direction="rtl" unicode-bidi="embed" font-family="${FONT}">${toman(130000)} ارزون‌تر، ${fa(40)} متر پیاده</text></g>`;
  function introHTML() {
    const notice = state.intro === 1;
    const dots = state.review ? '' : `<span class="dots" aria-label="صفحه ${fa(state.intro + 1)} از ${fa(2)}"><i class="${notice ? '' : 'on'}"></i><i class="${notice ? 'on' : ''}"></i></span>`;
    const body = notice
      ? `<h1 id="it">قبل از شروع،<br><em>اینو بدون</em></h1><ul class="il">${NOTICE.map(([ic, t]) => `<li><i>${ic}</i><span>${t}</span></li>`).join('')}</ul>`
      : `<h1 id="it">یه قدم راه برو،<br><em>ارزون‌تر</em> سوار شو</h1>
        <p>یه‌قدم چند نقطه‌ی نزدیکت رو از ${NAME} قیمت می‌گیره و ارزون‌ترها رو نشونت می‌ده: چقدر ارزون‌تر، چند متر پیاده. تصمیم با خودته.</p>
        <div class="iart"><svg viewBox="0 0 320 190" direction="ltr" aria-hidden="true">${introArt()}</svg></div>`;
    const acts = !notice ? `<button class="btn lime" id="inext" data-a="introNext">بعدی${ICON.next}</button>`
      : state.review ? `<button class="btn lime" id="inext" data-a="reviewClose">بستن</button>`
      : `<button class="btn lime" id="inext" data-a="accept">فهمیدم، قبول دارم</button><button class="itx" data-a="decline">نه، ممنون</button>`;
    return `<div class="io" role="dialog" aria-modal="true" aria-labelledby="it"><div class="glow"></div><div class="icol">
      <div class="ib">${LOGO}<b>یه‌قدم</b><span class="sp"></span><span class="ichip">غیررسمی</span></div>
      <div class="imain${notice ? ' note-page' : ''}">${body}</div><div class="iact">${dots}${acts}</div></div></div>`;
  }
  function acceptNotice() {
    try { localStorage.setItem(CONSENT_KEY, JSON.stringify({ v: NOTICE_V, at: Date.now() })); } catch (e) {}
    try { if (NATIVE && NATIVE.setConsent) NATIVE.setConsent(KEY, NOTICE_V); } catch (e) {}
    settings.seenIntro = true; saveSettings();
    state.intro = null; introOpen(false); emit();
  }
  // Android closes the app and asks again next time; in the browser the page stays plain Snapp until it reloads.
  function declineNotice() {
    try { if (NATIVE && NATIVE.decline) { NATIVE.decline(KEY); return; } } catch (e) {}
    state.intro = null; state.off = true; introOpen(false); emit();
  }

  /* ---------------- guide ---------------- */
  // Seven short steps, each drawn with the same parts the rider will see: Snapp's map, our pill, panel and cards.
  // Persian text that starts at x and runs leftwards, kept in reading order even when it mixes words and digits
  const RT = (x, y, s, size, weight, fill) => `<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" fill="${fill}" direction="rtl" unicode-bidi="embed" text-anchor="start" font-family="${FONT}">${s}</text>`;
  const T = (x, y, s, size, weight, fill, anchor) => `<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor || 'middle'}" font-family="${FONT}">${s}</text>`;
  const MAPBG = `<rect width="320" height="170" fill="#eceee6"/><g fill="#e0e3d8"><rect x="12" y="10" width="86" height="54" rx="6"/><rect x="118" y="10" width="92" height="54" rx="6"/><rect x="230" y="10" width="80" height="54" rx="6"/><rect x="12" y="96" width="86" height="66" rx="6"/><rect x="118" y="96" width="92" height="66" rx="6"/><rect x="230" y="96" width="80" height="66" rx="6"/></g><path d="M0 80H320" stroke="#fff" stroke-width="16"/><path d="M108 0V170M220 0V170" stroke="#fff" stroke-width="9"/>`;
  const SNAPPIN = (x, y) => `<path d="M${x} ${y}c-9-11-14-18-14-25a14 14 0 0 1 28 0c0 7-5 14-14 25z" fill="#15192e"/><circle cx="${x}" cy="${y - 25}" r="5" fill="#fff"/>`;
  const GUIDE_ALL = [
    { t: 'یه قدم اون‌ورتر، ارزون‌تر',
      d: `قیمت ${NAME} برای دو نقطه نزدیک به هم گاهی چند هزار تومان فرق داره. یه‌قدم نقطه‌های اطراف مبدا و مقصدت رو قیمت می‌گیره و ارزون‌ترها رو نشونت می‌ده.`,
      art: () => `${MAPBG}<path d="M72 80H172" stroke="#15192e" stroke-width="3.5" stroke-linecap="round" stroke-dasharray="0.5 8"/><circle cx="58" cy="80" r="11" fill="#fff" stroke="#15192e" stroke-width="3.5"/><circle cx="188" cy="80" r="13" fill="#c5f04a" stroke="#15192e" stroke-width="2.5"/>
        <g transform="translate(58 42)"><rect x="-38" y="-16" width="76" height="30" rx="10" fill="#fff" stroke="#d9dce4"/>${T(0, 5, fa(85000), 13, 700, '#636982')}<path d="M-24 0H24" stroke="#636982" stroke-width="1.5"/></g>
        <g transform="translate(188 40)"><rect x="-44" y="-17" width="88" height="32" rx="11" fill="#15192e"/>${T(0, 5, fa(72000), 14, 800, '#c5f04a')}</g>
        <g transform="translate(122 106)"><rect x="-30" y="-13" width="60" height="22" rx="11" fill="#fff"/>${T(0, 3, fa(40) + ' متر', 11, 700, '#3a4058')}</g>` },
    { t: `اول مسیرت رو توی ${NAME} بزن`,
      d: 'مبدا و مقصد رو مثل همیشه انتخاب کن. وقتی قیمت‌ها اومد، دکمه «ارزون‌ترش کن» بالای قیمت‌ها پیدا می‌شه؛ روش بزن.',
      art: () => `${MAPBG}<path d="M276 104V80H220V30" fill="none" stroke="#4f6bed" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="276" cy="104" r="8" fill="#15192e"/><circle cx="276" cy="104" r="3.5" fill="#fff"/>${SNAPPIN(220, 32)}
        <rect x="0" y="126" width="320" height="60" rx="18" fill="#fff"/><rect x="146" y="138" width="158" height="10" rx="5" fill="#e7e9ef"/><rect x="16" y="138" width="70" height="10" rx="5" fill="#e7e9ef"/><rect x="186" y="156" width="118" height="8" rx="4" fill="#f2f3f7"/>
        <g transform="translate(14 88)"><rect width="134" height="30" rx="15" fill="#15192e"/><rect x="4" y="4" width="22" height="22" rx="6" fill="#2a3050"/><circle cx="11.3" cy="18.5" r="2.4" fill="none" stroke="#fff" stroke-width="1.2"/><circle cx="18.6" cy="12" r="4.2" fill="#c5f04a"/>${T(80, 20, 'ارزون‌ترش کن', 12, 800, '#fff')}</g>
        <circle class="pulse" cx="110" cy="103" r="16" fill="none" stroke="#c5f04a" stroke-width="3"/>` },
    { t: 'بگو تا کجا پیاده میای',
      d: 'برای مبدا و مقصد جدا بگو: ۱۰۰، ۲۰۰ یا ۳۰۰ متر. «همین‌جا» یعنی اون سر سر جاش بمونه. بعد «پیدا کن».',
      art: () => {
        const row = (y, label, on) => `<text x="300" y="${y - 6}" font-size="11" font-weight="700" fill="#636982" text-anchor="end" font-family="${FONT}">${label}</text><rect x="20" y="${y}" width="280" height="34" rx="12" fill="#e6e8ee"/>`
          + [265, 195, 125, 55].map((cx, i) => (i === on ? `<rect x="${cx - 33}" y="${y + 3}" width="66" height="28" rx="9" fill="#15192e"/>` : '') + T(cx, y + 22, i ? fa([0, 100, 200, 300][i]) : 'همین‌جا', i ? 12.5 : 11.5, i === on ? 800 : 700, i === on ? '#fff' : '#3a4058')).join('');
        return `<rect width="320" height="170" fill="#f2f3f7"/>${row(26, 'مبدا', 1)}${row(82, 'مقصد', 3)}
          <rect x="20" y="130" width="280" height="32" rx="12" fill="#15192e"/>${T(168, 151, 'پیدا کن', 13.5, 800, '#fff')}<path d="M138 146h-12m5-5-5 5 5 5" fill="none" stroke="#c5f04a" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`;
      } },
    { t: 'پیشنهادها رو مقایسه کن',
      d: 'هر کارت قیمت نهایی رو می‌گه و این‌که چقدر ارزون‌تره، با چند متر پیاده و کجا. همون شماره روی نقشه هم هست و خط‌چین، راه پیاده‌روی رو نشون می‌ده.',
      art: () => `${MAPBG}<circle cx="60" cy="80" r="6" fill="#94a3b8" stroke="#fff" stroke-width="2"/><circle cx="262" cy="80" r="6" fill="#dc2626" stroke="#fff" stroke-width="2"/><circle cx="108" cy="122" r="6" fill="#dc2626" stroke="#fff" stroke-width="2"/><circle cx="220" cy="128" r="6" fill="#94a3b8" stroke="#fff" stroke-width="2"/>
        <path d="M200 80H160" stroke="#15192e" stroke-width="3.5" stroke-linecap="round" stroke-dasharray="0.5 7"/>${SNAPPIN(200, 80)}
        <circle cx="148" cy="80" r="13" fill="#c5f04a" stroke="#15192e" stroke-width="2.5"/>${T(148, 85, fa(1), 13, 800, '#15192e')}<circle cx="246" cy="36" r="12" fill="#fff" stroke="#15192e" stroke-width="2.5"/>${T(246, 41, fa(2), 12.5, 800, '#15192e')}
        <rect x="10" y="140" width="300" height="24" rx="12" fill="#fff"/><circle cx="296" cy="152" r="5" fill="#65a30d"/>${T(287, 156, 'ارزون‌تر', 11, 700, '#3a4058', 'end')}<circle cx="196" cy="152" r="5" fill="#dc2626"/>${T(187, 156, 'گرون‌تر', 11, 700, '#3a4058', 'end')}<circle cx="100" cy="152" r="5" fill="#94a3b8"/>${T(91, 156, 'فرقی نداره', 11, 700, '#3a4058', 'end')}` },
    { peer: true, t: `قیمت ${PEER_NAME} رو هم ببین`,
      d: `با «مقایسه کن»، یه‌قدم قیمت همین مسیر رو از ${PEER_NAME} هم می‌گیره و کنار قیمت ${NAME} می‌ذاره. «با ${PEER_NAME} برو» همون مسیر رو اون‌جا باز می‌کنه.`,
      // the card the panel shows: label, price, how much cheaper or dearer, and the button that opens the other service
      art: () => `<rect width="320" height="170" fill="#f2f3f7"/>
        <rect x="16" y="40" width="288" height="90" rx="16" fill="#f6fbe4" stroke="#c5f04a" stroke-width="2"/>
        ${RT(292, 70, 'قیمت ' + PEER_NAME, 12.5, 800, '#15192e')}
        <rect x="160" y="56" width="70" height="20" rx="10" fill="#fff" stroke="#c9d9a6"/><g transform="translate(208 60) scale(.5)" fill="none" stroke="#3f6212" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M22 17h-6M22 17v-6M22 17l-8.5-8.5-5 5L2 7"/></g>${T(186, 70, fa(37000), 10.5, 800, '#3f6212')}
        ${RT(292, 104, toman(1820000), 17, 900, '#15192e')}
        <rect x="30" y="63" width="104" height="44" rx="13" fill="#15192e"/>${T(82, 90, 'با ' + PEER_NAME + ' برو', 13, 800, '#fff')}` },
    { t: 'اعمال کن، بعد پیاده برو',
      d: TAPSI ? 'با «اعمال» همون صفحه با نقطه جدید باز می‌شه و قیمت تازه رو همون‌جا می‌بینی؛ تأیید لازم نیست. پیشنهادی رو نمی‌خوای؟ ضربدر کنارش رو بزن.' : 'با «اعمال» پین می‌ره سر نقطه جدید و خودش تأیید می‌شه. اگه تأیید نشد، روی پین بزن. پیشنهادی رو نمی‌خوای؟ ضربدر کنارش رو بزن.',
      art: () => `${MAPBG}<circle class="pulse" cx="160" cy="80" r="30" fill="none" stroke="#c5f04a" stroke-width="3.5"/>${SNAPPIN(160, 80)}
        <g transform="translate(16 12)"><rect width="288" height="32" rx="11" fill="#15192e"/>${T(274, 21, TAPSI ? 'صفحه با نقطه جدید باز می‌شه' : 'پین می‌ره سر نقطه و تأیید می‌شه', 12, 700, '#fff', 'end')}<circle cx="18" cy="16" r="5" fill="#c5f04a"/></g>
        <g transform="translate(174 88) scale(1.7)" fill="none" stroke="#15192e" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M18 11V6a2 2 0 0 0-4 0"/><path d="M14 10V4a2 2 0 0 0-4 0v2"/><path d="M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/></g>` },
    { t: 'خیالت راحت',
      list: () => [
        [ICON.shield, `فقط قیمت می‌پرسه و هیچ‌وقت سفر درخواست نمی‌ده. قیمت ${PEER_NAME} رو هم فقط وقتی خودت اجازه بدی می‌پرسه. اطلاعات حسابت به هیچ سرور دیگه‌ای نمی‌ره.`],
        [ICON.clock, 'برای امنیت حسابت، چند جستجو در هر ۱۰ دقیقه بیشتر انجام نمی‌ده.'],
        [ICON.hand, `قیمت یه نقطه دلخواه رو می‌خوای؟ روی نقشه ${TOUCH ? 'انگشتت رو نگه دار' : 'کلیک راست کن'}.`],
      ],
      art: () => `<rect width="320" height="170" fill="#f2f3f7"/><circle cx="160" cy="85" r="62" fill="#e6e8ee"/>
        <g transform="translate(124 46) scale(3)"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" fill="#15192e"/><path d="m9 12 2 2 4-4" fill="none" stroke="#c5f04a" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></g>
        <g transform="translate(62 46)"><rect x="-50" y="-15" width="100" height="28" rx="14" fill="#fff"/>${T(0, 4, 'فقط استعلام قیمت', 11, 700, '#15192e')}</g>
        <g transform="translate(258 124)"><rect x="-52" y="-15" width="104" height="28" rx="14" fill="#fff"/>${T(0, 4, 'بدون درخواست سفر', 11, 700, '#15192e')}</g>` },
  ];
  const GUIDE = NO_PEER ? GUIDE_ALL.filter((g) => !g.peer) : GUIDE_ALL;
  function guideHTML(opening) {
    const i = state.guide, g = GUIDE[i], last = i === GUIDE.length - 1;
    const body = g.list
      ? `<ul class="gl">${g.list().map(([ic, s]) => `<li>${ic}<span>${s}</span></li>`).join('')}</ul><div class="fine">${ICON.info}<span>برنامه غیررسمی؛ ربطی به ${NAME} نداره. <button class="lnk" data-a="terms">شرایط استفاده</button></span></div>`
      : `<p>${g.d}</p>`;
    return `<div class="gd${opening ? ' in' : ''}" data-a="guideOut"><div class="gs" role="dialog" aria-modal="true" aria-labelledby="gt">
      <div class="gtop">${LOGO}<span class="name">راهنمای یه‌قدم</span><span class="sp"></span><button class="ic" data-a="guideSkip" aria-label="بستن راهنما" title="بستن">${ICON.close}</button></div>
      <div class="art"><svg viewBox="0 0 320 170" direction="ltr" aria-hidden="true">${g.art()}</svg></div>
      <div class="gtx"><h2 id="gt">${g.t}</h2>${body}</div>
      <div class="gnav"><span class="dots" aria-label="قدم ${fa(i + 1)} از ${fa(GUIDE.length)}">${GUIDE.map((_, j) => `<i class="${j === i ? 'on' : ''}"></i>`).join('')}</span>
        ${i > 0 ? `<button class="btn ghost" data-a="guidePrev" aria-label="قبلی">${ICON.prev}</button>` : ''}
        <button class="btn" id="gnext" data-a="guideNext">${last ? 'شروع کن' : 'بعدی'}${ICON.next}</button></div>
    </div></div>`;
  }
  function guideGo(step) {
    const i = state.guide + step;
    if (i < 0) return;
    if (i >= GUIDE.length) { closeGuide(); return; }
    state.guide = i; emit();
  }
  function closeGuide() {
    state.guide = null; settings.seenGuide = true; saveSettings();
    // the first-run guide can open before there is a route: then go back to the map, not to an empty panel
    state.sheet = onPricePage(); state.anim = state.sheet;
    emit();
  }

  function panelHTML() {
    const r = state.result, st = status();
    let h = `<div class="pn${state.anim ? ' in' : ''}" role="dialog" aria-label="یه‌قدم"><button class="grab" data-a="close" aria-label="جمع کن"><i></i></button><div class="hd"><span class="name">یه‌قدم</span><span class="unoff">غیررسمی</span><span class="sp"></span>
      ${st && st.spin ? '<span class="spin"></span>' : ''}<button class="ic${state.prefs ? ' on' : ''}" data-a="prefs" title="تنظیمات و راهنما" aria-label="تنظیمات و راهنما" aria-pressed="${state.prefs}">${ICON.gear}</button>${phone() ? '' : `<button class="ic" data-a="close" title="جمع کن" aria-label="جمع کن">${ICON.collapse}</button>`}</div>`;
    if (state.prefs) {
      return h + `<div class="bd"><div class="ptitle">تنظیمات</div>${prefsHTML()}</div><div class="dock"><button class="btn" data-a="prefs">${ICON.check}تمام</button></div></div>`;
    }
    h += '<div class="bd">';
    let dock = '';
    if (state.compat) h += note('e', ERR.changed);
    if (!signedIn()) h += note('w', `اول توی ${NAME} وارد حسابت شو.`);
    else if (!state.route) h += note('i', `مبدا و مقصد رو توی ${NAME} انتخاب و تأیید کن تا قیمت بیاد؛ بعد همین‌جا ارزون‌ترش می‌کنیم.`);
    else if ((!(r && r.base) || (state.setup && !state.error)) && !state.running) h += nowHTML(ownPrice()) + peerHTML('setup');
    if (state.running) {
      h += r && r.base ? resultHTML() : nowHTML(quotedPrice(sid()));
      h += progressHTML(r ? r.requests : 0, r && r.planned ? r.planned : depth().max, currentCards().length > 0);
      dock = `<button class="btn ghost" data-a="stop">توقف</button>`;
    } else if (state.error) {
      h += note('e', errText(state.error));
      if (r && r.base) h += resultHTML();
      h += setupHTML();
      dock = runButton();
    } else if (r && r.base && !state.setup) {
      h += resultHTML();
      // Searching again is secondary to the cards, so it sits at the end of the list, not in the fixed dock.
      h += `<div class="foot"><div class="acts"><button class="pgo" data-a="run">${ICON.again}دوباره بگرد</button><button class="pgo" data-a="setup">${ICON.tune}تغییر جستجو</button></div>
        <div class="fine">${ICON.hand}<span>قیمت هر نقطه‌ی دیگه: روی نقشه ${TOUCH ? 'نگه دار' : 'کلیک راست کن'}.</span></div></div>`;
    } else if (state.route) {
      h += setupHTML();
      dock = runButton();
    }
    h += '</div>';
    if (dock) h += `<div class="dock">${dock}</div>`;
    return h + '</div>';
  }

  function probeHTML() {
    const p = state.probe;
    if (!p || state.apply) return '';
    const s = sid(), lbl = endName(p.kind);
    let body;
    if (p.loading) body = `<div class="msg"><span class="spin"></span>دارم قیمت این نقطه رو می‌گیرم…</div>`;
    else if (p.error) body = `<div class="msg">${errText(p.error)}</div>`;
    else {
      const price = C.priceOf(p, s), ref = p.base ? p.base[s] : NaN;
      body = `<div class="big"><b>${toman(price)}</b>${isFinite(ref - price) ? delta(ref - price) : ''}</div><div class="sub"><span class="wk">${ICON.walk}حدود ${fa(p.walk)} متر</span> · ${p.dir} (خط هوایی)</div>`;
    }
    const canApply = !p.loading && !p.error && p.prices;
    return `<div class="ab" role="status"><div class="top">${ICON.pin}<span>قیمت این نقطه به‌عنوان ${lbl}</span></div>${body}
      <div class="acts">${canApply ? `<button class="go" data-a="applyProbe">اعمال${ICON.next}</button>` : ''}<button class="nb" data-a="closeProbe">بستن</button></div></div>`;
  }

  function applyHTML() {
    const a = state.apply;
    if (!a) return '';
    const s = a.steps[a.i], lbl = endName(s.kind), pin = markerName(s.kind);
    const steps = a.steps.length > 1 ? `<span class="steps" aria-label="مرحله ${fa(a.i + 1)} از ${fa(a.steps.length)}"><small>${fa(a.i + 1)} از ${fa(a.steps.length)}</small>${a.steps.map((_, j) => `<i class="${j === a.i ? 'on' : j < a.i ? 'done' : ''}"></i>`).join('')}</span>` : '';
    let msg = '', acts = '';
    if (a.phase === 'fly') msg = `<div class="msg"><span class="spin"></span>پین ${lbl} داره می‌ره سر نقطه جدید…</div>`;
    else if (a.phase === 'confirm' && !a.hint) msg = `<div class="msg"><span class="spin"></span>دارم ${lbl} جدید رو تأیید می‌کنم…</div>`;
    else if (a.phase === 'confirm') msg = `<div class="msg">تأیید خودکار نشد.</div><div class="sub">روی <b>پین اسنپ</b> بزن؛ همون که وسط دایره سبز چشمک می‌زنه.</div>`;
    else {
      msg = `<div class="msg">برچسب «${pin}» روی نقشه پیدا نشد.</div><div class="sub">خودت روی «${pin}» روی نقشه بزن، بعد «ادامه» رو بزن.</div>`;
      acts = `<button class="go" data-a="manualGo">ادامه${ICON.next}</button>`;
    }
    return `<div class="ab" role="status"><div class="top">${KIND_ICON[s.kind]}<span class="t">${esc(lbl + ': ' + placeText(s.c))}</span><span class="sp"></span>${steps}</div>${msg}
      <div class="acts">${acts}<button class="nb" data-a="cancelApply">لغو</button></div></div>
      ${a.phase === 'confirm' && a.hint ? '<div class="ring" id="ring"></div>' : ''}`;
  }

  function positionTapHint() {
    if (!root) return;
    const ring = root.getElementById && root.getElementById('ring');
    if (!ring || !state.apply || !state.map) return;
    try {
      const c = state.map.getCenter(), pt = state.map.project([c.lng, c.lat]);
      const rect = state.map.getContainer().getBoundingClientRect();
      ring.style.left = rect.left + pt.x + 'px';
      ring.style.top = rect.top + pt.y + 'px';
    } catch (e) {}
  }

  function findById(id) {
    if (!id) return null;
    const r = state.result;
    if (r && r.combo && r.combo.id === id) return r.combo;
    return allQuoted().find((c) => c.id === id) || null;
  }
  function startRun() { state.error = null; state.result = null; run(); }

  function onClick(e) {
    const t = e.target.closest('[data-a]');
    if (!t) return;
    const a = t.dataset.a, k = t.dataset.k;
    if (a === 'introNext') { state.intro = 1; settings.seenIntro = true; saveSettings(); emit(); return; }
    if (a === 'accept') { acceptNotice(); return; }
    if (a === 'decline') { declineNotice(); return; }
    if (a === 'terms') { state.guide = null; state.intro = 1; state.review = true; emit(); return; }
    if (a === 'reviewClose') { state.intro = null; state.review = false; state.sheet = true; emit(); return; }
    if (a === 'guideOut' && e.target !== t) return; // a tap inside the guide sheet, not on the backdrop
    if (a === 'open' && pillHeld) { pillHeld = false; return; }
    if (a === 'open') { state.sheet = true; state.anim = true; state.prefs = false; if (!settings.seenGuide && state.guide == null) state.guide = 0; emit(); }
    else if (a === 'close') { state.sheet = false; emit(); }
    else if (a === 'stop') cancelSearch();
    else if (a === 'peerOn') { settings.peer = 'on'; saveSettings(); state.peer = null; emit(); }
    else if (a === 'peerOff') { settings.peer = 'off'; saveSettings(); state.peer = null; notify('از تنظیمات هم می‌شه روشنش کرد.'); }
    else if (a === 'peerRefresh') { refreshPeer(); emit(); }
    else if (a === 'peerOpen') {
      const pts = state.route ? state.route.points : null;
      if (NATIVE && NATIVE.peerOpen) NATIVE.peerOpen(KEY, JSON.stringify(pts || []));
      else window.postMessage({ yeghadam: 'peer-open', points: pts }, location.origin);
    }
    else if (a === 'prefs') { if (state.prefs) closePrefs(); else openPrefs(); }
    else if (a === 'auto') { settings.auto = !settings.auto; saveSettings(); emit(); }
    else if (a === 'depth') { if (DEPTH[k]) { settings.depth = k; saveSettings(); emit(); } }
    else if (a === 'worth') { if (WORTH_LABEL[k]) { settings.worth = k; saveSettings(); emit(); drawMap(); } }
    else if (a === 'peerSet') { settings.peer = settings.peer === 'on' ? 'off' : 'on'; saveSettings(); state.peer = null; emit(); }
    else if (a === 'guide') { state.guide = 0; state.prefs = false; emit(); }
    else if (a === 'guideNext') guideGo(1);
    else if (a === 'guidePrev') guideGo(-1);
    else if (a === 'guideSkip' || a === 'guideOut') closeGuide();
    else if (a === 'run') startRun();
    else if (a === 'showAll') { state.showAll = state.resultKey; const top = currentCards()[0]; state.selected = top ? top.c : null; emit(); drawMap(); }
    else if (a === 'setup') { state.setup = true; emit(); }
    else if (a === 'budget') {
      const [end, v] = k.split(':'), other = end === 'origin' ? 'dest' : 'origin';
      if (!+v && !settings.budgets[other]) { notify('یکی از مبدا یا مقصد رو باید بگردی.'); return; }
      settings.budgets[end] = +v; saveSettings(); emit();
    }
    else if (a === 'cat') {
      if (cat() === +k) return;
      settings.category = +k; saveSettings();
      if (state.running) cancelSearch();
      state.result = null; state.resultKey = ''; state.selected = null; state.error = null; state.setup = true;
      emit(); drawMap();
    }
    else if (a === 'svc') { settings.services[cat()] = +k; saveSettings(); const top = currentCards()[0]; state.selected = top ? top.c : null; emit(); drawMap(); }
    else if (a === 'pick') {
      const c = findById(k);
      if (!c) return;
      state.selected = c;
      drawMap(); emit(); moveMapTo(c.kind === 'both' ? c.dest : c, null, true);
    } else if (a === 'apply') {
      e.stopPropagation();
      const c = findById(k);
      if (c) startApply(c);
    } else if (a === 'dismiss') {
      e.stopPropagation();
      const c = findById(k);
      if (c) { c.dismissed = true; if (state.selected === c) { const top = currentCards()[0]; state.selected = top ? top.c : null; } emit(); drawMap(); }
    } else if (a === 'applyProbe') { if (state.probe) startApply(state.probe); }
    else if (a === 'closeProbe') { state.probe = null; emit(); drawMap(); }
    else if (a === 'manualGo') continueManual();
    else if (a === 'cancelApply') cancelApply();
  }
  // Settings can be opened at any time, also before there is a route: from the panel's gear, from the Android app's own
  // gear next to the service switch, or by holding (right-clicking) the pill.
  function openPrefs() {
    if (state.intro != null || state.off || state.apply) return;
    state.guide = null; state.probe = null;
    state.anim = !state.sheet; state.sheet = true; state.prefs = true;
    emit();
  }
  function closePrefs() {
    state.prefs = false;
    if (!onPricePage()) state.sheet = false; // opened away from a route: back to the map, not to an empty panel
    emit();
  }
  window.__yeghadamPrefs = openPrefs;
  // Android back button: close this UI first.
  window.__yeghadamBack = function () {
    if (state.review) { state.intro = null; state.review = false; emit(); return true; }
    if (state.intro === 1 && state.fromIntro) { state.intro = 0; emit(); return true; }
    if (state.intro != null) { declineNotice(); return true; } // back never walks past the notice
    if (state.guide != null) { closeGuide(); return true; }
    if (state.apply) { cancelApply(); return true; }
    if (state.probe) { state.probe = null; emit(); drawMap(); return true; }
    if (state.sheet && state.prefs) { closePrefs(); return true; }
    if (state.sheet) { state.sheet = false; emit(); return true; }
    return false;
  };

  if (state.intro != null) introOpen(true);
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
  // If the site changes its markers or its price requests, the route is never confirmed. Say so plainly instead of
  // offering a search that cannot work.
  let awayTicks = 0;
  function checkCompat() {
    const last = recent[recent.length - 1];
    const markers = document.querySelectorAll('.mapboxgl-marker, .maplibregl-marker').length;
    const stuck = !!last && !state.route && state.map && markers >= 2 && Date.now() - last.t > 20000;
    if (stuck !== !!state.compat) { state.compat = stuck; emit(); }
  }

  setInterval(() => {
    if (!host) mount();
    else if (!document.contains(host) && document.body) document.body.appendChild(host);
    syncRoute(); // markers settle after Snapp's request returns
    checkCompat();
    awayTicks = state.apply || routeOnScreen() ? 0 : awayTicks + 1;
    if (awayTicks === 2) {
      if (state.running) cancelSearch();
      // the guide and the settings stay: they are not about this route
      if (!state.prefs) state.sheet = false;
      state.probe = null; state.away = true;
      drawMap();
    } else if (!awayTicks && state.away) { state.away = false; drawMap(); }
    // The first time the rider is signed in and the service's map is up, show the guide before anything else, so the
    // "make it cheaper" button is expected when the prices appear instead of being explained only after it is pressed.
    if (!settings.seenGuide && state.guide == null && state.intro == null && !state.off && !state.apply && state.map && signedIn()) {
      state.guide = 0;
    }
    layout();
    emit();
  }, 1500);

  window.__yeghadamDebug = { state, settings: () => settings, run, emit, findSnappLabel, pinTappable, core: C, allQuoted };
})();
