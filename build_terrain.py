#!/usr/bin/env python3
"""
Build terrain.js for the Streaked Mountain forecast page from the USGS LIDAR
LAZ tiles listed in Streaked_LIDAR_data.csv (ME_WesternMtns_B24 project).

One-time build step: the browser cannot decompress LAZ point clouds, so this
script downloads the tiles, keeps ground-classified returns, and rasterises
them into a compact heightfield grid that the page loads locally. The output
is a <script> file (window.TERRAIN_JSON = {...}) rather than a JSON file so
the page works even when opened directly from disk, where fetch() of local
files is blocked by CORS. Run:  python build_terrain.py [--only <tileId> ...]

Output heightfield fields:
  n      grid size (n x n cells), row-major south->north, west->east
  cellM  cell size in metres
  x0/y0  UTM 19N easting/northing of the grid's south-west corner
  siteE/siteN  UTM position of the launch site (44.245, -70.417)
  zMin/zMax    elevation range in metres (NAVD88)
  z      flattened elevation grid, metres rounded to 0.1
"""
import argparse
import json
import math
import os
import re
import sys

import numpy as np
import requests

HERE = os.path.dirname(os.path.abspath(__file__))
CSV_PATH = os.path.join(HERE, 'Streaked_LIDAR_data.csv')
CACHE_DIR = os.path.join(HERE, 'lidar_cache')
OUT_PATH = os.path.join(HERE, 'terrain.js')

SITE_LAT, SITE_LON = 44.245, -70.417
GRID_N = 288          # 288 x 288 cells over ~4.6 km => ~16 m per cell
PAD_M = 40.0          # padding beyond the tile union so edges are fillable
CHUNK = 2_000_000     # points read per iteration (keeps memory bounded)


def get_tile_urls():
    """Extract the LAZ download URLs listed in the ScienceBase CSV export."""
    with open(CSV_PATH, encoding='utf-8', errors='replace') as f:
        raw = f.read()
    urls = sorted(set(re.findall(r'https://rockyweb\S+?\.laz', raw)))
    if not urls:
        raise SystemExit('no LAZ URLs found in ' + CSV_PATH)
    return urls


def download(url, dest):
    """Download a LAZ tile into the cache dir; skip if already present.

    rockyweb.usgs.gov rate-limits bursty traffic (HTTP 429), so failures are
    retried with exponential backoff and completed tiles are cached.
    """
    import time
    os.makedirs(CACHE_DIR, exist_ok=True)
    if os.path.exists(dest) and os.path.getsize(dest) > 1_000_000:
        print('  cached: ' + os.path.basename(dest), flush=True)
        return dest
    tmp = dest + '.part'
    for attempt in range(8):
        try:
            print('  downloading ' + os.path.basename(dest), flush=True)
            with requests.get(url, stream=True, timeout=120) as r:
                r.raise_for_status()
                total = int(r.headers.get('content-length') or 0)
                done = 0
                with open(tmp, 'wb') as f:
                    for block in r.iter_content(1 << 20):
                        f.write(block)
                        done += len(block)
                        if total:
                            print('\r    %6.1f / %6.1f MB' % (done / 1e6, total / 1e6),
                                  end='', flush=True)
            print('', flush=True)
            os.replace(tmp, dest)
            return dest
        except requests.exceptions.HTTPError as e:
            if e.response is not None and e.response.status_code == 429:
                wait = min(300, 30 * (2 ** attempt))
                print('\r    429 rate-limited; retrying in %ds...' % wait, flush=True)
                time.sleep(wait)
            else:
                raise
    raise SystemExit('gave up downloading ' + url + ' after 8 attempts')


