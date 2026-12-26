#!/usr/bin/env python3
"""Build data/light.pmtiles: a light, fast basemap (sandstone relief + roads, trails and streams).

Pre-rendered WebP tiles, z8-z15, a few MB in total. Inputs (all produced by the other tools):
  data/terrain.pmtiles          USGS 3DEP elevation (relief shading and colour)
  <cache>/highways.json         OpenStreetMap highways (tools/build_trip3d.py fetches it)
  <cache>/water.json            OpenStreetMap river and named streams (Overpass: waterway=river|stream)

  python3 tools/build_light.py
"""
import io, json, math, os, sys

import numpy as np
from PIL import Image, ImageDraw
from pmtiles.reader import MmapSource, Reader
from pmtiles.tile import Compression, TileType, zxy_to_tileid
from pmtiles.writer import write

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from build_tiles import BBOX, CENTER, tiles_for  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CACHE = os.environ.get("GC_TILE_CACHE", "/tmp/gc-tile-cache")
ZOOMS = list(range(8, 16))
SS = 2                                   # supersampling for anti-aliased lines
SAND = (246, 234, 216)

# elevation (m) -> colour: canyon floor warm and dark, rim light
RAMP = [(700, (186, 124, 90)), (1300, (214, 168, 126)), (1800, (236, 208, 176)), (2100, (246, 232, 210)), (2400, (250, 242, 230))]


def terrain_mosaic():
    """Decode the z14 terrain tiles into one elevation array. Returns (elev, x0, y0)."""
    r = Reader(MmapSource(open(os.path.join(ROOT, "data", "terrain.pmtiles"), "rb")))
    tiles = tiles_for(14)
    xs, ys = [t[1] for t in tiles], [t[2] for t in tiles]
    x0, y0, x1, y1 = min(xs), min(ys), max(xs), max(ys)
    elev = np.zeros(((y1 - y0 + 1) * 256, (x1 - x0 + 1) * 256))
    for z, x, y in tiles:
        a = np.asarray(Image.open(io.BytesIO(r.get(z, x, y))).convert("RGB"), dtype=np.float64)
        elev[(y - y0) * 256:(y - y0 + 1) * 256, (x - x0) * 256:(x - x0 + 1) * 256] = a[..., 0] * 256 + a[..., 1] + a[..., 2] / 256 - 32768
    return elev, x0, y0


def relief(elev):
    from scipy.ndimage import gaussian_filter
    elev = gaussian_filter(elev, 1.3)            # the 10 m DEM resampled to z14 shows scan-line steps; smooth them
    lat = (BBOX[1] + BBOX[3]) / 2
    dx = 156543.03392804097 / 2 ** 14 * math.cos(math.radians(lat))      # ground metres per pixel
    p = np.gradient(elev, axis=1) / dx
    q = -np.gradient(elev, axis=0) / dx                                  # rows run south
    zf, az, alt = 1.5, math.radians(315), math.radians(38)
    lx, ly, lz = math.sin(az) * math.cos(alt), math.cos(az) * math.cos(alt), math.sin(alt)
    hs = (-p * zf * lx - q * zf * ly + lz) / np.sqrt(1 + (p * zf) ** 2 + (q * zf) ** 2)
    m = np.clip(0.5 + 0.5 * hs / lz, 0.28, 1.22)
    es = [e for e, _ in RAMP]
    tint = np.stack([np.interp(elev, es, [c[i] for _, c in RAMP]) for i in range(3)], axis=-1)
    return np.clip(tint * m[..., None], 0, 255).astype(np.uint8)


# ---------- vectors ----------
ROAD_MAJOR = {"primary", "secondary", "trunk", "primary_link", "secondary_link", "trunk_link", "motorway"}
ROAD_MID = {"tertiary", "unclassified", "tertiary_link"}
ROAD_MINOR = {"residential", "living_street", "service"}
PATHS = {"path", "footway", "cycleway", "pedestrian", "steps", "bridleway"}
HIKE_NAMES = ("kaibab", "bright angel", "hermit", "grandview", "tanner", "rim trail", "greenway")


