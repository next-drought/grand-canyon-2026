#!/usr/bin/env python3
"""Build the offline map tiles for the 3D view as PMTiles.

  python3 tools/build_tiles.py imagery   -> data/imagery.pmtiles  (USGS Imagery, JPEG)
  python3 tools/build_tiles.py terrain   -> data/terrain.pmtiles  (USGS 3DEP, Terrarium PNG)

Needs: pip install pmtiles pillow numpy tifffile imagecodecs
Sources are US Government works (public domain): USGS The National Map (imagery, 3DEP elevation).
"""
import io, math, os, sys, time, urllib.request
from concurrent.futures import ThreadPoolExecutor

from pmtiles.tile import Compression, TileType, zxy_to_tileid
from pmtiles.writer import write

# South Rim: Hermit Road and Tusayan in the west, Desert View in the east, down to the river.
BBOX = (-112.20, 35.95, -111.78, 36.12)  # west, south, east, north
CENTER = (-112.07, 36.04, 11)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "data")
CACHE = os.environ.get("GC_TILE_CACHE", "/tmp/gc-tile-cache")

IMAGERY_URL = "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}"
# USGS 3DEP seamless 10 m DEM, served as 256 px GeoTIFF tiles by the Microsoft Planetary Computer data API.
# Each tile has two bands: elevation (m) and a validity mask (255 = valid).
DEM_URL = ("https://planetarycomputer.microsoft.com/api/data/v1/item/tiles/WebMercatorQuad/{z}/{x}/{y}.tif"
           "?collection=3dep-seamless&item={item}&assets=data")
# 1-degree items (10 m) that cover BBOX: (id, west, south, east, north)
DEM_ITEMS = [("n37w113-13", -113, 36, -112, 37), ("n37w112-13", -112, 36, -111, 37),
             ("n36w113-13", -113, 35, -112, 36), ("n36w112-13", -112, 35, -111, 36)]

ORIGIN = 20037508.342789244


def tiles_for(z):
    n = 2 ** z
    def tx(lon): return int((lon + 180) / 360 * n)
    def ty(lat):
        r = math.radians(lat)
        return int((1 - math.asinh(math.tan(r)) / math.pi) / 2 * n)
    w, s, e, nn = BBOX
    return [(z, x, y) for x in range(tx(w), tx(e) + 1) for y in range(ty(nn), ty(s) + 1)]


def tile_extent(z, x, y):
    size = 2 * ORIGIN / 2 ** z
    return (-ORIGIN + x * size, ORIGIN - (y + 1) * size, -ORIGIN + (x + 1) * size, ORIGIN - y * size)


def fetch(url, cache_name, tries=4):
    path = os.path.join(CACHE, cache_name)
    if os.path.exists(path):
        return open(path, "rb").read()
    for i in range(tries):
        try:
            with urllib.request.urlopen(url, timeout=60) as r:
                data = r.read()
            os.makedirs(os.path.dirname(path), exist_ok=True)
            open(path, "wb").write(data)
            return data
        except Exception as e:
            if i == tries - 1:
                raise RuntimeError(f"{url}: {e}")
            time.sleep(1.5 * (i + 1))


def imagery_tile(t):
    z, x, y = t
    return t, fetch(IMAGERY_URL.format(z=z, x=x, y=y), f"img/{z}/{x}/{y}.jpg")


def tile_lonlat(z, x, y):
    n = 2 ** z
    lon0, lon1 = x / n * 360 - 180, (x + 1) / n * 360 - 180
    lat = lambda yy: math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * yy / n))))
    return lon0, lat(y + 1), lon1, lat(y)


def terrarium(t):
    """Fetch 3DEP elevation for the tile and encode it as a Terrarium PNG."""
    import numpy as np
    import tifffile
    from PIL import Image
    z, x, y = t
    w, s, e, n = tile_lonlat(z, x, y)
    elev = np.zeros((256, 256))
    have = np.zeros((256, 256), bool)
    for item, iw, is_, ie, in_ in DEM_ITEMS:
        if e <= iw or w >= ie or n <= is_ or s >= in_:
            continue
        raw = fetch(DEM_URL.format(z=z, x=x, y=y, item=item), f"dem/{item}/{z}/{x}/{y}.tif")
        a = tifffile.imread(io.BytesIO(raw)).astype(np.float64)
        ok = (a[..., 1] > 0) & (a[..., 0] > -1000)
        take = ok & ~have
        elev[take] = a[..., 0][take]
        have |= ok
    if not have.any():
        raise RuntimeError(f"no elevation for tile {t}")
    v = np.clip(elev + 32768.0, 0, 65535.99)
    r = np.floor(v / 256.0)
    g = np.floor(v % 256.0)
    b = np.floor((v - np.floor(v)) * 256.0)
    rgb = np.stack([r, g, b], axis=-1).astype(np.uint8)
    buf = io.BytesIO()
    Image.fromarray(rgb, "RGB").save(buf, "PNG", optimize=True)
    return t, buf.getvalue()


def build(name, zooms, worker, tile_type, desc):
    todo = [t for z in zooms for t in tiles_for(z)]
    print(f"{name}: {len(todo)} tiles, z{zooms[0]}-{zooms[-1]}", flush=True)
    results = {}
    with ThreadPoolExecutor(6) as ex:
        for i, (t, data) in enumerate(ex.map(worker, todo), 1):
            results[t] = data
            if i % 200 == 0:
                print(f"  {i}/{len(todo)}", flush=True)
    os.makedirs(OUT, exist_ok=True)
    path = os.path.join(OUT, f"{name}.pmtiles")
    w, s, e, n = BBOX
    with write(path) as writer:
        for t in sorted(results, key=lambda t: zxy_to_tileid(*t)):
            writer.write_tile(zxy_to_tileid(*t), results[t])
        writer.finalize({
            "tile_type": tile_type, "tile_compression": Compression.NONE,
            "min_lon_e7": int(w * 1e7), "min_lat_e7": int(s * 1e7),
            "max_lon_e7": int(e * 1e7), "max_lat_e7": int(n * 1e7),
            "center_zoom": CENTER[2], "center_lon_e7": int(CENTER[0] * 1e7), "center_lat_e7": int(CENTER[1] * 1e7),
        }, {"name": name, "description": desc, "attribution": "USGS The National Map"})
    print(f"wrote {path}: {os.path.getsize(path) / 1e6:.1f} MB")


if __name__ == "__main__":
    what = sys.argv[1] if len(sys.argv) > 1 else ""
    if what == "imagery":
        build("imagery", list(range(8, 16)), imagery_tile, TileType.JPEG, "USGS Imagery, South Rim")
    elif what == "terrain":
        build("terrain", list(range(8, 15)), terrarium, TileType.PNG, "USGS 3DEP elevation, Terrarium encoding")
    else:
        sys.exit(__doc__)
