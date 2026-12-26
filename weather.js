// Forecast for the trip: Open-Meteo hourly data per stop (elevation adjusted) plus National Weather Service alerts.
// Injected into the schedule (weather at each event's time and place), a per-day card, and map chips.
(function () {
  "use strict";
  const OM = "https://api.open-meteo.com/v1/forecast";
  const HOURLY = "temperature_2m,apparent_temperature,precipitation_probability,precipitation,snowfall,weather_code,wind_speed_10m,wind_gusts_10m,visibility,freezing_level_height";
  const DAILY = "weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,snowfall_sum,precipitation_probability_max,wind_gusts_10m_max,sunrise,sunset";
  const TRIP = { start: "2026-12-28", end: "2026-12-31" };
  const CACHE_KEY = "gc-wx-v1", STALE_MS = 30 * 60 * 1000;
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
  let wx = {}, stamp = 0, status = "idle", alerts = [], stale = false;

  const CODES = { 0: "Clear", 1: "Mostly clear", 2: "Partly cloudy", 3: "Overcast", 45: "Fog", 48: "Freezing fog",
    51: "Light drizzle", 53: "Drizzle", 55: "Heavy drizzle", 56: "Freezing drizzle", 57: "Freezing drizzle",
    61: "Light rain", 63: "Rain", 65: "Heavy rain", 66: "Freezing rain", 67: "Freezing rain",
    71: "Light snow", 73: "Snow", 75: "Heavy snow", 77: "Snow grains", 80: "Rain showers", 81: "Rain showers", 82: "Heavy showers",
    85: "Snow showers", 86: "Heavy snow showers", 95: "Thunderstorm", 96: "Thunderstorm, hail", 99: "Thunderstorm, hail" };
  const cond = c => CODES[c] || "Unknown";
  const isSnow = c => (c >= 71 && c <= 77) || c === 85 || c === 86;
  const isWet = c => c >= 51 && c <= 99;
  const f0 = v => Math.round(v);
  const ft = m => Math.round(m * 3.28084).toLocaleString();

  // ---------- time ----------
  // Event times carry the Arizona offset (-07:00, no daylight time). Forecast hours are Arizona local.
  function hourKey(iso, plusMin) {
    const ms = Date.parse(iso) + (plusMin || 0) * 60000;
    const h = Math.round(ms / 3600000) * 3600000;           // nearest hour
    return new Date(h - 7 * 3600000).toISOString().slice(0, 13) + ":00";
  }
  const dayKey = iso => new Date(Date.parse(iso) - 7 * 3600000).toISOString().slice(0, 10);

  // ---------- data ----------
  function wanted() {
    const ids = new Set();
    for (const k of Object.keys(D)) {
      D[k].ev.forEach(e => { const id = e[2] || e[5]; if (id) ids.add(id); });
      (CARD[k] || []).forEach(([id]) => ids.add(id));
    }
    Object.values(HIKE).forEach(h => ids.add(h[0]));
    return [...ids].filter(id => trip.stops[id]);
  }

  // The API only forecasts about 16 days ahead; ask for the part of the trip it can give.
  function range(now) {
    const today = new Date(now - 7 * 3600000).toISOString().slice(0, 10);
    const horizon = new Date(Date.parse(today + "T00:00:00Z") + 15 * 864e5).toISOString().slice(0, 10);
    const start = TRIP.start < today ? today : TRIP.start;
    const end = TRIP.end > horizon ? horizon : TRIP.end;
    return start <= end ? { start, end } : null;
  }

  // Normalise an Open-Meteo reply (object for one place, array for several) into { id: { h, d, z } }.
  function normalise(ids, json) {
    const arr = Array.isArray(json) ? json : [json];
    if (arr.length !== ids.length) throw new Error("forecast reply had " + arr.length + " places, expected " + ids.length);
    const out = {};
    ids.forEach((id, i) => { out[id] = { h: arr[i].hourly || {}, d: arr[i].daily || {}, z: arr[i].elevation }; });
    return out;
  }

  // If the service rejects a variable name, retry with the core set so the forecast still shows.
  const CORE_HOURLY = "temperature_2m,apparent_temperature,precipitation_probability,snowfall,weather_code,wind_speed_10m,wind_gusts_10m";
  const CORE_DAILY = "weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,snowfall_sum,sunrise,sunset";
  async function fetchForecast() {
    const ids = wanted(), r = range(Date.now());
    if (!r) return null;
    const base = {
      latitude: ids.map(i => trip.stops[i].c[1]).join(","), longitude: ids.map(i => trip.stops[i].c[0]).join(","),
      elevation: ids.map(i => trip.stops[i].z).join(","),
      temperature_unit: "fahrenheit", wind_speed_unit: "mph", precipitation_unit: "inch", timezone: "America/Phoenix",
      start_date: r.start, end_date: r.end,
    };
    let res = await fetch(OM + "?" + new URLSearchParams({ ...base, hourly: HOURLY, daily: DAILY }));
    if (res.status === 400) res = await fetch(OM + "?" + new URLSearchParams({ ...base, hourly: CORE_HOURLY, daily: CORE_DAILY }));
    if (!res.ok) throw new Error("forecast " + res.status);
    return normalise(ids, await res.json());
  }

  async function fetchAlerts() {
    const seen = new Map();
    await Promise.all(ALERT_POINTS.map(async ([lat, lon], i) => {
      try {
        const r = await fetch("https://api.weather.gov/alerts/active?point=" + lat + "," + lon, { headers: { Accept: "application/geo+json" } });
        if (!r.ok) return;
        const j = await r.json();
        (j.features || []).forEach(f => { const p = f.properties; if (!seen.has(p.id)) seen.set(p.id, { id: p.id, event: p.event, severity: p.severity, headline: p.headline,
          ends: p.ends || p.expires, area: p.areaDesc, text: (p.description || "").replace(/\s+/g, " ").trim(), instr: (p.instruction || "").replace(/\s+/g, " ").trim(), where: i }); });
      } catch (e) { /* alerts are optional */ }
    }));
    return [...seen.values()];
  }

  const save = () => { try { localStorage.setItem(CACHE_KEY, JSON.stringify({ t: stamp, wx, alerts })); } catch (e) {} };
  const restore = () => { try { return JSON.parse(localStorage.getItem(CACHE_KEY)); } catch (e) { return null; } };

  async function load(force) {
    if (!trip) trip = await GCT.tripData();
    const c = restore();
    if (c && c.wx) { wx = c.wx; stamp = c.t; alerts = c.alerts || []; }
    if (!force && c && Date.now() - c.t < STALE_MS) { status = "ready"; stale = false; onUpdate(); return; }
    if (!range(Date.now())) { status = c ? "ready" : "none"; onUpdate(); return; }   // trip is over
    status = c ? "ready" : "loading"; onUpdate();
    try {
      const fresh = await fetchForecast();
      if (fresh) { wx = fresh; stamp = Date.now(); stale = false; status = "ready"; }
      alerts = await fetchAlerts();
      save();
    } catch (e) {
      stale = true;
      status = Object.keys(wx).length ? "ready" : "failed";
    }
    onUpdate();
  }

  // ---------- lookups ----------
  function hourAt(id, iso, plusMin) {
    const w = wx[id]; if (!w || !w.h || !w.h.time) return null;
    const i = w.h.time.indexOf(hourKey(iso, plusMin)); if (i < 0) return null;
    const g = k => (w.h[k] ? w.h[k][i] : null);
    return { t: g("temperature_2m"), feel: g("apparent_temperature"), pop: g("precipitation_probability"), precip: g("precipitation"), snow: g("snowfall"),
      code: g("weather_code"), wind: g("wind_speed_10m"), gust: g("wind_gusts_10m"), vis: g("visibility"), frz: g("freezing_level_height") };
  }
  function dayAt(id, day) {
    const w = wx[id]; if (!w || !w.d || !w.d.time) return null;
    const date = "2026-12-" + day.slice(4);
    const i = w.d.time.indexOf(date); if (i < 0) return null;
    const g = k => (w.d[k] ? w.d[k][i] : null);
    return { code: g("weather_code"), hi: g("temperature_2m_max"), lo: g("temperature_2m_min"), precip: g("precipitation_sum"), snow: g("snowfall_sum"),
      pop: g("precipitation_probability_max"), gust: g("wind_gusts_10m_max"), rise: g("sunrise"), set: g("sunset") };
  }

  const bad = h => h && (isSnow(h.code) || h.code === 66 || h.code === 67 || h.code === 56 || h.code === 57 || (h.gust != null && h.gust >= 35) || (h.snow != null && h.snow > 0.05) || h.code >= 95);

  function text(h) {
    if (!h || h.t == null) return "";
    const p = [f0(h.t) + "°F" + (h.feel != null && Math.abs(h.feel - h.t) >= 6 ? " (feels " + f0(h.feel) + "°)" : ""), cond(h.code)];
    if (h.wind != null) p.push("wind " + f0(h.wind) + " mph" + (h.gust != null && h.gust - h.wind >= 8 ? ", gusts " + f0(h.gust) : ""));
    if (h.pop != null && h.pop >= 20) p.push(f0(h.pop) + "% precip");
    if (h.snow > 0.05) p.push(h.snow.toFixed(1) + " in snow/h");
    return p.join(" · ");
  }

  // ---------- views ----------
  function evLoc(e) { return e[2] || e[5]; }

  function line(day, i) {
    const e = D[day] && D[day].ev[i]; if (!e) return "";
    const id = evLoc(e), h = id && hourAt(id, e[1]);
    if (!h) return "";
    return '<div class="wxl' + (bad(h) ? " bad" : "") + '">' + esc(text(h)) + "</div>";
  }

  function chip(day, id) {
    const e = D[day] && D[day].ev.find(x => evLoc(x) === id); if (!e) return null;
    const h = hourAt(id, e[1]); if (!h || h.t == null) return null;
    return f0(h.t) + "°F" + (isSnow(h.code) ? " snow" : "");
  }

  const clock = iso => { if (!iso) return ""; const [H, M] = iso.slice(11, 16).split(":"); const h = +H; return (h % 12 || 12) + ":" + M + (h < 12 ? " AM" : " PM"); };

  function card(day) {
    if (status === "none") return '<p class="note">The trip is over, so there is no forecast to show.</p>';
    if (status === "loading" && !Object.keys(wx).length) return '<p class="note">Loading the forecast...</p>';
    if (status === "failed") return '<p class="note">Forecast unavailable. It needs a data connection the first time; try again when you have signal.</p>';
    const rows = (CARD[day] || []).map(([id, label]) => {
      const d = dayAt(id, day); if (!d) return "";
      const wet = d.precip != null && d.precip >= 0.01;
      const sev = isSnow(d.code) || (d.gust != null && d.gust >= 35) || d.snow > 0.3;
      return '<div class="wxr' + (sev ? " bad" : "") + '"><div><b>' + esc(label) + "</b> <small>" + ft(trip.stops[id].z) + " ft</small></div>" +
        "<div>" + f0(d.hi) + " / " + f0(d.lo) + "°F · " + esc(cond(d.code)) + "</div>" +
        '<div class="how">' + (d.pop != null ? f0(d.pop) + "% chance of precipitation" : "") + (wet ? ", " + d.precip.toFixed(2) + " in" : "") +
        (d.snow > 0.05 ? ", " + d.snow.toFixed(1) + " in of snow" : "") + (d.gust != null ? " · gusts to " + f0(d.gust) + " mph" : "") + "</div></div>";
    }).join("");
    if (!rows) return '<p class="note">No forecast yet for this day. Forecasts reach about 16 days ahead.</p>';
    const hk = HIKE[day]; let hikeRow = "";
    if (hk) {
      const iso = day.replace("dec-", "2026-12-") + "T" + hk[1] + ":00-07:00";
      const h = hourAt(hk[0], iso), rim = hourAt("eltovar", iso);
      if (h && rim) { const dt = h.t - rim.t;
        hikeRow = '<p class="how">At ' + esc(hk[2]) + " at " + clock(iso) + ": " + f0(h.t) + "°F, " + Math.abs(f0(dt)) + "° " + (dt >= 0 ? "warmer" : "colder") + " than the rim. " + esc(cond(h.code)) + ".</p>"; }
    }
    const v = dayAt((CARD[day][0] || [])[0], day);
    const sun = v && v.rise ? '<p class="how">Sunrise ' + clock(v.rise) + ", sunset " + clock(v.set) + ".</p>" : "";
    const upd = stamp ? '<p class="note">Open-Meteo forecast, adjusted for each place\'s elevation. ' + (stale ? "Offline copy from " : "Updated ") +
      new Date(stamp).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + '. <button class="lnk" id="wxr">Refresh</button></p>' : "";
    return rows + hikeRow + sun + upd;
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
    ready() { return Object.keys(wx).length > 0; },
    get status() { return status; },
    _t: { hourKey, dayKey, range, normalise, text, cond },   // exposed for tests
    _set(w, a) { wx = w; alerts = a || []; status = "ready"; stamp = Date.now(); },
    _init(days, tripData, escFn) { D = days; trip = tripData; if (escFn) esc = escFn; },
  };
})();