def latlon_to_utm(lat, lon):
    """Lat/lon (WGS84/NAD83) to UTM zone 19N easting/northing, metres.

    Standard transverse-Mercator series (Snyder); sub-metre accurate at this
    scale, which is all the visualisation needs (pyproj is not installed).
    """
    a = 6378137.0
    f = 1.0 / 298.257222101
    e2 = f * (2 - f)
    ep2 = e2 / (1 - e2)
    k0 = 0.9996
    lon0 = math.radians(-69.0)
    latr = math.radians(lat)
    A = (math.radians(lon) - lon0) * math.cos(latr)
    T = math.tan(latr) ** 2
    C = ep2 * math.cos(latr) ** 2
    N = a / math.sqrt(1 - e2 * math.sin(latr) ** 2)
    M = a * ((1 - e2 / 4 - 3 * e2 ** 2 / 64 - 5 * e2 ** 3 / 256) * latr
             - (3 * e2 / 8 + 3 * e2 ** 2 / 32 + 45 * e2 ** 3 / 1024) * math.sin(2 * latr)
             + (15 * e2 ** 2 / 256 + 45 * e2 ** 3 / 1024) * math.sin(4 * latr)
             - (35 * e2 ** 3 / 3072) * math.sin(6 * latr))
    easting = k0 * N * (A + (1 - T + C) * A ** 3 / 6
                        + (5 - 18 * T + T ** 2 + 72 * C - 58 * ep2) * A ** 5 / 120) + 500000.0
    northing = k0 * (M + N * math.tan(latr) * (A ** 2 / 2
                 + (5 - T + 9 * C + 4 * C ** 2) * A ** 4 / 24
                 + (61 - 58 * T + T ** 2 + 600 * C - 330 * ep2) * A ** 6 / 720))
    return easting, northing


def tile_header_extent(path):
    """Return (minE, maxE, minN, maxN) for a LAZ file.

    These USGS tiles are LAS 1.4 with no header extent fields that laspy 2.7
    exposes, so the extent is computed once and cached in a sidecar JSON file.
    """
    cache = path + '.extent.json'
    if os.path.exists(cache):
        with open(cache) as f:
            e = json.load(f)
        return (e['minE'], e['maxE'], e['minN'], e['maxN'])
    import laspy
    with laspy.open(path) as f:
        d = f.read()
        ext = (float(d.x.min()), float(d.x.max()),
               float(d.y.min()), float(d.y.max()))
    with open(cache, 'w') as f:
        json.dump({'minE': ext[0], 'maxE': ext[1], 'minN': ext[2], 'maxN': ext[3]}, f)
    return ext


def rasterise_tile(path, x0, y0, cell, n, grid_flat, count_flat):
    """Bin ground returns from one tile into the shared heightfield (in place)."""
    import laspy
    with laspy.open(path) as f:
        d = f.read()  # laspy 2.7 LasReader has no slicing; read the whole tile
        total = len(d)
        try:
            cls = np.asarray(d['classification'])
        except KeyError:
            cls = None
        if cls is not None:
            m = cls == 2  # ground
            if m.sum() < 0.02 * len(d):
                m = np.ones(len(d), dtype=bool)  # tile without ground class
        else:
            m = np.ones(len(d), dtype=bool)
        ground = int(m.sum())
        x = np.asarray(d.x, dtype=np.float64)[m]
        y = np.asarray(d.y, dtype=np.float64)[m]
        z = np.asarray(d.z, dtype=np.float64)[m]
        i = ((x - x0) / cell).astype(np.int64)
        j = ((y - y0) / cell).astype(np.int64)
        ok = (i >= 0) & (i < n) & (j >= 0) & (j < n)
        i, j, z = i[ok], j[ok], z[ok]
        if len(z) > 0:
            flat = j * n + i
            # Fast per-cell max: sort by cell, reduceat per group.
            order = np.argsort(flat, kind='stable')
            fs, zs = flat[order], z[order]
            uniq, starts = np.unique(fs, return_index=True)
            cmax = np.full(n * n, -np.inf, dtype=np.float64)
            cmax[uniq] = np.maximum.reduceat(zs, starts)
            np.maximum(grid_flat, cmax, out=grid_flat)
            count_flat += np.bincount(flat, minlength=n * n)
    return total, ground