def ensure_cache():
    """Fetch the OpenStreetMap inputs from Overpass if they are not cached yet."""
    import urllib.parse, urllib.request
    s, w, n, e = BBOX[1] - .01, BBOX[0] - .01, BBOX[3] + .01, BBOX[2] + .01
    jobs = {"highways.json": 'way["highway"](%s,%s,%s,%s);out geom;' % (s, w, n, e),
            "water.json": 'way["waterway"="river"](%s,%s,%s,%s);way["waterway"="stream"]["name"](%s,%s,%s,%s);out geom;' % ((s, w, n, e) * 2)}
    os.makedirs(CACHE, exist_ok=True)
    for name, q in jobs.items():
        path = os.path.join(CACHE, name)
        if not os.path.exists(path):
            req = urllib.request.Request("https://overpass-api.de/api/interpreter",
                                         data=urllib.parse.urlencode({"data": "[out:json][timeout:180];" + q}).encode(),
                                         headers={"User-Agent": "grand-canyon-trip-app/1.0 (personal trip map)"})
            open(path, "wb").write(urllib.request.urlopen(req, timeout=240).read())


def load_lines():
    """[(kind, min_zoom, width_at_z14, [(lng, lat), ...])] drawn in this order."""
    items = []
    for e in json.load(open(os.path.join(CACHE, "highways.json")))["elements"]:
        t, g = e.get("tags", {}), e.get("geometry")
        hw = t.get("highway")
        if not g:
            continue
        pts = [(p["lon"], p["lat"]) for p in g]
        name = (t.get("name") or "").lower()
        if hw in ROAD_MAJOR:
            items.append(("major", 8, 4.0, pts))
        elif hw in ROAD_MID:
            items.append(("mid", 11, 3.0, pts))
        elif hw in ROAD_MINOR and t.get("service") not in ("driveway", "parking_aisle"):
            items.append(("minor", 13, 1.8, pts))
        elif hw in PATHS or hw == "track":
            hike = any(n in name for n in HIKE_NAMES)
            items.append(("trail" if hike else "path", 11 if hike else 14, 2.0 if hike else 1.0, pts))
    water = os.path.join(CACHE, "water.json")
    if os.path.exists(water):
        for e in json.load(open(water))["elements"]:
            g = e.get("geometry")
            if g:
                river = e["tags"].get("waterway") == "river"
                items.append(("water", 8 if river else 12, 3.4 if river else 1.4, [(p["lon"], p["lat"]) for p in g]))
    order = {"water": 0, "path": 1, "trail": 2, "minor": 3, "mid": 4, "major": 5}
    return sorted(items, key=lambda i: order[i[0]])


def merc(z):
    n = 256 * 2 ** z
    def f(pts):
        a = np.array(pts, dtype=np.float64)
        x = (a[:, 0] + 180) / 360 * n
        s = np.sin(np.radians(a[:, 1]))
        y = (0.5 - np.log((1 + s) / (1 - s)) / (4 * math.pi)) * n
        return np.stack([x, y], axis=1)
    return f


def dashed(draw, pts, color, width, on, off):
    """Draw a polyline as dashes (pixel coordinates)."""
    carry, drawing = 0.0, True
    for (ax, ay), (bx, by) in zip(pts, pts[1:]):
        seg = math.hypot(bx - ax, by - ay)
        if seg == 0:
            continue
        pos = 0.0
        while pos < seg:
            span = (on if drawing else off) - carry
            step = min(span, seg - pos)
            if drawing:
                draw.line([(ax + (bx - ax) * pos / seg, ay + (by - ay) * pos / seg),
                           (ax + (bx - ax) * (pos + step) / seg, ay + (by - ay) * (pos + step) / seg)], fill=color, width=width)
            pos += step
            carry += step
            if carry >= (on if drawing else off) - 1e-9:
                carry, drawing = 0.0, not drawing


STYLE = {  # kind -> (casing colour or None, fill colour)
    "major": ((122, 98, 74, 255), (255, 252, 244, 255)),
    "mid": ((136, 112, 88, 255), (255, 250, 240, 255)),
    "minor": ((150, 126, 100, 230), (252, 246, 236, 255)),
    "trail": (None, (132, 70, 44, 255)),
    "path": (None, (150, 104, 80, 190)),
    "water": (None, (98, 150, 190, 255)),
}


