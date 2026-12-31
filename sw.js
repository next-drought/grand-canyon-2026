// Offline cache for the app files: serve the saved copy at once and refresh it in the background.
// (Network-first would make every page wait for a weak connection to give up.)
// The tile files (data/*.pmtiles) are read by byte range, so tiles.js keeps its own copy in IndexedDB.
// The recap video (media/*.mp4) is streamed by byte range and never cached here.
const CACHE = "gc-trip-v6";
const SHELL = ["./", "index.html", "village-map.jpg", "leaflet/leaflet.js", "leaflet/leaflet.css",
  "leaflet/images/layers.png", "leaflet/images/layers-2x.png", "favicon.png", "icon-192.png", "apple-touch-icon.png",
  "map3d.js", "tiles.js", "region.js", "weather.js", "data/trip3d.json", "vendor/pmtiles/pmtiles.js"];
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener("fetch", e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== "GET" || u.origin !== location.origin || r.headers.has("range") || u.pathname.endsWith(".pmtiles") || u.pathname.endsWith(".mp4")) return;
  e.respondWith(caches.open(CACHE).then(async c => {
    const hit = await c.match(r, { ignoreSearch: true });
    const net = fetch(r).then(res => { if (res.ok) c.put(r, res.clone()); return res; }).catch(() => null);
    if (hit) { e.waitUntil(net); return hit; }
    return (await net) || Response.error();
  }));
});
