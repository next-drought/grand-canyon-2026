#!/usr/bin/env python3
"""Build data/trip3d.json for the 3D view: stops, and routes snapped to real roads and trails.

Source: OpenStreetMap contributors (ODbL), via Overpass. Routing is a plain shortest path
on the OSM road/trail graph, so drive/walk lines follow the real geometry.

  python3 tools/build_trip3d.py            # uses the cache, fetches if missing
"""
import heapq, json, math, os, urllib.parse, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CACHE = os.environ.get("GC_TILE_CACHE", "/tmp/gc-tile-cache")
BBOX = (35.94, -112.21, 36.13, -111.77)  # south, west, north, east
OVERPASS = "https://overpass-api.de/api/interpreter"
UA = "grand-canyon-trip-app/1.0 (personal trip map)"

# Stop coordinates (lng, lat). OSM unless noted.
STOPS = {
    "hotel":   ("Grand Canyon Hotel & Suites", -112.1283223, 35.9713171, 0),   # lodging listing, not in OSM
    "vcp":     ("Visitor Center parking, lot 1", -112.10666, 36.0588, 0),
    "vcbus":   ("Visitor Center shuttle stop", -112.1084, 36.05809, 0),
    "mather":  ("Mather Point", -112.10795, 36.06165, 0),
    "sk":      ("South Kaibab Trailhead", -112.08374, 36.05294, 0),
    "ooh":     ("Ooh Aah Point", -112.08704, 36.06151, 1),
    "cedar":   ("Cedar Ridge", -112.08961, 36.06416, 1),
    "eltovar": ("El Tovar", -112.13762, 36.05746, 0),
    "yav":     ("Yavapai Geology Museum", -112.11762, 36.06609, 0),
    "hopi":    ("Hopi Point", -112.15489, 36.07452, 0),
    "maswik":  ("Maswik Lodge", -112.14435, 36.05346, 0),
    "bat":     ("Bright Angel Trailhead", -112.14363, 36.05728, 0),
    "rest":    ("1.5 Mile Resthouse", -112.13928, 36.06043, 1),
    "balodge": ("Bright Angel Lodge", -112.14091, 36.05701, 0),
    "kolb":    ("Kolb Studio", -112.14259, 36.05799, 0),
    "lookout": ("Lookout Studio", -112.14131, 36.05781, 0),
    "verk":    ("Verkamp's Visitor Center", -112.1357, 36.05763, 0),
    "gv":      ("Grandview Point", -111.98776, 35.99848, 1),
    "mo":      ("Moran Point", -111.92427, 36.00521, 1),
    "dvd":     ("Desert View Watchtower", -111.82621, 36.04401, 0),
    # weather-only locations (x=2): not drawn on the maps; elevation given in metres
    "phx":     ("Phoenix Sky Harbor", -112.0116, 33.4343, 2, 337),
    "flg":     ("Flagstaff", -111.6513, 35.1983, 2, 2106),
}

# (mode, label, [stop ids], optional name filter for trails)
#  d drive, s shuttle, f walk, h hike below the rim
ROUTES = {
    "dec-29": [
        ("d", "Drive in from the hotel", ["hotel", "vcp"], None),
        ("f", "Walk to Mather Point for sunrise", ["vcp", "mather"], None),
        ("s", "Hikers' Express shuttle to the South Kaibab Trailhead, 9:20 AM", ["vcbus", "sk"], None),
        ("h", "South Kaibab Trail to Ooh Aah Point and Cedar Ridge", ["sk", "ooh", "cedar"], "Kaibab"),
        ("d", "Back to the hotel after the hike (stop at the Tusayan General Store)", ["vcp", "hotel"], None),
        ("d", "Drive to Hopi Point for sunset, 5:22 PM", ["hotel", "hopi"], None),
        ("d", "Drive to dinner at Maswik", ["hopi", "maswik"], None),
        ("d", "Back out Hermit Road for the stars", ["maswik", "hopi"], None),
        ("d", "Drive back to the hotel, in the dark", ["hopi", "hotel"], None),
    ],
    "dec-30": [
        ("d", "Drive to Bright Angel Lodge", ["hotel", "balodge"], None),
        ("h", "Bright Angel Trail to the 1.5 Mile Resthouse", ["bat", "rest"], "Bright Angel Trail"),
        ("f", "Rim walk: Kolb Studio, Lookout Studio, El Tovar, Verkamp's", ["kolb", "lookout", "eltovar", "verk"], None),
        ("d", "Drive Desert View Drive: Grandview, Moran, Desert View", ["balodge", "gv", "mo", "dvd"], None),
        ("d", "Drive back to the hotel, in the dark", ["dvd", "hotel"], None),
    ],
}

DRIVE = {"motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential", "service",
         "living_street", "motorway_link", "trunk_link", "primary_link", "secondary_link", "tertiary_link"}
