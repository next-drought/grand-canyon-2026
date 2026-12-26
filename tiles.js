// Shared tile and trip-data access for the satellite map and the 3D view.
// Tile files are PMTiles. If the user saved them for offline use they are read from IndexedDB,
// otherwise by HTTP range requests.
(function () {
  "use strict";
  const abs = p => new URL(p, new URL(".", location.href)).href;
  const FILES = { imagery: abs("data/imagery.pmtiles"), terrain: abs("data/terrain.pmtiles") };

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

  const cache = {};
  let protocol = null;
  // { pm, url, offline } for "imagery" or "terrain". url is for MapLibre ("pmtiles://...").
  function source(name) {
    if (!cache[name]) cache[name] = (async () => {
      const blob = await idbGet(name);
      const src = blob ? new BlobSource(blob, "gc-" + name) : new pmtiles.FetchSource(FILES[name]);
      const pm = new pmtiles.PMTiles(src);
      if (protocol) protocol.add(pm);
      return { pm, key: src.getKey(), url: "pmtiles://" + src.getKey(), offline: !!blob };
    })();
    return cache[name];
  }
  // MapLibre needs the pmtiles:// protocol; call once with the maplibregl global.
  async function useWithMapLibre(maplibre) {
    if (!protocol) {
      protocol = new pmtiles.Protocol();
      maplibre.addProtocol("pmtiles", protocol.tile);
      for (const name of Object.keys(cache)) protocol.add((await cache[name]).pm);
    }
    return protocol;
  }

  let trip = null;
  function tripData() {
    if (!trip) trip = fetch("data/trip3d.json").then(r => { if (!r.ok) throw new Error("trip3d.json " + r.status); return r.json(); })
      .then(d => { d.extra = d.extra || {}; return d; });
    return trip;
  }

  async function savedOffline() { return !!(await idbGet("imagery")) && !!(await idbGet("terrain")); }

  // Download both tile files into IndexedDB. onProgress(text) is called while it runs.
  async function saveOffline(onProgress) {
    for (const name of ["imagery", "terrain"]) {
      const r = await fetch(FILES[name]);
      if (!r.ok) throw new Error(name + " " + r.status);
      const total = +r.headers.get("content-length") || 0, rd = r.body.getReader(), parts = []; let got = 0;
      for (;;) {
        const { done, value } = await rd.read(); if (done) break;
        parts.push(value); got += value.length;
        onProgress && onProgress("Saving " + name + " " + (got / 1e6).toFixed(0) + (total ? " of " + (total / 1e6).toFixed(0) : "") + " MB");
      }
      await idbPut(name, new Blob(parts));
    }
  }

  window.GCT = { FILES, source, useWithMapLibre, tripData, savedOffline, saveOffline };
})();