def draw_tile(base, z, tx, ty, lines, proj):
    f = 2 ** ((z - 14) * 0.6)
    big = Image.new("RGBA", (256 * SS, 256 * SS), (0, 0, 0, 0))
    d = ImageDraw.Draw(big)
    used = False
    ox, oy = tx * 256, ty * 256
    for kind, minz, w14, ll in lines:
        if z < minz:
            continue
        xy = proj[z](ll) - (ox, oy)
        if xy[:, 0].max() < -8 or xy[:, 0].min() > 264 or xy[:, 1].max() < -8 or xy[:, 1].min() > 264:
            continue
        pts = [(x * SS, y * SS) for x, y in xy]
        w = max(1.0, w14 * f)
        casing, fill = STYLE[kind]
        if kind in ("trail", "path"):
            dashed(d, pts, fill, max(1, int(round(w * SS))), 6 * SS * max(f, .6), 4 * SS * max(f, .6))
        elif kind == "water":
            d.line(pts, fill=fill, width=max(1, int(round(w * SS))), joint="curve")
        else:
            if casing:
                d.line(pts, fill=casing, width=max(1, int(round((w + 1.6) * SS))), joint="curve")
            d.line(pts, fill=fill, width=max(1, int(round(w * SS))), joint="curve")
        used = True
    if not used:
        return base
    # second pass: road fills over every casing so junctions look clean
    d2 = ImageDraw.Draw(big)
    for kind, minz, w14, ll in lines:
        if kind in ("major", "mid", "minor") and z >= minz:
            xy = proj[z](ll) - (ox, oy)
            if xy[:, 0].max() < -8 or xy[:, 0].min() > 264 or xy[:, 1].max() < -8 or xy[:, 1].min() > 264:
                continue
            d2.line([(x * SS, y * SS) for x, y in xy], fill=STYLE[kind][1], width=max(1, int(round(max(1.0, w14 * f) * SS))), joint="curve")
    over = big.resize((256, 256), Image.LANCZOS)
    return Image.alpha_composite(base.convert("RGBA"), over).convert("RGB")


def main():
    ensure_cache()
    print("terrain mosaic...", flush=True)
    elev, x0, y0 = terrain_mosaic()
    rgb = Image.fromarray(relief(elev))
    lines = load_lines()
    print(len(lines), "line features", flush=True)
    proj = {z: merc(z) for z in ZOOMS}
    out = {}
    for z in ZOOMS:
        k = 2 ** (14 - z)
        for _, tx, ty in tiles_for(z):
            if z <= 14:
                # block of the z14 mosaic covered by this tile
                bx0, by0 = tx * k - x0, ty * k - y0
                canvas = Image.new("RGB", (k * 256, k * 256), SAND)
                canvas.paste(rgb.crop((max(0, bx0 * 256), max(0, by0 * 256), min(rgb.width, (bx0 + k) * 256), min(rgb.height, (by0 + k) * 256))),
                             (max(0, -bx0) * 256, max(0, -by0) * 256))
                base = canvas.resize((256, 256), Image.LANCZOS) if k > 1 else canvas
            else:
                # z15: half of a z14 tile, upsampled
                px, py = tx // 2 - x0, ty // 2 - y0
                crop = rgb.crop((px * 256 + (tx % 2) * 128, py * 256 + (ty % 2) * 128, px * 256 + (tx % 2) * 128 + 128, py * 256 + (ty % 2) * 128 + 128))
                base = crop.resize((256, 256), Image.BICUBIC)
            tile = draw_tile(base, z, tx, ty, lines, proj)
            buf = io.BytesIO()
            tile.save(buf, "WEBP", quality=80, method=6)
            out[(z, tx, ty)] = buf.getvalue()
        print("z%d done" % z, flush=True)
    path = os.path.join(ROOT, "data", "light.pmtiles")
    w, s, e, n = BBOX
    with write(path) as writer:
        for t in sorted(out, key=lambda t: zxy_to_tileid(*t)):
            writer.write_tile(zxy_to_tileid(*t), out[t])
        writer.finalize({
            "tile_type": TileType.WEBP, "tile_compression": Compression.NONE,
            "min_lon_e7": int(w * 1e7), "min_lat_e7": int(s * 1e7), "max_lon_e7": int(e * 1e7), "max_lat_e7": int(n * 1e7),
            "center_zoom": CENTER[2], "center_lon_e7": int(CENTER[0] * 1e7), "center_lat_e7": int(CENTER[1] * 1e7),
        }, {"name": "light", "description": "Relief, roads, trails and streams, South Rim",
            "attribution": "USGS 3DEP elevation; roads, trails and streams OpenStreetMap contributors"})
    print("wrote %s: %.1f MB, %d tiles" % (path, os.path.getsize(path) / 1e6, len(out)))


if __name__ == "__main__":
    main()