FOOT = {"footway", "path", "pedestrian", "steps", "cycleway", "track", "bridleway", "corridor"}
FOOT_ROAD = {"service", "residential", "living_street", "tertiary", "unclassified"}  # walkable at a cost


def hav(a, b):
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 12742000 * math.asin(math.sqrt(h))


def load_highways():
    path = os.path.join(CACHE, "highways.json")
    if not os.path.exists(path):
        os.makedirs(CACHE, exist_ok=True)
        q = '[out:json][timeout:180];way["highway"](%s,%s,%s,%s);out geom;' % BBOX
        req = urllib.request.Request(OVERPASS, data=urllib.parse.urlencode({"data": q}).encode(), headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=240) as r:
            open(path, "wb").write(r.read())
    return json.load(open(path))["elements"]


class Graph:
    def __init__(self, ways, mode, name_filter=None):
        self.pos, self.adj = {}, {}
        for w in ways:
            t = w.get("tags", {})
            hw = t.get("highway")
            nodes, geom = w.get("nodes"), w.get("geometry")
            if not nodes or not geom:
                continue
            if mode in ("d", "s"):
                if hw not in DRIVE:
                    continue
                restricted = (t.get("access") in ("no", "private") or t.get("motor_vehicle") in ("no", "private")
                              or t.get("vehicle") == "no")
                if t.get("service") in ("driveway", "parking_aisle") and mode == "d":
                    cost = 2.0
                else:
                    cost = 1.0
                if restricted and mode == "d":
                    cost = 40.0
                # winter rental car: stay on paved roads (no forest-road shortcuts)
                surf = t.get("surface")
                if mode == "d":
                    if surf in ("unpaved", "gravel", "dirt", "ground", "compacted", "fine_gravel", "sand", "grass", "earth", "dirt/sand"):
                        cost = max(cost, 40.0)
                    elif surf is None and hw in ("unclassified", "track", "service"):
                        cost = max(cost, 6.0)
                ow = t.get("oneway")
                if t.get("junction") == "roundabout":
                    ow = "yes"
                fwd, bwd = ow not in ("-1", "reverse"), ow not in ("yes", "true", "1")
                if mode == "s":
                    fwd = bwd = True
            else:  # foot
                if name_filter:
                    if name_filter.lower() not in (t.get("name", "") or "").lower() or hw not in FOOT:
                        continue
                    cost = 1.0
                elif hw in FOOT:
                    cost = 1.0
                elif hw in FOOT_ROAD:
                    cost = 4.0
                else:
                    continue
                fwd = bwd = True
            for i in range(len(nodes) - 1):
                a, b = nodes[i], nodes[i + 1]
                pa, pb = (geom[i]["lat"], geom[i]["lon"]), (geom[i + 1]["lat"], geom[i + 1]["lon"])
                self.pos[a], self.pos[b] = pa, pb
                d = hav(pa, pb)
                if fwd:
                    self.adj.setdefault(a, []).append((b, d * cost, d))
                if bwd:
                    self.adj.setdefault(b, []).append((a, d * cost, d))

    def snap(self, lng, lat):
        return min(self.adj, key=lambda n: hav(self.pos[n], (lat, lng)))

    def path(self, src, dst):
        dist, prev, pq = {src: 0.0}, {}, [(0.0, src)]
        while pq:
            d, u = heapq.heappop(pq)
            if u == dst:
                break
            if d > dist.get(u, 1e18):
                continue
            for v, c, _ in self.adj.get(u, ()):
                nd = d + c
                if nd < dist.get(v, 1e18):
                    dist[v], prev[v] = nd, u
                    heapq.heappush(pq, (nd, v))
        if dst not in dist:
            raise RuntimeError("no path")
        out, n = [dst], dst
        while n != src:
            n = prev[n]
            out.append(n)
        return out[::-1]


def simplify(pts, tol=1.5):
    """Douglas-Peucker on (lng, lat); tol in metres."""
    if len(pts) < 3:
        return pts
    k = 111320.0
    cos = math.cos(math.radians(pts[0][1]))
    def xy(p): return (p[0] * k * cos, p[1] * k)
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        i, j = stack.pop()
        ax, ay = xy(pts[i]); bx, by = xy(pts[j])
        dx, dy = bx - ax, by - ay
        L = math.hypot(dx, dy) or 1e-9
        best, bi = 0.0, None
        for m in range(i + 1, j):
            px, py = xy(pts[m])
            d = abs(dy * (px - ax) - dx * (py - ay)) / L
            if d > best:
                best, bi = d, m
        if bi is not None and best > tol:
            keep[bi] = True
            stack += [(i, bi), (bi, j)]
    return [p for p, kp in zip(pts, keep) if kp]


_nws = {}


