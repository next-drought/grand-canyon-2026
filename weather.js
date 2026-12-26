// Forecast for the trip, injected into the schedule, a per-day card and map chips.
// Primary source: National Weather Service gridded forecast (hourly, 2.5 km grid, human edited).
// Fallback per place: Open-Meteo model, used only if the NWS request for that place fails.
// National Weather Service alerts are shown as a banner.
(function () {
  "use strict";
  const NWS = "https://api.weather.gov";
  const OM = "https://api.open-meteo.com/v1/forecast";
  const OM_HOURLY = "temperature_2m,precipitation_probability,precipitation,snowfall,weather_code,wind_speed_10m,wind_gusts_10m";
  const CACHE_KEY = "gc-wx-v2", STALE_MS = 45 * 60 * 1000;
  const TRIP_END = Date.parse("2026-12-31T23:59:59-07:00");
  const LAPSE_F_PER_M = 3.0 / 304.8;   // 3 F per 1000 ft, applied between the forecast grid's mean height and the stop
  // places shown in each day's card: [stop id, label]
  const CARD = {
    "dec-28": [["phx", "Phoenix"], ["flg", "Flagstaff"], ["hotel", "Tusayan"]],
    "dec-29": [["eltovar", "South Rim"], ["cedar", "Cedar Ridge, below the rim"]],
    "dec-30": [["eltovar", "South Rim"], ["rest", "Bright Angel, 1.5 Mile Resthouse"], ["dvd", "Desert View"]],
    "dec-31": [["hotel", "Tusayan"], ["flg", "Flagstaff"], ["phx", "Phoenix"]],
  };
  const HIKE = { "dec-29": ["cedar", "11:00", "Cedar Ridge"], "dec-30": ["rest", "11:00", "the 1.5 Mile Resthouse"] };
  const ALERT_POINTS = [[36.057, -112.138], [35.971, -112.128], [35.198, -111.651]];

  let D = null, esc = s => String(s), trip = null, onUpdate = () => {};
  let wx = { grids: {}, loc: {}, om: {} }, stamp = 0, status = "idle", alerts = [], stale = false;

  const OM_CODES = { 0: "Clear", 1: "Mostly clear", 2: "Partly cloudy", 3: "Overcast", 45: "Fog", 48: "Freezing fog",
    51: "Light drizzle", 53: "Drizzle", 55: "Heavy drizzle", 56: "Freezing drizzle", 57: "Freezing drizzle",
    61: "Light rain", 63: "Rain", 65: "Heavy rain", 66: "Freezing rain", 67: "Freezing rain",
    71: "Light snow", 73: "Snow", 75: "Heavy snow", 77: "Snow grains", 80: "Rain showers", 81: "Rain showers", 82: "Heavy showers",
    85: "Snow showers", 86: "Heavy snow showers", 95: "Thunderstorm", 96: "Thunderstorm, hail", 99: "Thunderstorm, hail" };
  const snowy = t => /snow|flurr|sleet|wintry/i.test(t || "");
  const f0 = v => Math.round(v);
  const ft = m => Math.round(m * 3.28084).toLocaleString();

  // ---------- time ----------
  // Arizona does not observe daylight time: local = UTC - 7 all year. Hour keys look like "2026-12-29T07:00".
  const azKey = ms => new Date(ms - 7 * 3600000).toISOString().slice(0, 13) + ":00";
  function hourKey(iso, plusMin) {
    const ms = Date.parse(iso) + (plusMin || 0) * 60000;
    return azKey(Math.round(ms / 3600000) * 3600000);          // nearest hour
  }

  // ---------- sun (NOAA algorithm), Arizona local time ----------
  function sun(lat, lon, date) {
    const rad = Math.PI / 180, [y, m, d] = date.split("-").map(Number);
    const N = Math.floor((Date.UTC(y, m - 1, d) - Date.UTC(y, 0, 0)) / 864e5), lngH = lon / 15;
    const calc = rise => {
      const t = N + ((rise ? 6 : 18) - lngH) / 24, M = 0.9856 * t - 3.289;
      let L = M + 1.916 * Math.sin(M * rad) + 0.02 * Math.sin(2 * M * rad) + 282.634; L = (L % 360 + 360) % 360;
      let RA = Math.atan(0.91764 * Math.tan(L * rad)) / rad; RA = (RA % 360 + 360) % 360;
      RA = (RA + (Math.floor(L / 90) * 90 - Math.floor(RA / 90) * 90)) / 15;
      const sinD = 0.39782 * Math.sin(L * rad), cosD = Math.cos(Math.asin(sinD));
      const cosH = (Math.cos(90.833 * rad) - sinD * Math.sin(lat * rad)) / (cosD * Math.cos(lat * rad));
      const H = (rise ? 360 - Math.acos(cosH) / rad : Math.acos(cosH) / rad) / 15;
      const UT = (((H + RA - 0.06571 * t - 6.622 - lngH) % 24) + 24) % 24;
      const loc = (UT - 7 + 24) % 24, mins = Math.round(loc * 60);
      return String(Math.floor(mins / 60)).padStart(2, "0") + ":" + String(mins % 60).padStart(2, "0");
    };
    return { rise: calc(true), set: calc(false) };
  }

  // ---------- NWS adapter ----------
  function parseWind(s) {
    const m = String(s || "").match(/(\d+)(?:\s*to\s*(\d+))?\s*mph/);
    return m ? [+m[1], m[2] ? +m[2] : +m[1]] : [null, null];
  }
  function isoHours(dur) {
    const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(dur || "");
    if (!m) return 1;
    return Math.max(1, Math.round((+m[1] || 0) * 24 + (+m[2] || 0) + (+m[3] || 0) / 60));
  }
  // Raw grid series ("2026-12-26T10:00:00+00:00/PT6H") to { hourKey: value }. spread: divide totals across the hours.
  function expand(series, scale, spread) {
    const out = {};
    for (const v of (series && series.values) || []) {
      if (v.value == null) continue;
      const [st, dur] = v.validTime.split("/"), hrs = isoHours(dur), t0 = Date.parse(st);
      for (let i = 0; i < Math.min(hrs, 240); i++) out[azKey(t0 + i * 3600000)] = spread ? v.value * scale / hrs : v.value * scale;
    }
    return out;
  }
  function buildNws(hourly, raw) {
    const gust = expand(raw && raw.windGust, 0.621371, false);
    const snow = expand(raw && raw.snowfallAmount, 1 / 25.4, true), qpf = expand(raw && raw.quantitativePrecipitation, 1 / 25.4, true);
    const h = {};
    for (const p of hourly.periods || []) {
      const k = azKey(Date.parse(p.startTime)), [w1, w2] = parseWind(p.windSpeed);
      const t = p.temperatureUnit === "C" ? p.temperature * 9 / 5 + 32 : p.temperature;
      h[k] = { t, pop: p.probabilityOfPrecipitation ? p.probabilityOfPrecipitation.value : null, text: p.shortForecast || "",
        wind: w1 == null ? null : (w1 + w2) / 2, gust: gust[k] != null ? gust[k] : null, snow: snow[k] || 0, precip: qpf[k] || 0 };
    }
    return { src: "nws", z: hourly.elevation ? hourly.elevation.value : null, h };
  }

  // ---------- Open-Meteo adapter ----------
  function buildOm(json) {
    const hh = json.hourly || {}, h = {};
    (hh.time || []).forEach((k, i) => {
      const g = n => (hh[n] ? hh[n][i] : null);
      h[k] = { t: g("temperature_2m"), pop: g("precipitation_probability"), text: OM_CODES[g("weather_code")] || "",
        wind: g("wind_speed_10m"), gust: g("wind_gusts_10m"), snow: g("snowfall") || 0, precip: g("precipitation") || 0 };
    });
    return { src: "om", z: json.elevation, h };
  }
  // Open-Meteo reply for several places is an array, for one place an object.
  function normaliseOm(ids, json) {
    const arr = Array.isArray(json) ? json : [json];
    if (arr.length !== ids.length) throw new Error("forecast reply had " + arr.length + " places, expected " + ids.length);
    const out = {}; ids.forEach((id, i) => { out[id] = buildOm(arr[i]); }); return out;
  }

  // ---------- fetching ----------
  function wanted() {
    const ids = new Set();
    for (const k of Object.keys(D)) {
      D[k].ev.forEach(e => { const id = e[2] || e[5]; if (id) ids.add(id); });
      (CARD[k] || []).forEach(([id]) => ids.add(id));
    }
    Object.values(HIKE).forEach(h => ids.add(h[0]));
    return [...ids].filter(id => trip.stops[id]);
  }

  // fetch with a timeout so a weak connection never leaves the page waiting
  async function fetchT(url, opts, ms) {
    const c = new AbortController(), t = setTimeout(() => c.abort(), ms || 12000);
    try { return await fetch(url, Object.assign({}, opts, { signal: c.signal })); } finally { clearTimeout(t); }
  }
  async function nwsGet(path) {
    let err;
    for (let i = 0; i < 2; i++) {
      try {
        const r = await fetchT(NWS + path, { headers: { Accept: "application/geo+json" } });
        if (r.ok) return await r.json();
        err = new Error("nws " + r.status);
        if (r.status < 500) break;
      } catch (e) { err = e; }
    }
    throw err;
  }
  // Phase 1: hourly temperature, wind, chance of rain or snow (small). Phase 2 (enrich): gusts and snow amounts (large).
  async function fetchGrids(gs) {
    const hourly = {};
    await Promise.all(gs.map(async g => {
      try { hourly[g] = (await nwsGet("/gridpoints/" + g + "/forecast/hourly")).properties; } catch (e) { /* this place falls back */ }
    }));
    const grids = {};
    Object.keys(hourly).forEach(g => { grids[g] = buildNws(hourly[g], null); });
    const enrich = async () => {
      const out = {};
      await Promise.all(Object.keys(hourly).map(async g => {
        const raw = await nwsGet("/gridpoints/" + g).catch(() => null);
        out[g] = buildNws(hourly[g], raw && raw.properties);
      }));
      return out;
    };
    return { grids, enrich };
  }
  async function fetchOm(ids) {
    const q = new URLSearchParams({
      latitude: ids.map(i => trip.stops[i].c[1]).join(","), longitude: ids.map(i => trip.stops[i].c[0]).join(","),
      elevation: ids.map(i => trip.stops[i].z).join(","), hourly: OM_HOURLY,
      temperature_unit: "fahrenheit", wind_speed_unit: "mph", precipitation_unit: "inch", timezone: "America/Phoenix",
      start_date: "2026-12-28", end_date: "2026-12-31",
    });
    const res = await fetchT(OM + "?" + q, {});
    if (!res.ok) throw new Error("open-meteo " + res.status);
    return normaliseOm(ids, await res.json());
  }

  function lapse(gridZ, stopZ) {
    if (gridZ == null || stopZ == null) return 0;
    return Math.max(-6, Math.min(6, Math.round((gridZ - stopZ) * LAPSE_F_PER_M * 10) / 10));
  }

  async function fetchForecast() {
    const ids = wanted(), gs = [...new Set(ids.map(i => trip.stops[i].g).filter(Boolean))];
    const { grids, enrich } = await fetchGrids(gs);
    const out = { grids, loc: {}, om: {} }, miss = [];
    ids.forEach(id => {
      const s = trip.stops[id];
      if (grids[s.g]) out.loc[id] = { g: s.g, adj: lapse(grids[s.g].z, s.z) }; else miss.push(id);
    });
    if (miss.length) { try { out.om = await fetchOm(miss); } catch (e) { if (!Object.keys(grids).length) throw e; } }
    return { out, enrich };
  }

  async function fetchAlerts() {
    const seen = new Map();
    await Promise.all(ALERT_POINTS.map(async ([lat, lon], i) => {
      try {
        const j = await nwsGet("/alerts/active?point=" + lat + "," + lon);
        (j.features || []).forEach(f => { const p = f.properties; if (!seen.has(p.id)) seen.set(p.id, { id: p.id, event: p.event, severity: p.severity, headline: p.headline,
          ends: p.ends || p.expires, area: p.areaDesc, text: (p.description || "").replace(/\s+/g, " ").trim(), instr: (p.instruction || "").replace(/\s+/g, " ").trim(), where: i }); });
      } catch (e) { /* alerts are optional */ }
    }));
    return [...seen.values()];
  }

  const save = () => { try { localStorage.setItem(CACHE_KEY, JSON.stringify({ t: stamp, wx, alerts })); } catch (e) {} };
  const restore = () => { try { return JSON.parse(localStorage.getItem(CACHE_KEY)); } catch (e) { return null; } };
  const has = () => Object.keys(wx.loc).length + Object.keys(wx.om).length > 0;

  async function load(force) {
    if (!trip) trip = await GCT.tripData();
    const c = restore();
    if (c && c.wx) { wx = c.wx; stamp = c.t; alerts = c.alerts || []; }
    if (!force && c && Date.now() - c.t < STALE_MS) { status = "ready"; stale = false; onUpdate(); return; }
    if (Date.now() > TRIP_END) { status = c ? "ready" : "none"; onUpdate(); return; }   // trip is over
    status = has() ? "ready" : "loading"; onUpdate();
    if (!force) await new Promise(r => setTimeout(r, 1500));      // let the map draw first
    try {
      const f = await fetchForecast();
      wx = f.out; stamp = Date.now(); stale = false; status = "ready"; save(); onUpdate();
      const [grids, al] = await Promise.all([f.enrich().catch(() => null), fetchAlerts()]);
      if (grids && Object.keys(grids).length) wx = Object.assign({}, wx, { grids });
      alerts = al; save();
    } catch (e) {
      stale = true; status = has() ? "ready" : "failed";
    }
    onUpdate();
  }

  // ---------- lookups ----------
  function rec(id) {
    const l = wx.loc[id];
    if (l && wx.grids[l.g]) return { h: wx.grids[l.g].h, adj: l.adj, src: "nws" };
    if (wx.om[id]) return { h: wx.om[id].h, adj: 0, src: "om" };
    return null;
  }
  function windChill(t, w) { return t <= 50 && w >= 3 ? 35.74 + 0.6215 * t - 35.75 * Math.pow(w, 0.16) + 0.4275 * t * Math.pow(w, 0.16) : t; }
  function shape(r, x) {
    if (!x || x.t == null) return null;
    const t = x.t + r.adj;
    return { t, feel: x.wind != null ? windChill(t, x.wind) : t, pop: x.pop, text: x.text, wind: x.wind, gust: x.gust, snow: x.snow, precip: x.precip };
  }
  function hourAt(id, iso, plusMin) {
    const r = rec(id); if (!r) return null;
    return shape(r, r.h[hourKey(iso, plusMin)]);
  }
  function dayAt(id, day) {
    const r = rec(id); if (!r) return null;
    const date = "2026-12-" + day.slice(4), hrs = [];
    for (let h = 0; h < 24; h++) { const x = shape(r, r.h[date + "T" + String(h).padStart(2, "0") + ":00"]); if (x) hrs.push([h, x]); }
    if (hrs.length < 12) return null;                            // not enough of the day to summarise
    const ts = hrs.map(([, x]) => x.t), pops = hrs.map(([, x]) => x.pop).filter(v => v != null), gs = hrs.map(([, x]) => x.gust != null ? x.gust : x.wind).filter(v => v != null);
    const count = {};
    hrs.filter(([h]) => h >= 7 && h <= 18).forEach(([, x]) => { if (x.text) count[x.text] = (count[x.text] || 0) + 1; });
    const text = Object.keys(count).sort((a, b) => count[b] - count[a])[0] || "";
    const s = sun(trip.stops[id].c[1], trip.stops[id].c[0], date);
    return { text, hi: Math.max(...ts), lo: Math.min(...ts), pop: pops.length ? Math.max(...pops) : null,
      precip: hrs.reduce((a, [, x]) => a + (x.precip || 0), 0), snow: hrs.reduce((a, [, x]) => a + (x.snow || 0), 0),
      gust: gs.length ? Math.max(...gs) : null, rise: date + "T" + s.rise, set: date + "T" + s.set, src: r.src };
  }

  const bad = h => h && ((snowy(h.text) && (h.pop == null || h.pop >= 30)) || /thunder|freezing/i.test(h.text) || (h.gust != null && h.gust >= 35) || h.snow > 0.05);

  function text(h) {
    if (!h) return "";
    const p = [f0(h.t) + "°F" + (Math.abs(h.feel - h.t) >= 5 ? " (feels " + f0(h.feel) + "°)" : ""), h.text];
    if (h.wind != null) p.push("wind " + f0(h.wind) + " mph" + (h.gust != null && h.gust - h.wind >= 8 ? ", gusts " + f0(h.gust) : ""));
    if (h.pop != null && h.pop >= 20) p.push(f0(h.pop) + "% precip");
    if (h.snow > 0.05) p.push(h.snow.toFixed(1) + " in snow/h");
    return p.filter(Boolean).join(" · ");
  }

  // ---------- views ----------
  const evLoc = e => e[2] || e[5];

  function line(day, i) {
    const e = D[day] && D[day].ev[i]; if (!e) return "";
    const id = evLoc(e), h = id && hourAt(id, e[1]);
    if (!h) return "";
    return '<div class="wxl' + (bad(h) ? " bad" : "") + '">' + esc(text(h)) + "</div>";
  }

  function chip(day, id) {
    const e = D[day] && D[day].ev.find(x => evLoc(x) === id); if (!e) return null;
    const h = hourAt(id, e[1]); if (!h) return null;
    return f0(h.t) + "°F" + (snowy(h.text) && (h.pop == null || h.pop >= 30) ? " snow" : "");
  }

  const clock = iso => { const [H, M] = iso.slice(11, 16).split(":"); const h = +H; return (h % 12 || 12) + ":" + M + (h < 12 ? " AM" : " PM"); };

  function card(day) {
    if (status === "none") return '<p class="note">The trip is over, so there is no forecast to show.</p>';
    if (status === "loading" && !has()) return '<p class="note">Loading the forecast...</p>';
    if (status === "failed") return '<p class="note">Forecast unavailable. It needs a data connection the first time; try again when you have signal.</p>';
    const srcs = new Set();
    const rows = (CARD[day] || []).map(([id, label]) => {
      const d = dayAt(id, day); if (!d) return "";
      srcs.add(d.src);
      const sev = (snowy(d.text) && (d.pop == null || d.pop >= 30)) || (d.gust != null && d.gust >= 35) || d.snow > 0.3;
      return '<div class="wxr' + (sev ? " bad" : "") + '"><div><b>' + esc(label) + "</b> <small>" + ft(trip.stops[id].z) + " ft</small></div>" +
        "<div>" + f0(d.hi) + " / " + f0(d.lo) + "°F" + (d.text ? " · " + esc(d.text) : "") + "</div>" +
        '<div class="how">' + (d.pop != null ? f0(d.pop) + "% chance of precipitation" : "") + (d.precip >= 0.01 ? ", " + d.precip.toFixed(2) + " in" : "") +
        (d.snow > 0.05 ? ", " + d.snow.toFixed(1) + " in of snow" : "") + (d.gust != null ? " · gusts to " + f0(d.gust) + " mph" : "") + "</div></div>";
    }).join("");
    if (!rows) return '<p class="note">No forecast yet for this day. Forecasts reach about 7 days ahead.</p>';
    let hikeRow = "";
    const hk = HIKE[day];
    if (hk) {
      const iso = day.replace("dec-", "2026-12-") + "T" + hk[1] + ":00-07:00";
      const h = hourAt(hk[0], iso), rim = hourAt("eltovar", iso);
      if (h && rim) { const dt = h.t - rim.t;
        hikeRow = '<p class="how">At ' + esc(hk[2]) + " at " + clock(iso) + ": " + f0(h.t) + "°F, " + Math.abs(f0(dt)) + "° " + (dt >= 0 ? "warmer" : "colder") + " than the rim. " + esc(h.text) + ".</p>"; }
    }
    const first = dayAt((CARD[day] || [])[0] && CARD[day][0][0], day);
    const sunRow = first ? '<p class="how">Sunrise ' + clock(first.rise) + ", sunset " + clock(first.set) + ".</p>" : "";
    const who = [srcs.has("nws") ? "National Weather Service" : "", srcs.has("om") ? "Open-Meteo model" : ""].filter(Boolean).join(" and ");
    const upd = stamp ? '<p class="note">' + who + ", adjusted for each place's elevation. " + (stale ? "Offline copy from " : "Updated ") +
      new Date(stamp).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + '. <button class="lnk" id="wxr">Refresh</button></p>' : "";
    return rows + hikeRow + sunRow + upd;
  }

  function alertsHtml() {
    if (!alerts.length) return "";
    const order = { Extreme: 0, Severe: 1, Moderate: 2, Minor: 3, Unknown: 4 };
    return alerts.sort((a, b) => (order[a.severity] ?? 4) - (order[b.severity] ?? 4)).map(a => {
      const until = a.ends ? " until " + new Date(a.ends).toLocaleString([], { weekday: "short", hour: "numeric", timeZone: "America/Phoenix" }) : "";
      return '<details class="alert s-' + esc(a.severity || "Unknown") + '"><summary><b>' + esc(a.event) + "</b>" + esc(until) + "</summary><p>" +
        esc((a.text || a.headline || "").slice(0, 600)) + (a.instr ? "</p><p><b>What to do:</b> " + esc(a.instr.slice(0, 300)) : "") + "</p></details>";
    }).join("");
  }

  window.GCWX = {
    mount(o) { D = o.days; esc = o.esc; onUpdate = o.onUpdate || onUpdate; },
    load, line, chip, card, alertsHtml,
    ready() { return has(); },
    get status() { return status; },
    _t: { hourKey, azKey, sun, buildNws, buildOm, normaliseOm, expand, isoHours, parseWind, lapse, text },   // exposed for tests
    _set(w, a) { wx = w; alerts = a || []; status = "ready"; stamp = Date.now(); },
    _init(days, tripData, escFn) { D = days; trip = tripData; if (escFn) esc = escFn; },
  };
})();
