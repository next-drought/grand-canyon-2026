# Grand Canyon trip, Dec 28-31, 2026

Unofficial mobile-friendly trip companion for the South Rim. Static site, no build step.

- `index.html`: the app. Day schedule, forecast card, and the map: a satellite region map or the park lodges' village drawing (`village-map.jpg`), plus a 3D terrain tab. Leaflet is in `leaflet/`.
- `region.js`: the satellite map (Leaflet on USGS imagery from `data/imagery.pmtiles`, routes and stops from `data/trip3d.json`).
- `map3d.js`: the 3D terrain tab (MapLibre GL JS in `vendor/maplibre/`, terrain from `data/terrain.pmtiles`).
- `tiles.js`: shared PMTiles access (`vendor/pmtiles/`) and the offline copy of the tile files in IndexedDB.
- `weather.js`: forecast from the National Weather Service gridded forecast (hourly, per stop, adjusted for elevation), with Open-Meteo as a per-place fallback, plus NWS alerts. Shown on the schedule, a day card and map chips. Needs signal to refresh; the last copy is kept.
- `sw.js`: service worker for offline use of the app files. "Save maps for offline" stores the two tile files on the device.

Rebuild the data (Python with `pmtiles pillow numpy tifffile imagecodecs`):

    python3 tools/build_tiles.py imagery     # USGS Imagery
    python3 tools/build_tiles.py terrain     # USGS 3DEP 10 m elevation
    python3 tools/build_trip3d.py            # routes snapped to OpenStreetMap roads and trails

Data: USGS The National Map (public domain); roads, trails and places from OpenStreetMap contributors (ODbL); forecast from the National Weather Service (fallback: Open-Meteo).
