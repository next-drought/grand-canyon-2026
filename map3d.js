// 3D terrain view for the trip app. Loaded on demand from index.html.
// MapLibre GL JS + PMTiles (USGS imagery and 3DEP elevation), routes from OpenStreetMap.
(function () {
  "use strict";
  const BASE = new URL(".", location.href).href;
  const abs = p => new URL(p, BASE).href;
  const FILES = { imagery: abs("data/imagery.pmtiles"), terrain: abs("data/terrain.pmtiles") };
  const $ = id => document.getElementById(id);
  const M2FT = 3.28084, M2MI = 1 / 1609.34;

  let esc = s => String(s), D = null, colors = {};
  let maplibre = null, map = null, data = null, protocol = null, demPM = null;
  let state = "idle";            // idle | loading | ready | failed
  let ready = null, pendingDay = null, pendingNums = null;
  let day = null, nums = {}, markers = [], flight = null;

  // ---------- small helpers ----------
  const loadScript = src => new Promise((res, rej) => {
    const s = document.createElement("script");
    s.src = src; s.onload = res; s.onerror = () => rej(new Error("Could not load " + src));
    document.head.appendChild(s);
  });
  const loadCss = href => { const l = document.createElement("link"); l.rel = "stylesheet"; l.href = href; document.head.appendChild(l); };
  const say = t => { const c = $("cap3"); if (c) c.textContent = t || ""; };

  // Offline copies of the two tile files live in IndexedDB (the service worker can't cache byte ranges).
  const idb = () => new Promise((res, rej) => {
    const r = indexedDB.open("gc-3d", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("f");
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const idbGet = async k => {
    try { const db = await idb(); return await new Promise(r => { const q = db.transaction("f").objectStore("f").get(k); q.onsuccess = () => r(q.result || null); q.onerror = () => r(null); }); }
    catch (e) { return null; }
  };
  const idbPut = async (k, v) => {
    const db = await idb();
    return new Promise((res, rej) => { const t = db.transaction("f", "readwrite"); t.objectStore("f").put(v, k); t.oncomplete = res; t.onerror = () => rej(t.error); });
  };

  class BlobSource {
    constructor(blob, key) { this.blob = blob; this.key = key; }
    getKey() { return this.key; }
    async getBytes(offset, length) { return { data: await this.blob.slice(offset, offset + length).arrayBuffer() }; }
  }
  async function pmSource(name) {
    const blob = await idbGet(name);
    const src = blob ? new BlobSource(blob, "gc-" + name) : new pmtiles.FetchSource(FILES[name]);
    const p = new pmtiles.PMTiles(src);
    protocol.add(p);
    return { pm: p, url: "pmtiles://" + src.getKey(), offline: !!blob };
  }

  // ---------- elevation sampling straight from the terrain tiles ----------
  const tcache = new Map();
  function demTile(z, x, y) {
    const k = z + "/" + x + "/" + y;
    if (!tcache.has(k)) {
      tcache.set(k, (async () => {
        const r = await demPM.getZxy(z, x, y);
        if (!r) return null;
        const bmp = await createImageBitmap(new Blob([r.data], { type: "image/png" }), { colorSpaceConversion: "none" });
        const c = document.createElement("canvas"); c.width = c.height = 256;
        const g = c.getContext("2d", { willReadFrequently: true });
        g.drawImage(bmp, 0, 0);
        return g.getImageData(0, 0, 256, 256).data;
      })());
    }
    return tcache.get(k);
  }
  const terr = (d, i) => d[i * 4] * 256 + d[i * 4 + 1] + d[i * 4 + 2] / 256 - 32768;
  async function elev(lng, lat, z) {
    z = z || 14;
    const n = 2 ** z, s = Math.sin(lat * Math.PI / 180);
    const fx = (lng + 180) / 360 * n, fy = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n;
    const x = Math.floor(fx), y = Math.floor(fy);
    const d = await demTile(z, x, y);
    if (!d) return null;
    const px = Math.min(254.999, Math.max(0, (fx - x) * 256 - 0.5)), py = Math.min(254.999, Math.max(0, (fy - y) * 256 - 0.5));
    const x0 = Math.floor(px), y0 = Math.floor(py), tx = px - x0, ty = py - y0;
    const v = (a, b) => terr(d, (y0 + b) * 256 + x0 + a);
    return (v(0, 0) * (1 - tx) + v(1, 0) * tx) * (1 - ty) + (v(0, 1) * (1 - tx) + v(1, 1) * tx) * ty;
  }

  // ---------- geometry ----------
  const R = 6371000, rad = Math.PI / 180;
  function dist(a, b) {
    const dLat = (b[1] - a[1]) * rad, dLng = (b[0] - a[0]) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  function bearing(a, b) {
    const y = Math.sin((b[0] - a[0]) * rad) * Math.cos(b[1] * rad);
    const x = Math.cos(a[1] * rad) * Math.sin(b[1] * rad) - Math.sin(a[1] * rad) * Math.cos(b[1] * rad) * Math.cos((b[0] - a[0]) * rad);
    return (Math.atan2(y, x) / rad + 360) % 360;
  }
  function prep(coords) {
    const cum = [0];
    for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + dist(coords[i - 1], coords[i]));
    return { c: coords, cum, len: cum[cum.length - 1] };
  }
  function at(p, d) {
    d = Math.max(0, Math.min(p.len, d));
    let lo = 0, hi = p.cum.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (p.cum[m] <= d) lo = m; else hi = m; }
    const seg = p.cum[hi] - p.cum[lo] || 1, t = (d - p.cum[lo]) / seg;
    return [p.c[lo][0] + (p.c[hi][0] - p.c[lo][0]) * t, p.c[lo][1] + (p.c[hi][1] - p.c[lo][1]) * t];
  }
  const angDiff = (a, b) => ((a - b + 540) % 360) - 180;

  // ---------- map ----------
  async function boot() {
    const [imgS, demS] = await Promise.all([pmSource("imagery"), pmSource("terrain")]);
    demPM = demS.pm;
    const style = {
      version: 8,
      sources: {
        imagery: { type: "raster", url: imgS.url, tileSize: 256, attribution: "USGS The National Map" },
        dem: { type: "raster-dem", url: demS.url, tileSize: 256, encoding: "terrarium" },
      },
      layers: [
        { id: "bg", type: "background", paint: { "background-color": "#e9d5b5" } },
        { id: "imagery", type: "raster", source: "imagery", paint: { "raster-fade-duration": 150 } },
        { id: "hill", type: "hillshade", source: "dem", paint: {
          "hillshade-exaggeration": 0.35, "hillshade-shadow-color": "#3b2a20",
          "hillshade-highlight-color": "#fff6e6", "hillshade-accent-color": "#7a5a45" } },
      ],
      terrain: { source: "dem", exaggeration: 1.5 },
      sky: { "sky-color": "#8fbfe6", "horizon-color": "#f6ead8", "fog-color": "#f6ead8",
             "sky-horizon-blend": 0.6, "horizon-fog-blend": 0.6, "fog-ground-blend": 0.2 },
    };
    map = new maplibre.Map({
      container: "m3", style, center: [-112.08, 36.05], zoom: 11.2, pitch: 60, bearing: 0,
      maxPitch: 80, minZoom: 9, maxZoom: 16.5, attributionControl: { compact: true },
      maxBounds: [[-112.30, 35.90], [-111.70, 36.20]],
    });
    map.addControl(new maplibre.NavigationControl({ visualizePitch: true }), "top-right");
    map.addControl(new maplibre.ScaleControl({ unit: "imperial" }), "bottom-left");
    for (const ev of ["mousedown", "touchstart", "wheel"]) map.on(ev, stopFlight);
    map.on("error", e => {
      const m = (e && e.error && e.error.message) || "";
      if (/pmtiles|terrain|imagery|Failed to fetch|404/i.test(m)) say("Map data problem: " + m.slice(0, 120));
    });
    await new Promise((res, rej) => { map.once("load", res); setTimeout(() => rej(new Error("map style did not load")), 30000); });

    map.addSource("routes", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    const w = ["interpolate", ["linear"], ["zoom"], 9, 2, 13, 4, 16, 8];
    map.addLayer({ id: "rt-case", type: "line", source: "routes", layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#fff", "line-width": ["interpolate", ["linear"], ["zoom"], 9, 4, 13, 7, 16, 12], "line-opacity": 0.85 } });
    const addRt = (id, ms, dash) => map.addLayer({ id, type: "line", source: "routes", filter: ["in", ["get", "m"], ["literal", ms]],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: Object.assign({ "line-color": ["get", "col"], "line-width": w }, dash ? { "line-dasharray": dash } : {}) });
    addRt("rt-d", ["d"], null);
    addRt("rt-s", ["s"], [2, 1.6]);
    addRt("rt-h", ["h"], [1.2, 1.2]);
    addRt("rt-f", ["f"], [0.05, 2.2]);
    for (const l of ["rt-d", "rt-s", "rt-h", "rt-f"]) {
      map.on("click", l, e => {
        const f = e.features[0];
        new maplibre.Popup({ offset: 8 }).setLngLat(e.lngLat).setHTML("<b>" + esc(f.properties.t) + "</b><div>" + f.properties.mi + " mi</div>").addTo(map);
      });
      map.on("mouseenter", l, () => map.getCanvas().style.cursor = "pointer");
      map.on("mouseleave", l, () => map.getCanvas().style.cursor = "");
    }
    return imgS.offline && demS.offline;
  }

  function clearMarkers() { markers.forEach(m => m.m.remove()); markers = []; }

  function drawDay() {
    if (!map || state !== "ready") return;
    stopFlight();
    clearMarkers();
    const routes = (data.routes[day] || []);
    const col = colors[day] || "#c0392b";
    map.getSource("routes").setData({ type: "FeatureCollection", features: routes.map((r, i) => ({
      type: "Feature", properties: { m: r.m, t: r.t, mi: r.mi, col, i }, geometry: { type: "LineString", coordinates: r.c } })) });
    const ids = Object.keys(nums).sort((a, b) => nums[a] - nums[b]);
    const bounds = new maplibre.LngLatBounds();
    for (const id of ids) {
      const s = data.stops[id]; if (!s) continue;
      const el = document.createElement("button");
      el.className = "p3pin"; el.style.background = col; el.textContent = nums[id]; el.setAttribute("aria-label", s.n);
      const m = new maplibre.Marker({ element: el }).setLngLat(s.c).setPopup(new maplibre.Popup({ offset: 20, maxWidth: "270px" }).setHTML(popHtml(id))).addTo(map);
      markers.push({ id, m }); bounds.extend(s.c);
    }
    for (const id of (data.extra[day] || [])) {
      const s = data.stops[id]; if (!s) continue;
      const el = document.createElement("div");
      el.className = "p3x"; el.innerHTML = "<i></i><span>" + esc(s.n) + "</span>";
      const m = new maplibre.Marker({ element: el, anchor: "left", offset: [-6, 0] }).setLngLat(s.c).addTo(map);
      markers.push({ id, m }); bounds.extend(s.c);
    }
    renderLegs(routes, col);
    renderProfile(routes);
    if (!bounds.isEmpty()) { map.fitBounds(bounds, { padding: { top: 60, bottom: 40, left: 40, right: 40 }, pitch: 60, bearing: 0, maxZoom: 14, duration: 1800 }); say(""); }
    else say("No map for this day.");
  }

  function popHtml(id) {
    const s = data.stops[id];
    const rows = D[day].ev.filter(e => e[2] === id).map(e => "<div><b>" + esc(e[0]) + "</b> " + esc(e[3]) + ". " + esc(e[4]) + "</div>").join("");
    return "<b>" + esc(s.n) + "</b>" + rows;
  }

  // ---------- route list, flight, profile ----------
  function renderLegs(routes, col) {
    const ul = $("legs3"); if (!ul) return;
    ul.innerHTML = routes.map((r, i) =>
      '<li><button data-i="' + i + '"><span class="sw m-' + r.m + '" style="--c:' + col + '"></span>' + esc(r.t) + ' <small>' + r.mi + ' mi</small></button></li>').join("");
    $("fly3").disabled = !routes.length;
  }

  function stopFlight() { if (flight) { flight.stop = true; flight = null; const b = $("fly3"); if (b) b.textContent = "Fly the day"; } }

  function flyLeg(r) {
    return new Promise(resolve => {
      const path = prep(r.c);
      const fl = flight;
      const foot = r.m !== "d";
      const dur = Math.min(40000, Math.max(8000, 4000 + path.len * (foot ? 3 : 0.9)));
      const zoom = foot ? 15.4 : 13.9, look = Math.min(1500, Math.max(150, path.len * 0.03));
      const start = at(path, 0);
      let b = bearing(start, at(path, look));
      map.flyTo({ center: start, zoom, pitch: 68, bearing: b, duration: 2200, essential: true });
      map.once("moveend", () => {
        if (!fl || fl.stop) return resolve();
        let t0 = null, last = null;
        const frame = ts => {
          if (fl.stop) return resolve();
          if (t0 === null) { t0 = ts; last = ts; }
          const p = Math.min(1, (ts - t0) / dur);
          const e = p < 0.5 ? 2 * p * p : 1 - 2 * (1 - p) * (1 - p);     // ease in and out
          const d = e * path.len;
          const pos = at(path, d), ahead = at(path, d + look);
          const target = bearing(pos, ahead);
          const alpha = 1 - Math.exp(-(ts - last) / 500); last = ts;
          b = (b + angDiff(target, b) * alpha + 360) % 360;
          map.jumpTo({ center: pos, bearing: b, pitch: 68, zoom, padding: { top: 140 } });
          if (p >= 1) { map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 }); return resolve(); }
          requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
      });
    });
  }

  async function flyRoutes(list) {
    stopFlight();
    const fl = flight = { stop: false };
    const b = $("fly3"); if (b) b.textContent = "Stop";
    for (const r of list) { if (fl.stop) break; say(r.t); await flyLeg(r); }
    if (flight === fl) { flight = null; if (b) b.textContent = "Fly the day"; say(""); }
    map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
  }

  async function renderProfile(routes) {
    const el = $("prof3"); if (!el) return;
    el.innerHTML = "";
    const hike = routes.find(r => r.m === "h"), my = day;
    if (!hike) return;
    const path = prep(hike.c), n = Math.max(30, Math.round(path.len / 20));
    const pts = [];
    for (let i = 0; i <= n; i++) { const d = path.len * i / n, p = at(path, d); const z = await elev(p[0], p[1]); if (z == null) return; pts.push([d, z]); }
    if (my !== day) return;
    // light smoothing so the DEM noise doesn't inflate the climb
    const zs = pts.map((p, i) => { let s = 0, c = 0; for (let k = -2; k <= 2; k++) { const q = pts[i + k]; if (q) { s += q[1]; c++; } } return s / c; });
    let down = 0, up = 0; for (let i = 1; i < zs.length; i++) { const dz = zs[i] - zs[i - 1]; if (dz < 0) down -= dz; else up += dz; }
    const lo = Math.min(...zs), hi = Math.max(...zs), W = 600, H = 150, pl = 8, pb = 22, pt = 10;
    const X = d => pl + d / path.len * (W - pl * 2), Y = z => pt + (hi - z) / (hi - lo || 1) * (H - pt - pb);
    let area = "M" + X(0) + "," + (H - pb) + " " + zs.map((z, i) => "L" + X(pts[i][0]).toFixed(1) + "," + Y(z).toFixed(1)).join(" ") + " L" + X(path.len) + "," + (H - pb) + " Z";
    let marks = "";
    for (const [id, d] of (hike.w || [])) {
      const s = data.stops[id]; if (!s) continue;
      const x = X(Math.min(d, path.len)), a = x > W - 90 ? "end" : x < 90 ? "start" : "middle";
      marks += '<line x1="' + x + '" x2="' + x + '" y1="' + pt + '" y2="' + (H - pb) + '" stroke="var(--mut)" stroke-dasharray="3 3"/><text x="' + x + '" y="' + (H - 6) + '" text-anchor="' + a + '" font-size="12" fill="var(--ink)">' + esc(s.n) + "</text>";
    }
    el.innerHTML = '<h2>' + esc(hike.t) + '</h2><p class="how">' + (path.len * M2MI).toFixed(1) + " mi each way. Elevation from " + Math.round(hi * M2FT).toLocaleString() + " ft at the rim to " + Math.round(lo * M2FT).toLocaleString() +
      " ft, " + Math.round(down * M2FT).toLocaleString() + " ft down and " + Math.round(up * M2FT).toLocaleString() + ' ft back up.</p>' +
      '<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Trail elevation profile"><path d="' + area + '" fill="var(--red)" opacity=".85"/>' + marks + "</svg>";
  }

  // ---------- offline save ----------
  async function saveOffline() {
    const b = $("off3"); b.disabled = true;
    try {
      for (const name of ["imagery", "terrain"]) {
        const r = await fetch(FILES[name]);
        if (!r.ok) throw new Error(name + " " + r.status);
        const total = +r.headers.get("content-length") || 0, rd = r.body.getReader(), parts = []; let got = 0;
        for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); got += value.length; b.textContent = "Saving " + name + " " + (got / 1e6).toFixed(0) + (total ? " of " + (total / 1e6).toFixed(0) : "") + " MB"; }
        await idbPut(name, new Blob(parts));
      }
      b.textContent = "Saved for offline. Reload to use it.";
    } catch (e) { b.disabled = false; b.textContent = "Save failed, tap to retry"; }
  }

  // ---------- public API ----------
  async function init() {
    if (state !== "idle") return ready;
    state = "loading"; say("Loading 3D map...");
    ready = (async () => {
      loadCss("vendor/maplibre/maplibre-gl.css");
      await Promise.all([loadScript("vendor/maplibre/maplibre-gl.js"), loadScript("vendor/pmtiles/pmtiles.js")]);
      maplibre = window.maplibregl;
      protocol = new pmtiles.Protocol();
      maplibre.addProtocol("pmtiles", protocol.tile);
      const r = await fetch("data/trip3d.json");
      if (!r.ok) throw new Error("trip3d.json " + r.status);
      data = await r.json();
      data.extra = data.extra || {};
      const offline = await boot();
      state = "ready";
      const ob = $("off3"); if (ob && offline) { ob.textContent = "Saved for offline"; ob.disabled = true; }
      say("");
      if (pendingDay) { setDay(pendingDay, pendingNums); }
    })().catch(e => { state = "failed"; say("3D view unavailable: " + (e && e.message || e)); throw e; });
    return ready;
  }

  let drawnKey = "";
  function setDay(id, numbers) {
    day = id; nums = numbers || {};
    if (state !== "ready") { pendingDay = id; pendingNums = numbers; return; }
    pendingDay = null;
    const key = id + JSON.stringify(nums);
    if (key === drawnKey) return;   // already showing this day
    drawnKey = key; drawDay();
  }

  function focus(id) {
    if (state !== "ready") return;
    const m = markers.find(x => x.id === id), s = data.stops[id];
    if (!s) return;
    stopFlight();
    map.flyTo({ center: s.c, zoom: 15.2, pitch: 65, duration: 1800, essential: true });
    map.once("moveend", () => { if (m && m.m.getPopup() && !m.m.getPopup().isOpen()) m.m.togglePopup(); });
  }

  function mount(opts) {
    D = opts.days; esc = opts.esc; colors = opts.colors;
    $("fly3").addEventListener("click", () => { if (flight) stopFlight(); else flyRoutes(data.routes[day] || []); });
    $("rs3").addEventListener("click", () => { stopFlight(); drawDay(); });
    $("ex3").addEventListener("input", e => { if (state === "ready") map.setTerrain({ source: "dem", exaggeration: +e.target.value }); });
    $("legs3").addEventListener("click", e => { const b = e.target.closest("button"); if (b && state === "ready") flyRoutes([data.routes[day][+b.dataset.i]]); });
    document.querySelectorAll("[data-b]").forEach(b => b.addEventListener("click", () => {
      const sat = b.dataset.b === "sat";
      document.querySelectorAll("[data-b]").forEach(x => x.setAttribute("aria-pressed", x === b));
      if (state === "ready") {
        map.setLayoutProperty("imagery", "visibility", sat ? "visible" : "none");
        map.setPaintProperty("hill", "hillshade-exaggeration", sat ? 0.35 : 0.9);
      }
    }));
    document.querySelector('[data-b="sat"]').setAttribute("aria-pressed", true);
    $("off3").addEventListener("click", saveOffline);
  }

  window.GC3D = { mount, init, setDay, focus, resize() { if (map) map.resize(); }, get state() { return state; } };
})();
