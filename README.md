# Grand Canyon trip, Dec 28-31, 2026

Unofficial mobile-friendly trip companion for the South Rim. Static site, no build step.

- `index.html`: the app. Day schedule, a 2D village map (`village-map.jpg`, Leaflet in `leaflet/`) and a trip overview.
- `map3d.js`: the "3D terrain" tab (MapLibre GL JS in `vendor/maplibre/`, PMTiles reader in `vendor/pmtiles/`). Terrain and imagery come from `data/*.pmtiles`; routes and stops from `data/trip3d.json`.
- `sw.js`: service worker for offline use. The 3D tab's "Save 3D map for offline" button stores the two tile files on the device.

Rebuild the data (Python with `pmtiles pillow numpy tifffile imagecodecs`):

    python3 tools/build_tiles.py imagery     # USGS Imagery
    python3 tools/build_tiles.py terrain     # USGS 3DEP 10 m elevation
    python3 tools/build_trip3d.py            # routes snapped to OpenStreetMap roads and trails

Data: USGS The National Map (public domain); roads, trails and places from OpenStreetMap contributors (ODbL).
