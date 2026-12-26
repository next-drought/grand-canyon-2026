// Satellite region map (Leaflet, real coordinates) for the trip app.
// Background: USGS imagery from data/imagery.pmtiles. Routes and stops: data/trip3d.json (OpenStreetMap roads and trails).
(function () {
  "use strict";
  let esc = s => String(s), D = null, colors = {};
  let map = null, data = null, state = "idle", ready = null;
  let day = null, nums = {}, pending = null, drawnKey = "";
  let routeG = null, stopG = null, wxG = null, markers = {}, wxFn = null, wxOn = false;

  const DASH = { d: null, f: "1 9", s: "10 9", h: "10 9" };

  function popHtml(id) {
    const s = data.stops[id];
    const rows = D[day].ev.filter(e => e[2] === id || e[5] === id).map(e =>
      "<div><b>" + esc(e[0]) + "</b> " + esc(e[3]) + ". " + esc(e[4]) + "</div>").join("");
    return "<b>" + esc(s.n) + "</b> <small>" + Math.round(s.z * 3.28084).toLocaleString() + " ft</small>" + rows;
  }

  async function boot() {
    data = await GCT.tripData();
    const [light, img] = await Promise.all([GCT.source("light"), GCT.source("imagery")]);
    map = L.map("rmap", { minZoom: 9, maxZoom: 17, zoomSnap: .25, attributionControl: false,
      maxBounds: [[35.90, -112.30], [36.20, -111.70]] });
    map.fitBounds([[35.97, -112.17], [36.08, -111.90]]);
    const bases = {
      "Light": pmtiles.leafletRasterLayer(light.pm, { maxNativeZoom: 15, maxZoom: 17 }),
      "Satellite": pmtiles.leafletRasterLayer(img.pm, { maxNativeZoom: 15, maxZoom: 17 }),
    };
    let want = "Light"; try { want = localStorage.getItem("gc-base") || "Light"; } catch (e) {}
    bases[bases[want] ? want : "Light"].addTo(map);
    L.control.layers(bases, null, { collapsed: true, position: "topright" }).addTo(map);
    map.on("baselayerchange", e => { try { localStorage.setItem("gc-base", e.name); } catch (err) {} });
    L.control.attribution({ prefix: false }).addAttribution("Relief and imagery USGS The National Map. Roads, trails and streams OpenStreetMap contributors.").addTo(map);
    setTimeout(() => GCT.keep("light"), 2500);                       // keep a local copy of the light map for instant loads
    L.control.scale({ imperial: true, metric: false }).addTo(map);
    routeG = L.layerGroup().addTo(map); stopG = L.layerGroup().addTo(map); wxG = L.layerGroup();
  }

  function draw() {
    if (state !== "ready") return;
    routeG.clearLayers(); stopG.clearLayers(); wxG.clearLayers(); markers = {};
    const col = colors[day] || "#c0392b", routes = data.routes[day] || [];
    routes.forEach(r => {
      const ll = r.c.map(([x, y]) => [y, x]);
      L.polyline(ll, { color: "#fff", weight: r.m === "d" ? 9 : 8, opacity: .85, lineCap: "round", interactive: false }).addTo(routeG);
      L.polyline(ll, { color: col, weight: r.m === "d" ? 5 : 4, opacity: 1, dashArray: DASH[r.m], lineCap: "round" })
        .bindPopup("<b>" + esc(r.t) + "</b><div>" + r.mi + " mi</div>").addTo(routeG);
    });
    const pts = [];
    Object.keys(nums).sort((a, b) => nums[a] - nums[b]).forEach(id => {
      const s = data.stops[id]; if (!s) return;
      const ll = [s.c[1], s.c[0]]; pts.push(ll);
      const icon = L.divIcon({ className: "", html: '<span class="lp" style="background:' + col + '">' + nums[id] + "</span>", iconSize: [30, 30], iconAnchor: [15, 15] });
      markers[id] = L.marker(ll, { icon, title: s.n, keyboard: true }).bindPopup(popHtml(id)).addTo(stopG);
    });
    (data.extra[day] || []).forEach(id => {
      const s = data.stops[id]; if (!s) return;
      const ll = [s.c[1], s.c[0]]; pts.push(ll);
      L.marker(ll, { icon: L.divIcon({ className: "", html: '<span class="le" style="background:' + col + '">' + esc(s.n) + "</span>", iconSize: null }),
        title: s.n, keyboard: false }).bindPopup("<b>" + esc(s.n) + "</b> <small>" + Math.round(s.z * 3.28084).toLocaleString() + " ft</small>").addTo(stopG);
    });
    drawWx();
    const cap = document.getElementById("rcap");
    if (cap) cap.textContent = pts.length ? "" : "No map for this day. The forecast above covers the places on the drive.";
    if (pts.length) map.fitBounds(L.latLngBounds(pts).pad(.2));
  }

  // Weather chips: wxFn(stopId) returns a short text like "28°F" or null.
  function drawWx() {
    if (state !== "ready") return;
    wxG.clearLayers();
    if (wxFn) for (const id of Object.keys(markers)) {
      const t = wxFn(id); if (!t) continue;
      L.marker(markers[id].getLatLng(), { interactive: false, keyboard: false,
        icon: L.divIcon({ className: "", html: '<span class="wxchip">' + esc(t) + "</span>", iconSize: null, iconAnchor: [-14, 10] }) }).addTo(wxG);
    }
    if (wxOn) wxG.addTo(map); else map.removeLayer(wxG);
  }

  window.GCR = {
    mount(o) { D = o.days; esc = o.esc; colors = o.colors; },
    init() {
      if (state !== "idle") return ready;
      state = "loading";
      ready = boot().then(() => { state = "ready"; if (pending) { const p = pending; pending = null; this.setDay(p[0], p[1]); } })
        .catch(e => { state = "failed"; throw e; });
      return ready;
    },
    setDay(id, numbers) {
      day = id; nums = numbers || {};
      if (state !== "ready") { pending = [id, numbers]; return; }
      const key = id + JSON.stringify(nums);
      if (key === drawnKey) return;
      drawnKey = key; draw();
    },
    refresh() { drawnKey = ""; if (state === "ready") this.setDay(day, nums); },
    setWeather(fn) { wxFn = fn; drawWx(); },
    showWeather(on) { wxOn = on; drawWx(); },
    focus(id) {
      if (state !== "ready" || !markers[id]) return;
      map.flyTo(markers[id].getLatLng(), Math.max(map.getZoom(), 14), { duration: 1.2 });
      markers[id].openPopup();
    },
    resize() { if (map) map.invalidateSize(); },
    get state() { return state; },
  };
})();
