// Offline cache: network first, fall back to the last copy seen.
// The 3D tile files (data/*.pmtiles) are not cached here: they are read by byte range,
// so tiles.js stores an offline copy in IndexedDB when you tap "Save maps for offline".
const CACHE = "gc-trip-v3";
const SHELL = ["./", "index.html", "village-map.jpg", "leaflet/leaflet.js", "leaflet/leaflet.css",
  "leaflet/images/layers.png", "leaflet/images/layers-2x.png", "favicon.png", "icon-192.png", "apple-touch-icon.png",
  "map3d.js", "tiles.js", "region.js", "weather.js", "data/trip3d.json", "vendor/maplibre/maplibre-gl.js", "vendor/maplibre/maplibre-gl.css", "vendor/pmtiles/pmtiles.js"];
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener("fetch", e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== "GET" || u.origin !== location.origin || r.headers.has("range") || u.pathname.endsWith(".pmtiles")) return;
  e.respondWith(fetch(r).then(res => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(r, copy)); }
    return res;
  }).catch(() => caches.match(r, { ignoreSearch: true })));
});