def fill_gaps(grid, filled):
    """Iteratively fill uncovered cells from 4-neighbour averages."""
    g = np.nan_to_num(grid, nan=0.0, posinf=0.0, neginf=0.0).copy()
    f = filled.copy()
    for _ in range(80):
        if f.all():
            break
        up = np.roll(f, 1, 0); down = np.roll(f, -1, 0)
        left = np.roll(f, 1, 1); right = np.roll(f, -1, 1)
        gu = np.roll(g, 1, 0); gd = np.roll(g, -1, 0)
        gl = np.roll(g, 1, 1); gr = np.roll(g, -1, 1)
        cnt = up.astype(np.int32) + down + left + right
        sm = gu.astype(np.float64) * up + gd * down + gl * left + gr * right
        empty = ~f
        g[empty] = sm[empty] / np.maximum(cnt[empty], 1)
        f = f | (cnt > 0)
    return g, f


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--only', nargs='*', default=None,
                    help='process only these tile ids (for testing)')
    args = ap.parse_args()

    urls = get_tile_urls()
    if args.only:
        urls = [u for u in urls if any(t in u for t in args.only)]
        if not urls:
            raise SystemExit('no tiles matched --only ' + str(args.only))
    print('%d tile(s) to process' % len(urls), flush=True)

    paths = []
    for u in urls:
        name = u.rsplit('/', 1)[-1]
        paths.append(download(u, os.path.join(CACHE_DIR, name)))

    # Pass 1: union extent from headers (cheap, no point data read).
    minE = minN = float('inf')
    maxE = maxN = float('-inf')
    for p in paths:
        e0, e1, n0, n1 = tile_header_extent(p)
        minE, maxE = min(minE, e0), max(maxE, e1)
        minN, maxN = min(minN, n0), max(maxN, n1)
    print('union extent: E %.0f..%.0f  N %.0f..%.0f' % (minE, maxE, minN, maxN), flush=True)

    # Fixed ~16 m cells sized for the full 9-tile area (~4.6 km). When testing a
    # single tile the grid is clamped to that tile's extent so it stays dense
    # instead of covering mostly-empty area.
    full_cell = 4600.0 / GRID_N
    if args.only:
        cell = max(maxE - minE, maxN - minN) / GRID_N
    else:
        cell = full_cell
    x0 = minE - PAD_M
    y0 = minN - PAD_M
    if args.only:
        # Keep the launch site inside the grid for single-tile tests.
        x0 = min(x0, latlon_to_utm(SITE_LAT, SITE_LON)[0] - cell * 4)
        y0 = min(y0, latlon_to_utm(SITE_LAT, SITE_LON)[1] - cell * 4)
    siteE, siteN = latlon_to_utm(SITE_LAT, SITE_LON)
    print('cell %.2f m, grid origin E %.0f N %.0f, site E %.0f N %.0f'
          % (cell, x0, y0, siteE, siteN), flush=True)

    # Pass 2: rasterise ground returns.
    grid_flat = np.full(GRID_N * GRID_N, -np.inf, dtype=np.float64)
    count_flat = np.zeros(GRID_N * GRID_N, dtype=np.int64)
    grand_total = grand_ground = 0
    for p in paths:
        print('rasterising ' + os.path.basename(p), flush=True)
        t, g = rasterise_tile(p, x0, y0, cell, GRID_N, grid_flat, count_flat)
        grand_total += t
        grand_ground += g
        print('  %d points (%d ground, %.1f%%)' % (t, g, 100.0 * g / max(t, 1)), flush=True)

    grid = grid_flat.reshape(GRID_N, GRID_N)
    filled = count_flat.reshape(GRID_N, GRID_N) > 0
    print('coverage: %d / %d cells (%.2f%%)'
          % (filled.sum(), GRID_N * GRID_N, 100.0 * filled.sum() / (GRID_N * GRID_N)), flush=True)
    grid, filled = fill_gaps(grid, filled)

    zmin = float(grid[filled].min())
    zmax = float(grid.max())
    si = int(round((siteE - x0) / cell))
    sj = int(round((siteN - y0) / cell))
    site_z = float(grid[sj, si])
    print('elevation range %.1f .. %.1f m; site cell z=%.1f m (%.0f ft)'
          % (zmin, zmax, site_z, site_z / 0.3048), flush=True)

    out = {
        'n': GRID_N,
        'cellM': round(float(cell), 3),
        'x0': round(float(x0), 1),
        'y0': round(float(y0), 1),
        'siteE': round(siteE, 1),
        'siteN': round(siteN, 1),
        'zMin': round(zmin, 1),
        'zMax': round(zmax, 1),
        'z': [round(float(v), 1) for v in grid.ravel()],
    }
    # terrain.js is a <script> file, so it loads even from file:// URLs where
    # fetch() of local JSON fails under CORS; app.js reads window.TERRAIN_JSON.
    with open(OUT_PATH, 'w', encoding='utf-8') as f:
        f.write('// Generated by build_terrain.py - do not edit.\n')
        f.write('window.TERRAIN_JSON = ')
        json.dump(out, f, separators=(',', ':'))
        f.write(';\n')
    print('wrote %s (%.1f KB)' % (OUT_PATH, os.path.getsize(OUT_PATH) / 1024), flush=True)


if __name__ == '__main__':
    main()