def nws_grid(lng, lat):
    """National Weather Service forecast gridpoint ("FGZ/61,129") for a location. Static, so cached on disk."""
    key = "%.4f,%.4f" % (lat, lng)
    path = os.path.join(CACHE, "nws_grid.json")
    if not _nws and os.path.exists(path):
        _nws.update(json.load(open(path)))
    if key not in _nws:
        req = urllib.request.Request("https://api.weather.gov/points/" + key, headers={"User-Agent": UA, "Accept": "application/geo+json"})
        with urllib.request.urlopen(req, timeout=30) as r:
            p = json.load(r)["properties"]
        _nws[key] = "%s/%s,%s" % (p["gridId"], p["gridX"], p["gridY"])
        os.makedirs(CACHE, exist_ok=True)
        json.dump(_nws, open(path, "w"))
    return _nws[key]


_dem = {}


def elevation(lng, lat, z=14):
    """Ground elevation in metres from data/terrain.pmtiles (Terrarium PNG), bilinear."""
    import io
    import numpy as np
    from PIL import Image
    from pmtiles.reader import Reader, MmapSource
    if "r" not in _dem:
        _dem["f"] = open(os.path.join(ROOT, "data", "terrain.pmtiles"), "rb")
        _dem["r"] = Reader(MmapSource(_dem["f"]))
    n = 2 ** z
    fx = (lng + 180) / 360 * n
    sn = math.sin(math.radians(lat))
    fy = (0.5 - math.log((1 + sn) / (1 - sn)) / (4 * math.pi)) * n
    x, y = int(fx), int(fy)
    if (x, y) not in _dem:
        _dem[(x, y)] = np.asarray(Image.open(io.BytesIO(_dem["r"].get(z, x, y))).convert("RGB"), dtype=np.float64)
    a = _dem[(x, y)]
    px, py = min(254.999, max(0, (fx - x) * 256 - .5)), min(254.999, max(0, (fy - y) * 256 - .5))
    x0, y0, tx, ty = int(px), int(py), px - int(px), py - int(py)
    v = lambda i, j: a[y0 + j, x0 + i, 0] * 256 + a[y0 + j, x0 + i, 1] + a[y0 + j, x0 + i, 2] / 256 - 32768
    return round((v(0, 0) * (1 - tx) + v(1, 0) * tx) * (1 - ty) + (v(0, 1) * (1 - tx) + v(1, 1) * tx) * ty)


def main():
    ways = load_highways()
    graphs = {}
    def graph(mode, nf):
        key = (mode, nf)
        if key not in graphs:
            graphs[key] = Graph(ways, mode, nf)
        return graphs[key]

    routes, report = {}, []
    for day, specs in ROUTES.items():
        routes[day] = []
        for mode, label, ids, nf in specs:
            gm = "f" if mode in ("f", "h") else mode
            g = graph(gm, nf)
            coords, meters, waypoints = [], 0.0, [[ids[0], 0]]
            for a, b in zip(ids, ids[1:]):
                sa, sb = STOPS[a], STOPS[b]
                na, nb = g.snap(sa[1], sa[2]), g.snap(sb[1], sb[2])
                p = g.path(na, nb)
                seg = [(g.pos[n][1], g.pos[n][0]) for n in p]
                # connect the stop itself to the snapped node so the line meets its pin
                seg = [(sa[1], sa[2])] + seg + [(sb[1], sb[2])]
                meters += sum(hav((q[1], q[0]), (r[1], r[0])) for q, r in zip(seg, seg[1:]))
                coords += seg if not coords else seg[1:]
                waypoints.append([b, round(meters)])
            coords = [[round(x, 5), round(y, 5)] for x, y in simplify(coords)]
            miles = meters / 1609.34
            routes[day].append({"m": mode, "t": label, "mi": round(miles, 1), "w": waypoints, "c": coords})
            report.append((day, mode, label, round(miles, 1), len(coords)))

    out = {
        "attribution": "Roads, trails and places: OpenStreetMap contributors (ODbL). Imagery and elevation: USGS The National Map.",
        "stops": {k: {"n": v[0], "c": [v[1], v[2]], "x": v[3], "z": v[4] if len(v) > 4 else elevation(v[1], v[2]), "g": nws_grid(v[1], v[2])}
                  for k, v in STOPS.items()},
        "routes": routes,
        # minor points shown on the map for a day (not in the schedule)
        "extra": {day: sorted({i for _, _, ids, _ in specs for i in ids if STOPS[i][3] == 1}) for day, specs in ROUTES.items()},
    }
    os.makedirs(os.path.join(ROOT, "data"), exist_ok=True)
    path = os.path.join(ROOT, "data", "trip3d.json")
    json.dump(out, open(path, "w"), separators=(",", ":"))
    for r in report:
        print(r)
    print("wrote", path, os.path.getsize(path), "bytes")


if __name__ == "__main__":
    main()
