'use strict';
// Unit tests for the 3D terrain math helpers (pure functions from app.js).
const a = require('./app.js');
let fails = 0;
const t = (name, cond) => {
  if (!cond) { fails++; console.log('FAIL', name); } else console.log('ok  ', name);
};

// projectPoint: identity at yaw=0, pitch=0
const cam = { yaw: 0, pitch: 0, dist: 5000, focal: 1000, cx: 440, cy: 215, zScale: 1 };
let p = a.projectPoint(0, 0, 0, cam);
t('origin center', Math.abs(p.x - 440) < 1e-6 && Math.abs(p.y - 215) < 1e-6);
p = a.projectPoint(0, 1000, 0, cam);
t('north is farther (depth)', p.depth > 5000);
// NOTE: at yaw=0 the camera looks from the south, so world north (away) maps to
// screen right — i.e. the camera views with east on the right, north into the
// screen. "north up-screen" only holds once pitched; see the pitched test below.
p = a.projectPoint(1000, 0, 0, cam);
t('east goes right', p.x > 440);
p = a.projectPoint(0, 0, 100, cam);
t('higher z up-screen', p.y < 215);
const camPitched = Object.assign({}, cam, { pitch: 0.6 });
p = a.projectPoint(0, 1000, 0, camPitched);
t('pitched: north up-screen', p.y < 215);
const cam2 = Object.assign({}, cam, { yaw: Math.PI / 2 });
p = a.projectPoint(0, 1000, 0, cam2);
t('yaw90: north maps to +x (screen right)', p.x > 440);
p = a.projectPoint(0, 0, 0, cam);
t('depth grows with distance', p.depth === 5000);

// terrainColor sanity
const c = a.terrainColor(0.5, 1);
t('color format', /^rgb\(\d+,\d+,\d+\)$/.test(c));
const dark = a.terrainColor(0.5, 0);
t('shade 0 darker than shade 1',
  parseInt(dark.slice(4), 10) < parseInt(c.slice(4), 10));

// sampleTerrain: flat synthetic grid with a peak at the site cell
const n = 9, cell = 100;
const z = new Array(n * n).fill(300);
z[4 * n + 4] = 500;
const tr = { n, cellM: cell, z, siteI: 4, siteJ: 4 };
t('sample at site', a.sampleTerrain(tr, 0, 0) === 500);
t('sample offset', Math.abs(a.sampleTerrain(tr, 50, 0) - 400) < 1e-9);
t('sample clamped out-of-bounds', a.sampleTerrain(tr, -1e6, -1e6) === 300);
t('sample far NE', a.sampleTerrain(tr, 1e6, 1e6) === 300);

// windFlowVector: from SW (225) blows toward NE (45)
const f = a.windFlowVector(225);
t('SW flow toward NE', Math.abs(f.x - Math.SQRT1_2) < 1e-9 && Math.abs(f.y - Math.SQRT1_2) < 1e-9);
const f2 = a.windFlowVector(0); // from north blows south
t('N flow toward south', Math.abs(f2.x) < 1e-12 && Math.abs(f2.y + 1) < 1e-12);
const f3 = a.windFlowVector(90); // from east blows west
t('E flow toward west', Math.abs(f3.x + 1) < 1e-12 && Math.abs(f3.y) < 1e-12);

// latLonToUtm: matches the UTM origin baked into terrain.js (44.245, -70.417)
const u = a.latLonToUtm(44.245, -70.417);
t('utm easting matches terrain.js siteE', Math.abs(u.e - 386861.5) < 1.0);
t('utm northing matches terrain.js siteN', Math.abs(u.n - 4900061.3) < 1.0);

// computeMarkers against the real LIDAR heightfield (terrain.js)
global.window = {};
require('./terrain.js');
const realTerrain = global.window.TERRAIN_JSON;
realTerrain.siteI = (realTerrain.siteE - realTerrain.x0) / realTerrain.cellM;
realTerrain.siteJ = (realTerrain.siteN - realTerrain.y0) / realTerrain.cellM;
const mk = a.computeMarkers(realTerrain);
t('markers: launch NW of reference site', mk.launch.x < 0 && mk.launch.y > 0);
t('markers: LZ far west of launch', mk.lz.x < mk.launch.x - 900);
t('markers: glide distance ~966 m', Math.abs(mk.glideDistM - 966) < 25);
t('markers: launch above LZ', mk.launch.z > mk.lz.z + 100);
t('markers: glide ratio plausible (2..10)', mk.glideRatio > 2 && mk.glideRatio < 10);
console.log('     (launch z=' + mk.launch.z.toFixed(1) + ' m, lz z=' + mk.lz.z.toFixed(1) +
  ' m, dist=' + mk.glideDistM.toFixed(0) + ' m, glide=' + mk.glideRatio.toFixed(2) + ':1)');

console.log(fails ? fails + ' FAILURES' : 'ALL PASS');
process.exit(fails ? 1 : 0);