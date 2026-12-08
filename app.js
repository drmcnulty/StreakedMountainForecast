'use strict';
/*
 * Streaked Mountain Paragliding Forecast
 * Static, no-backend app. Data sources:
 *   - National Weather Service API (api.weather.gov): surface wind, cloud base,
 *     precip/thunder probabilities, curated gust text.
 *   - Open-Meteo (api.open-meteo.com, CORS-enabled, no API key): winds aloft from
 *     hourly pressure-level forecasts (925 hPa and 850 hPa), interpolated to the
 *     target altitudes above the launch site.
 *
 * IMPORTANT MODELING NOTE
 * aviationweather.gov winds-aloft products do not allow cross-origin requests, so a
 * static site cannot call them. Instead, winds at 1000/2000/3000 ft AGL come from
 * Open-Meteo: wind speed is interpolated linearly between the 925 hPa and 850 hPa
 * surfaces (whose actual heights are provided hourly by the API), and direction is
 * vector-averaged so wrap-around at 0°/360° is handled. If the Open-Meteo fetch
 * fails, the app falls back to a boundary-layer power-law profile estimated from the
 * NWS surface wind (direction held constant with height). All thresholds, altitudes,
 * the launch elevation and the power-law exponent are tunable below.
 */

// ---------------------------------------------------------------------------
// CONFIGURATION (all tunable)
// ---------------------------------------------------------------------------
const CONFIG = {
  lat: 44.245,
  lon: -70.417,
  pointUrl: 'https://api.weather.gov/points/44.245,-70.417',
  forecastHours: 72,           // horizon to evaluate (3 days)

  // Launch site elevation MSL (feet). AGL targets are converted to MSL for the
  // Open-Meteo pressure-level interpolation.
  launchElevFt: 1800,

  // Open-Meteo winds aloft: hourly winds at 925/850 hPa plus the geopotential height
  // of each surface, interpolated to CONFIG.altitudesFt above launchElevFt, plus 10 m
  // gusts for the additional gust check (condition 8).
  // CORS-enabled, no API key; speeds requested directly in knots; times in UTC.
  openMeteoUrl: 'https://api.open-meteo.com/v1/forecast' +
    '?latitude=44.245&longitude=-70.417' +
    '&hourly=wind_speed_925hPa,wind_direction_925hPa,wind_speed_850hPa,wind_direction_850hPa,' +
    'geopotential_height_925hPa,geopotential_height_850hPa,wind_gusts_10m' +
    '&wind_speed_unit=kn&forecast_days=4&timezone=UTC',

  // Wind altitudes, in feet ABOVE GROUND LEVEL (AGL).
  altitudesFt: { low: 1000, target: 2000, high: 3000 },

  // The 3D view compresses how high the wind layers are drawn above the ground:
  // the true AGL offsets (305/610/914 m) dwarf the ~315 m of local relief, so
  // the arrows would float far above the mountain. Each layer is drawn at
  // (layerFt / altitudesFt.high) * windLayerVisualFrac * (terrain elevation
  // span) metres AGL, preserving the 1:2:3 ordering. Raise toward 1 for more
  // physically-accurate spacing.
  windLayerVisualFrac: 0.55,

  // Wind thresholds (knots).
  windTargetMinKt: 9,          // condition 1: wind at 2000 ft >= this
  windTargetMaxKt: 13,         // condition 1: wind at 2000 ft <= this
  windSurfaceMaxKt: 8,         // condition 2: ground-level wind < this

  // Direction (meteorological "from" direction, degrees).
  swCenterDeg: 225,            // Southwest
  swToleranceDeg: 30,          // condition 1: wind at the TARGET altitude (2000 ft)
  swToleranceOuterDeg: 45,     // condition 3: wind at the levels below/above (1000/3000 ft)

  // Cloud base (condition 7), feet AGL.
  minCloudBaseFt: 2500,

  // Precipitation (condition 5): fail if PoP >= this percent OR precip in weather.
  maxPrecipProbPct: 20,
  // Thunder (condition 6): fail if thunder probability > this OR thunder in weather.
  maxThunderProbPct: 0,

  // Boundary-layer power-law wind profile: V(z) = V_ref * (z/z_ref)^alpha
  powerLawAlpha: 0.14,         // open/rural terrain; raise (~0.3) for sheltered/forested
  powerLawZ0Meters: 10,        // reference height of the NWS surface wind (10 m)

  // Daylight (condition 4): allow up to this many minutes after sunset.
  daylightExtensionMin: 30,

  // Gusts (condition 8): if the forecast reports any wind gusts, that hour is not flyable.
  // Two signals are combined:
  //   1. The curated NWS forecast product (windGust field / "gusts" text), which is only
  //      present when gusts are actually forecast. The raw NWS gridpoint windGust field
  //      is a model artifact (always high) and is intentionally NOT used.
  //   2. Open-Meteo's model gusts (wind_gusts_10m), which are also a raw model field and
  //      therefore only block when they reach CONFIG.omGustBlockKt.
  gustBlocksFlight: true,

  // Open-Meteo model gust threshold (knots): gusts at or above this block a flight.
  // Raise it if model gusts prove too trigger-happy; set to Infinity to disable.
  omGustBlockKt: 15,

  // The LIDAR heightfield for the 3D terrain view is generated once from the
  // USGS LAZ tiles listed in Streaked_LIDAR_data.csv by build_terrain.py, which
  // writes it into terrain.js (a <script> tag loads it even from file:// URLs,
  // where fetch() of local files is blocked by CORS).

  // Placeholder for the 3D terrain view if terrain.js is missing or fails to
  // load. Shows a public-domain photo of windswept mountain peaks with the
  // forecast wind streaking across it, so the wind-layer buttons and hourly
  // rows keep working.
  // 2026-12-06: all 9 LIDAR tiles downloaded manually; terrain.js rebuilt at
  // 96.5% coverage (zMax 535.1 m ≈ the summit), so the real 3D view is back on.
  usePlaceholderPhoto: false,
  placeholderPhoto: 'assets/windy-mountain.jpg',

  // Precise launch and landing points for the 3D view flags (lat/lon, WGS84).
  launchPoint: { lat: 44.247046, lon: -70.420933 },  // LAUNCH, near the summit
  lzPoint: { lat: 44.246848, lon: -70.433047 },      // LZ, at the bottom
};

// ---------------------------------------------------------------------------
// Unit & geometry helpers
// ---------------------------------------------------------------------------
const FT_TO_M = 0.3048;
const ftToM = (ft) => ft * FT_TO_M;
const mToFt = (m) => m / FT_TO_M;
const kmhToKt = (kmh) => kmh / 1.852;

function normalizeDeg(d) { return ((d % 360) + 360) % 360; }
function angleDiff(a, b) {
  let d = Math.abs(normalizeDeg(a) - normalizeDeg(b)) % 360;
  return d > 180 ? 360 - d : d;
}
function withinTolerance(dir, center, tol) {
  if (dir == null || isNaN(dir)) return false;
  return angleDiff(dir, center) <= tol;
}

// 16-point compass rose, starting at N and going clockwise in 22.5° steps.
const COMPASS_16 = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
                    'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];

// Convert a degrees bearing to a cardinal/intercardinal/secondary-intercardinal string.
function degToCompass(deg) {
  if (deg == null || isNaN(deg)) return null;
  return COMPASS_16[Math.round(normalizeDeg(deg) / 22.5) % 16];
}

// Power-law extrapolation of wind speed to a height (meters AGL).
function powerLawWind(surfaceKt, heightM) {
  if (surfaceKt == null || isNaN(surfaceKt)) return null;
  if (heightM <= CONFIG.powerLawZ0Meters) return surfaceKt;
  return surfaceKt * Math.pow(heightM / CONFIG.powerLawZ0Meters, CONFIG.powerLawAlpha);
}

// ---------------------------------------------------------------------------
// Open-Meteo winds aloft (pressure-level interpolation)
// ---------------------------------------------------------------------------
// Interpolate wind between two pressure levels to a target MSL altitude (meters).
// Speed is linear in height; direction is vector-averaged so the 0°/360° wrap-around
// is handled. z1/z2 are the geopotential heights of the two surfaces (z1 lower).
function interpLevelWind(z1, v1, d1, z2, v2, d2, zTargetM) {
  if (v1 == null || isNaN(v1) || v2 == null || isNaN(v2)) return null;
  let f = 0.5;
  if (z1 != null && !isNaN(z1) && z2 != null && !isNaN(z2) && z2 !== z1) {
    f = (zTargetM - z1) / (z2 - z1);
    f = Math.max(0, Math.min(1, f)); // clamp: target outside the layer uses nearest surface
  }
  const speed = v1 + f * (v2 - v1);
  let dir;
  if (d1 == null || isNaN(d1)) dir = d2;
  else if (d2 == null || isNaN(d2)) dir = d1;
  else if (f === 0) dir = d1;       // exact endpoints: avoid float noise in vector average
  else if (f === 1) dir = d2;
  else {
    const r1 = d1 * Math.PI / 180, r2 = d2 * Math.PI / 180;
    const u = (1 - f) * Math.sin(r1) + f * Math.sin(r2);
    const w = (1 - f) * Math.cos(r1) + f * Math.cos(r2);
    dir = normalizeDeg(Math.atan2(u, w) * 180 / Math.PI);
  }
  return { speed, dir };
}

// Hourly sampler over Open-Meteo UTC time strings ("2026-12-06T00:00").
function makeOmSampler(times, values) {
  const iv = [];
  for (let i = 0; i < times.length; i++) {
    const start = Date.parse(times[i] + ':00Z');
    if (!isNaN(start)) iv.push({ start, end: start + 3600000, value: values ? values[i] : null });
  }
  iv.sort((a, b) => a.start - b.start);
  return function (ts) {
    for (const it of iv) {
      if (ts >= it.start && ts < it.end) return it.value;
    }
    // Fallback: most recent value at or before ts (handles gaps at the start).
    let last = null;
    for (const it of iv) {
      if (it.start <= ts) last = it.value; else break;
    }
    return last;
  };
}

// Wire the Open-Meteo JSON into a function returning { speed (kt), dir (deg) }
// at a given AGL altitude for a timestamp, or null when data is unavailable.
function buildAloft(om) {
  if (!om || !om.hourly || !Array.isArray(om.hourly.time)) return null;
  const h = om.hourly;
  const s = {
    z925: makeOmSampler(h.time, h.geopotential_height_925hPa),
    v925: makeOmSampler(h.time, h.wind_speed_925hPa),
    d925: makeOmSampler(h.time, h.wind_direction_925hPa),
    z850: makeOmSampler(h.time, h.geopotential_height_850hPa),
    v850: makeOmSampler(h.time, h.wind_speed_850hPa),
    d850: makeOmSampler(h.time, h.wind_direction_850hPa),
  };
  if (!s.v925 || !s.v850) return null;
  const launchM = ftToM(CONFIG.launchElevFt);
  return function (ts, ftAgl) {
    const zTargetM = launchM + ftToM(ftAgl);
    return interpLevelWind(s.z925(ts), s.v925(ts), s.d925(ts),
                           s.z850(ts), s.v850(ts), s.d850(ts), zTargetM);
  };
}

// Sampler for Open-Meteo 10 m wind gusts (knots — wind_speed_unit=kn applies to gusts too).
function buildOmGustSampler(om) {
  if (!om || !om.hourly || !Array.isArray(om.hourly.time) || !om.hourly.wind_gusts_10m) return null;
  return makeOmSampler(om.hourly.time, om.hourly.wind_gusts_10m);
}

// ---------------------------------------------------------------------------
// NWS time-series parsing (validTime = "ISOstart/ISO-duration")
// ---------------------------------------------------------------------------
function parseISODurationMs(dur) {
  const m = dur.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/);
  if (!m) return 0;
  const days = +m[1] || 0, hours = +m[2] || 0, minutes = +m[3] || 0, seconds = parseFloat(m[4]) || 0;
  return ((days * 24 + hours) * 3600 + minutes * 60 + seconds) * 1000;
}

// Build a function that returns the value valid at a given epoch-ms timestamp.
function makeSampler(values) {
  if (!Array.isArray(values)) return () => null;
  const iv = values.map((v) => {
    const parts = String(v.validTime).split('/');
    const start = Date.parse(parts[0]);
    let end;
    const rest = parts[1] || '';
    if (rest.startsWith('P')) end = start + parseISODurationMs(rest);
    else end = Date.parse(rest);
    return { start, end, value: v.value };
  }).filter((x) => !isNaN(x.start)).sort((a, b) => a.start - b.start);

  return function (ts) {
    for (const it of iv) {
      if (ts >= it.start && ts < it.end) return it.value;
    }
    // Fallback: most recent value at or before ts (handles gaps at the start).
    let last = null;
    for (const it of iv) {
      if (it.start <= ts) last = it.value; else break;
    }
    return last;
  };
}

// Flatten a NWS "weather" value into a list of {weather, attributes} items.
function flattenWeather(weatherVal) {
  const out = [];
  if (!Array.isArray(weatherVal)) return out;
  for (const grp of weatherVal) {
    const items = Array.isArray(grp) ? grp : [grp];
    for (const it of items) {
      if (it && (it.weather || (Array.isArray(it.attributes) && it.attributes.length))) {
        out.push({ weather: it.weather || '', attributes: it.attributes || [] });
      }
    }
  }
  return out;
}

const PRECIP_RE = /rain|snow|sleet|drizzle|shower|freezing|ice\s*pellet|graupel|hail/i;
const THUNDER_RE = /thunder/i;

// ---------------------------------------------------------------------------
// Sunrise / sunset (NOAA solar position, ported from the public-domain SunCalc math)
// ---------------------------------------------------------------------------
const _rad = Math.PI / 180, _PI = Math.PI, _dayMs = 86400000, _J1970 = 2440588, _J2000 = 2451545;
const _e = _rad * 23.4397;
const _sin = Math.sin, _cos = Math.cos, _tan = Math.tan, _asin = Math.asin, _acos = Math.acos, _atan2 = Math.atan2;

function _toDays(date) { return date.valueOf() / _dayMs - 0.5 + _J1970 - _J2000; }
function _fromJulian(j) { return new Date((j + 0.5 - _J1970) * _dayMs); }
function _julianCycle(d, lw) { return Math.round(d - 0.0009 - lw / (2 * _PI)); }
function _approxTransit(Ht, lw, n) { return 0.0009 + (Ht + lw) / (2 * _PI) + n; }
function _solarTransitJ(ds, M, L) { return _J2000 + ds + 0.0053 * _sin(M) - 0.0069 * _sin(2 * L); }
function _solarMeanAnomaly(d) { return _rad * (357.5291 + 0.98560028 * d); }
function _eclipticLongitude(M) {
  const C = _rad * (1.9148 * _sin(M) + 0.02 * _sin(2 * M) + 0.0003 * _sin(3 * M));
  const P = _rad * 102.9372;
  return M + C + P + _PI;
}
function _declination(l, b) { return _asin(_sin(b) * _cos(_e) + _cos(b) * _sin(_e) * _sin(l)); }
function _hourAngle(h, phi, dec) { return _acos(((_sin(h) - _sin(phi) * _sin(dec)) / (_cos(phi) * _cos(dec)))); }
function _getSetJ(h, lw, phi, dec, n, M, L) {
  const w = _hourAngle(h, phi, dec);
  const a = _approxTransit(w, lw, n);
  return _solarTransitJ(a, M, L);
}

// Returns { sunrise: Date, sunset: Date } for the calendar day containing `date`.
// Uses the official zenith of 90.833 deg (includes refraction + solar disc).
function getSunTimes(date, lat, lng) {
  const lw = _rad * -lng, phi = _rad * lat, d = _toDays(date);
  const n = _julianCycle(d, lw), ds = _approxTransit(0, lw, n);
  const M = _solarMeanAnomaly(ds), L = _eclipticLongitude(M), dec = _declination(L, 0);
  const Jnoon = _solarTransitJ(ds, M, L);
  const h0 = (90 + 90.833) * _rad;
  const Jset = _getSetJ(h0, lw, phi, dec, n, M, L);
  const Jrise = Jnoon - (Jset - Jnoon);
  return { sunrise: _fromJulian(Jrise), sunset: _fromJulian(Jset) };
}

const _sunCache = {};
function sunTimesForTs(ts) {
  const key = new Date(ts).toISOString().slice(0, 10); // UTC calendar day
  if (_sunCache[key]) return _sunCache[key];
  const noon = new Date(key + 'T12:00:00Z');
  const t = getSunTimes(noon, CONFIG.lat, CONFIG.lon);
  _sunCache[key] = t;
  return t;
}


// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------
async function fetchJson(url) {
  const headers = {};
  if (typeof window === 'undefined') {
    // Node test harness: NWS requires a User-Agent. Browsers send their own automatically.
    headers['User-Agent'] = 'StreakedMountainForecast/1.0 (paragliding-forecast; contact: local)';
  }
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + url);
  return res.json();
}

// Build a sampler that reports whether the curated NWS forecast advertises gusts for a
// given time. NWS only includes a period.windGust field or "gusts" wording when gusts are
// actually forecast, so presence == gusty. Returns { gusty, gustText } or null.
function makeGustSampler(periods) {
  if (!Array.isArray(periods)) return () => null;
  const iv = periods.map((per) => {
    const start = Date.parse(per.startTime);
    const end = Date.parse(per.endTime);
    let gustText = null;
    if (per.windGust && String(per.windGust).trim()) gustText = String(per.windGust).trim();
    else if (/gust/i.test(per.detailedForecast || '')) {
      const m = String(per.detailedForecast).match(/gusts?[^.]*?(?:as high as\s*)?(\d+)\s*(mph|kt|km\/h)/i);
      gustText = m ? (m[1] + ' ' + m[2]) : 'gusts';
    }
    return { start, end, gusty: !!gustText, gustText };
  }).filter((x) => !isNaN(x.start)).sort((a, b) => a.start - b.start);

  return function (ts) {
    for (const it of iv) {
      if (ts >= it.start && ts < it.end) return { gusty: it.gusty, gustText: it.gustText };
    }
    return null;
  };
}

async function loadData() {
  const point = await fetchJson(CONFIG.pointUrl);
  const props = point.properties;
  const gridUrl = props.forecastGridData;
  const tz = props.timeZone || 'America/New_York';
  const grid = await fetchJson(gridUrl);
  const p = grid.properties;

  // Curated 12-hour forecast is the reliable source for advertised gusts.
  let gustSampler = () => null;
  try {
    const fc = await fetchJson(props.forecast);
    if (fc.properties && Array.isArray(fc.properties.periods)) {
      gustSampler = makeGustSampler(fc.properties.periods);
    }
  } catch (e) {
    console.warn('Forecast (gust) fetch failed; gust check disabled:', e.message);
  }

  const samplers = {
    windSpeed: makeSampler(p.windSpeed && p.windSpeed.values),
    windDirection: makeSampler(p.windDirection && p.windDirection.values),
    ceilingHeight: makeSampler(p.ceilingHeight && p.ceilingHeight.values),
    skyCover: makeSampler(p.skyCover && p.skyCover.values),
    weather: makeSampler(p.weather && p.weather.values),
    precipProb: makeSampler(p.probabilityOfPrecipitation && p.probabilityOfPrecipitation.values),
    thunderProb: makeSampler(p.probabilityOfThunder && p.probabilityOfThunder.values),
    gust: gustSampler,
  };

  // Open-Meteo winds aloft + model gusts (real model data; CORS-enabled, no key).
  let aloft = null;
  let omGusts = null;
  try {
    const om = await fetchJson(CONFIG.openMeteoUrl);
    aloft = buildAloft(om);
    omGusts = buildOmGustSampler(om);
    if (!aloft) console.warn('Open-Meteo response missing winds-aloft fields; using power-law fallback.');
    if (!omGusts) console.warn('Open-Meteo response missing wind_gusts_10m; model-gust check disabled.');
  } catch (e) {
    console.warn('Open-Meteo fetch failed; using power-law winds-aloft fallback:', e.message);
  }
  samplers.aloft = aloft;       // evaluateHour/buildTimeline receive only `samplers`
  samplers.omGusts = omGusts;

  return { samplers, tz, gridUrl, validTimes: p.validTimes, aloft, omGusts };
}

// ---------------------------------------------------------------------------
// Evaluate a single hour against all 7 conditions
// ---------------------------------------------------------------------------
function evaluateHour(ts, samplers) {
  const surfaceKmh = samplers.windSpeed(ts);
  const dir = samplers.windDirection(ts);
  const surfaceKt = (surfaceKmh == null || isNaN(surfaceKmh)) ? null : kmhToKt(surfaceKmh);

  // Winds aloft: real Open-Meteo pressure-level interpolation when available,
  // otherwise the power-law estimate from the surface wind (direction held constant).
  let vLow = null, vTgt = null, vHigh = null;
  let dLow = dir, dTgt = dir, dHigh = dir;
  let aloftUsed = false;
  if (samplers.aloft) {
    const lo = samplers.aloft(ts, CONFIG.altitudesFt.low);
    const tg = samplers.aloft(ts, CONFIG.altitudesFt.target);
    const hi = samplers.aloft(ts, CONFIG.altitudesFt.high);
    if (lo && tg && hi) {
      vLow = lo.speed; dLow = lo.dir;
      vTgt = tg.speed; dTgt = tg.dir;
      vHigh = hi.speed; dHigh = hi.dir;
      aloftUsed = true;
    }
  }
  if (!aloftUsed) {
    const aLow = ftToM(CONFIG.altitudesFt.low);
    const aTgt = ftToM(CONFIG.altitudesFt.target);
    const aHigh = ftToM(CONFIG.altitudesFt.high);
    vLow = powerLawWind(surfaceKt, aLow);
    vTgt = powerLawWind(surfaceKt, aTgt);
    vHigh = powerLawWind(surfaceKt, aHigh);
  }

  // Cloud base
  const ceilM = samplers.ceilingHeight(ts);
  const cloudBaseFt = (ceilM == null || isNaN(ceilM)) ? null : mToFt(ceilM);
  const skyCover = samplers.skyCover(ts);

  // Precip / thunder
  const precipProb = samplers.precipProb(ts);
  const thunderProb = samplers.thunderProb(ts);
  const weatherItems = flattenWeather(samplers.weather(ts));
  const precipInWeather = weatherItems.some((w) => PRECIP_RE.test(w.weather));
  const thunderInWeather = weatherItems.some((w) =>
    THUNDER_RE.test(w.weather) || (w.attributes || []).some((a) => /T/.test(String(a))));

  // Daylight
  const sun = sunTimesForTs(ts);
  const sunriseMs = sun.sunrise.getTime();
  const sunsetMs = sun.sunset.getTime() + CONFIG.daylightExtensionMin * 60000;
  const isDaylight = ts >= sunriseMs && ts <= sunsetMs;

  const hasWindData = surfaceKt != null && dir != null;

  // Conditions. When Open-Meteo data is available each altitude has its own wind
  // direction; in the power-law fallback direction is held constant with height,
  // so all three altitudes use the surface direction.
  const c1 = hasWindData &&
    vTgt >= CONFIG.windTargetMinKt && vTgt <= CONFIG.windTargetMaxKt &&
    withinTolerance(dTgt, CONFIG.swCenterDeg, CONFIG.swToleranceDeg);
  const c2 = hasWindData && surfaceKt < CONFIG.windSurfaceMaxKt;
  const c3 = hasWindData &&
    withinTolerance(dLow, CONFIG.swCenterDeg, CONFIG.swToleranceOuterDeg) &&
    withinTolerance(dHigh, CONFIG.swCenterDeg, CONFIG.swToleranceOuterDeg);
  const c4 = isDaylight;
  const c5 = !(precipInWeather || (precipProb != null && precipProb >= CONFIG.maxPrecipProbPct));
  const c6 = !(thunderInWeather || (thunderProb != null && thunderProb > CONFIG.maxThunderProbPct));
  const c7 = (cloudBaseFt == null) || (cloudBaseFt >= CONFIG.minCloudBaseFt);

  // Gust (condition 8): not flyable if the curated NWS forecast advertises gusts,
  // or if Open-Meteo's model gusts reach the configured threshold.
  const gustInfo = samplers.gust ? samplers.gust(ts) : null;
  const gusty = !!(gustInfo && gustInfo.gusty);
  const gustText = gustInfo && gustInfo.gustText ? gustInfo.gustText : null;
  const omGustKt = samplers.omGusts ? samplers.omGusts(ts) : null;
  const omGusty = omGustKt != null && !isNaN(omGustKt) && omGustKt >= CONFIG.omGustBlockKt;
  const c8 = !CONFIG.gustBlocksFlight || (!gusty && !omGusty);

  const conditions = [
    { id: 1, name: `Wind @${CONFIG.altitudesFt.target}ft ${CONFIG.windTargetMinKt}-${CONFIG.windTargetMaxKt}kt from SW`, pass: c1, detail: vTgt == null ? 'no data' : `${Math.round(vTgt)}kt @ ${degToCompass(dTgt)}` },
    { id: 2, name: 'Ground wind < 8kt', pass: c2, detail: surfaceKt == null ? 'no data' : `${Math.round(surfaceKt)}kt` },
    { id: 3, name: `Wind @${CONFIG.altitudesFt.low}/${CONFIG.altitudesFt.high}ft aligned SW ±${CONFIG.swToleranceOuterDeg}°`, pass: c3, detail: dLow == null ? 'no data' : `${degToCompass(dLow)} / ${degToCompass(dHigh)}` },
    { id: 4, name: 'Daylight (+30min)', pass: c4, detail: c4 ? 'daylight' : 'dark' },
    { id: 5, name: 'No precipitation', pass: c5, detail: `PoP ${precipProb == null ? 'n/a' : precipProb + '%'}` },
    { id: 6, name: 'No thunderstorms', pass: c6, detail: `T-prob ${thunderProb == null ? 'n/a' : thunderProb + '%'}` },
    { id: 7, name: 'Cloud base ≥ 2500ft', pass: c7, detail: cloudBaseFt == null ? 'no ceiling' : `${Math.round(cloudBaseFt)}ft` },
    { id: 8, name: 'No gusts', pass: c8, detail: gusty ? ('gusts ' + gustText) : (omGusty ? ('model gusts ' + Math.round(omGustKt) + 'kt') : 'none forecast') },
  ];

  const pass = conditions.every((c) => c.pass);
  const failing = conditions.filter((c) => !c.pass).map((c) => c.name);

  return {
    ts, pass, failing,
    surfaceKt, dir, dLow, dTgt, dHigh, vLow, vTgt, vHigh, aloftUsed,
    cloudBaseFt, skyCover, precipProb, thunderProb,
    gusty, gustText, omGusty, omGustKt,
    sunriseMs, sunsetMs, conditions,
  };
}

function buildTimeline(startTs, hours, samplers) {
  const out = [];
  for (let i = 0; i < hours; i++) {
    out.push(evaluateHour(startTs + i * 3600000, samplers));
  }
  return out;
}


// ---------------------------------------------------------------------------
// Grouping contiguous flyable windows
// ---------------------------------------------------------------------------
function groupWindows(results) {
  const windows = [];
  let cur = null;
  for (const r of results) {
    if (r.pass) {
      if (cur && r.ts === cur.endTs + 3600000) { cur.endTs = r.ts; }
      else { cur = { startTs: r.ts, endTs: r.ts }; windows.push(cur); }
    } else {
      cur = null;
    }
  }
  return windows;
}

// ---------------------------------------------------------------------------
// Rendering (browser only)
// ---------------------------------------------------------------------------
function fmtTime(ts, tz) {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(new Date(ts));
}
function fmtDay(ts, tz) {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long', month: 'short', day: 'numeric' }).format(new Date(ts));
}
function localDateKey(ts, tz) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts));
}
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

function renderCriteria() {
  const a = CONFIG.altitudesFt;
  const items = [
    `Wind at ${a.target} ft is ${CONFIG.windTargetMinKt}-${CONFIG.windTargetMaxKt} kt from the Southwest (±${CONFIG.swToleranceDeg}° of 225°)`,
    `Ground-level wind is less than ${CONFIG.windSurfaceMaxKt} kt`,
    `Wind at ${a.low} ft and ${a.high} ft (the levels below and above ${a.target} ft) is aligned Southwest (±${CONFIG.swToleranceOuterDeg}°)`,
    `During daylight hours, up to ${CONFIG.daylightExtensionMin} minutes after sunset`,
    `No precipitation (probability < ${CONFIG.maxPrecipProbPct}% and none in the forecast)`,
    `No thunderstorms`,
    `Cloud base is ${CONFIG.minCloudBaseFt} ft or higher (launch is at ~1800 ft)`,
    Number.isFinite(CONFIG.omGustBlockKt)
      ? `No gusts: NWS-advertised gusts, or Open-Meteo model gusts ≥ ${CONFIG.omGustBlockKt} kt, block a flight`
      : 'No gusts anywhere in the forecast (NWS-advertised gusts block a flight)',
  ];
  document.getElementById('criteriaList').innerHTML =
    items.map((t) => `<li>${esc(t)}</li>`).join('');
  document.getElementById('methodNote').innerHTML =
    `Winds at ${a.low}/${a.target}/${a.high} ft AGL come from the Open-Meteo pressure-level ` +
    `forecast (925 hPa and 850 hPa winds, interpolated to altitude above the launch site at ` +
    `~${CONFIG.launchElevFt} ft MSL); each altitude gets its own wind direction. If Open-Meteo ` +
    `is unavailable, winds are <strong>estimated</strong> from the NWS surface wind using a ` +
    `boundary-layer power-law profile (speed scales with height; direction is held constant, ` +
    `so all altitude direction checks then use the surface direction). The power-law ` +
    `exponent is tunable in the app's CONFIG (default ${CONFIG.powerLawAlpha}).`;
}

function renderSummary(windows, results, tz) {
  const el = document.getElementById('summaryBody');
  if (!windows.length) {
    el.innerHTML = '<p class="muted">No time window in the next 3 days currently meets all paragliding criteria.</p>';
    return;
  }
  el.innerHTML = '<ul class="window-list">' + windows.map((w) => {
    const durH = (w.endTs - w.startTs) / 3600000 + 1;
    // One clickable row per hour in the window: clicking it selects that hour
    // exactly as if the matching Hourly breakdown row had been clicked.
    const hours = results.filter((r) => r.ts >= w.startTs && r.ts <= w.endTs);
    const hourRows = hours.map((r) =>
      `<li class="win-hour" data-ts="${r.ts}" title="Click to show this hour's wind on the 3D map">` +
      `<span class="win-hour-time">${esc(fmtTime(r.ts, tz))}</span> ` +
      `<span class="badge pass">FLY</span></li>`).join('');
    return `<li><div class="win-header">` +
      `<span class="win-time">${esc(fmtDay(w.startTs, tz))}, ${esc(fmtTime(w.startTs, tz))} – ` +
      `${esc(fmtTime(w.endTs + 3600000, tz))}</span> ` +
      `<span class="win-meta">(${durH} hr)</span></div>` +
      `<ul class="window-hours">${hourRows}</ul></li>`;
  }).join('') + '</ul>';
}


function renderDetails(results, tz) {
  const el = document.getElementById('detailsBody');
  const byDay = {};
  for (const r of results) {
    const key = localDateKey(r.ts, tz);
    (byDay[key] = byDay[key] || []).push(r);
  }
  let html = '';
  for (const key of Object.keys(byDay).sort()) {
    const rows = byDay[key];
    const passCount = rows.filter((r) => r.pass).length;
    html += `<div class="day-block"><div class="day-title">${esc(fmtDay(rows[0].ts, tz))} ` +
      `<span class="day-count">— ${passCount}/${rows.length} hours suitable</span></div>`;
    html += `<table><thead><tr>
      <th>Time</th><th>Result</th><th>SFC kt</th>
      <th>${CONFIG.altitudesFt.low}ft kt/dir</th><th>${CONFIG.altitudesFt.target}ft kt/dir</th><th>${CONFIG.altitudesFt.high}ft kt/dir</th>
      <th>Cloud ft</th><th>PoP%</th><th>T-storm%</th><th>Gust</th><th>Why not suitable</th></tr></thead><tbody>`;
    for (const r of rows) {
      const cls = r.pass ? 'pass' : 'fail';
      const badge = r.pass ? '<span class="badge pass">FLY</span>' : '<span class="badge fail">no</span>';
      const num = (v) => v == null ? '—' : String(Math.round(v));
      const cell = (v, d) => `${num(v)}/${d == null ? '—' : degToCompass(d)}`;
      const why = r.pass ? '' : esc(r.failing.join('; '));
      html += `<tr class="${cls}" data-ts="${r.ts}" title="Click to show this hour's wind on the 3D map">
        <td class="time">${esc(fmtTime(r.ts, tz))}</td>
        <td>${badge}</td>
        <td>${num(r.surfaceKt)}</td>
        <td>${cell(r.vLow, r.dLow)}</td>
        <td>${cell(r.vTgt, r.dTgt)}</td>
        <td>${cell(r.vHigh, r.dHigh)}</td>
        <td>${r.cloudBaseFt == null ? '—' : Math.round(r.cloudBaseFt)}</td>
        <td>${r.precipProb == null ? '—' : r.precipProb}</td>
        <td>${r.thunderProb == null ? '—' : r.thunderProb}</td>
        <td>${r.gusty ? esc(r.gustText || 'gusts') : (r.omGusty ? esc('model ' + Math.round(r.omGustKt) + 'kt') : '—')}</td>
        <td class="reasons">${why}</td>
      </tr>`;
    }
    html += '</tbody></table></div>';
  }
  el.innerHTML = html;
}

// ---------------------------------------------------------------------------
// 3D terrain view (browser only)
// ---------------------------------------------------------------------------
// Pure Canvas 2D: a heightfield of the launch area (built once from USGS LIDAR
// point clouds by build_terrain.py into terrain.js) rendered with a yaw/pitch
// camera, hillshading and wind particles advected along the forecast wind.
// No external libraries, so the static page stays dependency-free.
//
// The math helpers below are pure functions (no DOM) and are exported for the
// Node test harness; createTerrainView/loadTerrain are browser-only.

// Project a world point (x = east, y = north, z = up; metres relative to the
// launch site) to screen space. The camera orbits the scene: yaw rotates about
// the vertical axis, pitch tilts the view down, dist/p focal set the perspective.
// zScale exaggerates relief so the mountain reads on screen. Pure function.
function projectPoint(x, y, z, cam) {
  const cosY = Math.cos(cam.yaw), sinY = Math.sin(cam.yaw);
  const cosP = Math.cos(cam.pitch), sinP = Math.sin(cam.pitch);
  const rx = x * cosY + y * sinY;
  const ry = -x * sinY + y * cosY;
  const zs = z * (cam.zScale || 1);
  // View direction points north and downward: depth grows away from the camera,
  // so a peak (higher z) is nearer than the valley beneath it.
  const depth = ry * cosP - zs * sinP + cam.dist;
  const up = ry * sinP + zs * cosP;
  const s = cam.focal / Math.max(depth, cam.focal * 0.25);
  return { x: cam.cx + rx * s, y: cam.cy - up * s, depth };
}

// Hillshaded terrain colour. t = altitude fraction 0..1 (low forest green to
// high rocky grey-brown); shade = surface normal dot sun direction, 0..1.
function terrainColor(t, shade) {
  const k = 0.45 + 0.55 * Math.max(0, Math.min(1, shade));
  const r = Math.round((36 + t * 100) * k);
  const g = Math.round((74 + t * 58) * k);
  const b = Math.round((44 + t * 66) * k);
  return 'rgb(' + r + ',' + g + ',' + b + ')';
}

// Bilinear sample of the heightfield at world coords (x east, y north, metres
// from the launch site). terrain needs n, cellM, z, siteI, siteJ. Pure function.
function sampleTerrain(terrain, x, y) {
  const n = terrain.n, cell = terrain.cellM, z = terrain.z;
  const fi = Math.max(0, Math.min(n - 1.0001, terrain.siteI + x / cell));
  const fj = Math.max(0, Math.min(n - 1.0001, terrain.siteJ + y / cell));
  const i0 = Math.floor(fi), j0 = Math.floor(fj);
  const tx = fi - i0, ty = fj - j0;
  const i1 = Math.min(i0 + 1, n - 1), j1 = Math.min(j0 + 1, n - 1);
  const a = z[j0 * n + i0], b = z[j0 * n + i1];
  const c = z[j1 * n + i0], d = z[j1 * n + i1];
  return a * (1 - tx) * (1 - ty) + b * tx * (1 - ty) + c * (1 - tx) * ty + d * tx * ty;
}

// Meteorological wind is the direction it blows FROM; particles travel toward
// (from + 180). World x = east, y = north, bearing clockwise from north.
function windFlowVector(fromDeg) {
  const to = (fromDeg + 180) * Math.PI / 180;
  return { x: Math.sin(to), y: Math.cos(to) };
}

// Lat/lon (WGS84) to UTM zone 19N easting/northing in metres. Standard
// transverse-Mercator series (Snyder); sub-metre accurate at this scale.
// Mirrors latlon_to_utm() in build_terrain.py. Pure function.
function latLonToUtm(lat, lon) {
  const a = 6378137.0;
  const f = 1.0 / 298.257222101;
  const e2 = f * (2 - f);
  const ep2 = e2 / (1 - e2);
  const k0 = 0.9996;
  const lon0 = -69.0 * Math.PI / 180; // UTM zone 19N central meridian
  const latr = lat * Math.PI / 180;
  const A = (lon * Math.PI / 180 - lon0) * Math.cos(latr);
  const T = Math.tan(latr) ** 2;
  const C = ep2 * Math.cos(latr) ** 2;
  const N = a / Math.sqrt(1 - e2 * Math.sin(latr) ** 2);
  const M = a * ((1 - e2 / 4 - 3 * e2 ** 2 / 64 - 5 * e2 ** 3 / 256) * latr
    - (3 * e2 / 8 + 3 * e2 ** 2 / 32 + 45 * e2 ** 3 / 1024) * Math.sin(2 * latr)
    + (15 * e2 ** 2 / 256 + 45 * e2 ** 3 / 1024) * Math.sin(4 * latr)
    - (35 * e2 ** 3 / 3072) * Math.sin(6 * latr));
  const easting = k0 * N * (A + (1 - T + C) * A ** 3 / 6
    + (5 - 18 * T + T ** 2 + 72 * C - 58 * ep2) * A ** 5 / 120) + 500000.0;
  const northing = k0 * (M + N * Math.tan(latr) * (A ** 2 / 2
    + (5 - T + 9 * C + 4 * C ** 2) * A ** 4 / 24
    + (61 - 58 * T + T ** 2 + 600 * C - 330 * ep2) * A ** 6 / 720));
  return { e: easting, n: northing };
}

// World coords (metres east/north of the terrain's reference site) for a
// lat/lon point. Pure function.
function worldPointOf(terrain, lat, lon) {
  const u = latLonToUtm(lat, lon);
  return { x: u.e - terrain.siteE, y: u.n - terrain.siteN };
}

// Launch/LZ marker positions and the glide ratio needed to reach the LZ from
// the launch: horizontal distance divided by the LIDAR altitude difference.
// Pure function.
function computeMarkers(terrain) {
  const lp = worldPointOf(terrain, CONFIG.launchPoint.lat, CONFIG.launchPoint.lon);
  const lz = worldPointOf(terrain, CONFIG.lzPoint.lat, CONFIG.lzPoint.lon);
  const launchZ = sampleTerrain(terrain, lp.x, lp.y);
  const lzZ = sampleTerrain(terrain, lz.x, lz.y);
  const dist = Math.hypot(lz.x - lp.x, lz.y - lp.y);
  const drop = launchZ - lzZ;
  return {
    launch: { x: lp.x, y: lp.y, z: launchZ, label: 'LAUNCH', color: '#ffb454' },
    lz: { x: lz.x, y: lz.y, z: lzZ, label: 'LZ', color: '#7ee787' },
    glideRatio: drop > 1 ? dist / drop : null,
    glideDistM: dist,
  };
}

// Load the locally-built heightfield from terrain.js, which a <script> tag in
// index.html loads (this works even from file:// URLs, where fetch() of local
// files is blocked by CORS).
async function loadTerrain() {
  const t = (typeof window !== 'undefined' && window.TERRAIN_JSON) || null;
  if (!t || !Array.isArray(t.z) || t.z.length !== t.n * t.n) {
    throw new Error('terrain data missing or malformed (run build_terrain.py to regenerate terrain.js)');
  }
  t.siteI = (t.siteE - t.x0) / t.cellM;  // launch site position in grid coords
  t.siteJ = (t.siteN - t.y0) / t.cellM;
  return t;
}

// Browser-only: the animated 3D terrain view.
function createTerrainView(canvas, infoEl) {
  const W = 880, H = 430;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);

  const cam = {
    yaw: -0.6, pitch: 0.62, dist: 7600, focal: 1050,
    cx: W / 2, cy: H / 2 + 34, zScale: 2.2,
  };
  const state = {
    terrain: null,
    photo: null,           // placeholder image used while the LIDAR build is paused
    photoWind: [],         // screen-space wind streaks for placeholder mode
    windKt: 0, windFromDeg: null,
    layerFt: CONFIG.altitudesFt.target,
    particles: [], running: false,
    markers: null,          // launch/LZ flags + glide ratio (set in init)
  };

  // The terrain is pre-rendered to an offscreen canvas and only redrawn when the
  // camera moves, so the animation loop never re-renders ~20k quads per frame.
  const off = document.createElement('canvas');
  off.width = W * dpr;
  off.height = H * dpr;
  const octx = off.getContext('2d');
  octx.scale(dpr, dpr);

  const RENDER_STEP = 2; // draw every 2nd grid cell: ~20k quads, smooth camera moves

  function renderTerrain() {
    const t = state.terrain;
    if (!t) return;
    octx.clearRect(0, 0, W, H);
    const n = t.n, cell = t.cellM, z = t.z;
    const x0w = -t.siteI * cell, y0w = -t.siteJ * cell; // world coords of grid corner
    const m = Math.floor((n - 1) / RENDER_STEP) + 1;    // projected vertices per axis
    const pts = new Array(m * m);
    for (let jj = 0; jj < m; jj++) {
      for (let ii = 0; ii < m; ii++) {
        const gi = ii * RENDER_STEP, gj = jj * RENDER_STEP;
        const p = projectPoint(x0w + gi * cell, y0w + gj * cell, z[gj * n + gi], cam);
        p.z = z[gj * n + gi];
        pts[jj * m + ii] = p;
      }
    }
    // Painter's algorithm: collect quads, sort far-to-near, fill.
    const quads = [];
    const step = RENDER_STEP * cell;
    for (let jj = 0; jj < m - 1; jj++) {
      for (let ii = 0; ii < m - 1; ii++) {
        const a = pts[jj * m + ii], b = pts[jj * m + ii + 1];
        const c = pts[(jj + 1) * m + ii + 1], d = pts[(jj + 1) * m + ii];
        quads.push({
          a, b, c, d,
          depth: (a.depth + b.depth + c.depth + d.depth) * 0.25,
          z: (a.z + b.z + c.z + d.z) * 0.25,
          dz1: b.z - a.z, dz2: d.z - a.z, // world-space edge slopes for the normal
        });
      }
    }
    quads.sort((q1, q2) => q2.depth - q1.depth);
    // Sun from the NW, elevated: light direction (west, north, up).
    const sl = Math.hypot(0.55, 0.55, 0.62);
    const sun = { x: -0.55 / sl, y: 0.55 / sl, z: 0.62 / sl };
    const zSpan = Math.max(1, t.zMax - t.zMin);
    for (const q of quads) {
      // Surface normal from the two edge vectors: (-dz1, -dz2, step), normalized.
      const nl = Math.hypot(q.dz1, q.dz2, step) || 1;
      const shade = (-q.dz1 * sun.x - q.dz2 * sun.y + step * sun.z) / nl;
      octx.fillStyle = terrainColor((q.z - t.zMin) / zSpan, shade);
      octx.beginPath();
      octx.moveTo(q.a.x, q.a.y);
      octx.lineTo(q.b.x, q.b.y);
      octx.lineTo(q.c.x, q.c.y);
      octx.lineTo(q.d.x, q.d.y);
      octx.closePath();
      octx.fill();
    }
  }

  // Wind particles: seeded upwind of the tile, advected along the flow vector,
  // glued to the terrain at the selected AGL layer, with fading trails.
  // The displayed AGL offset is compressed relative to the terrain's relief so
  // the arrows hug the mountain instead of floating two mountain-heights up
  // (see CONFIG.windLayerVisualFrac). projectPoint applies zScale for display.
  function aglVisualM() {
    const t = state.terrain;
    const span = t ? Math.max(50, t.zMax - t.zMin) : 300;
    return (state.layerFt / CONFIG.altitudesFt.high) * span * CONFIG.windLayerVisualFrac;
  }

  // Particle count for the current wind speed (shared by the terrain and
  // placeholder-photo views).
  function windParticleCount() {
    return Math.max(40, Math.min(250, Math.round(state.windKt * 5)));
  }

  function spawnParticle(scatter) {
    const t = state.terrain;
    const flow = windFlowVector(state.windFromDeg == null ? 225 : state.windFromDeg);
    const span = t.n * t.cellM * 0.55;
    const u = (Math.random() * 2 - 1) * span;
    let x, y;
    if (Math.abs(flow.x) >= Math.abs(flow.y)) {
      x = -Math.sign(flow.x) * span * 1.15;
      y = u;
    } else {
      y = -Math.sign(flow.y) * span * 1.15;
      x = u;
    }
    if (scatter) {
      // Randomize the start: sample a position uniformly over the tile
      // instead of seeding at the upwind edge, so a freshly-filled
      // population covers the terrain immediately instead of sweeping in
      // as one coherent wave. Stays inside the respawn limit, so nothing
      // is recycled on the first step.
      const half = t.n * t.cellM * 0.5;
      x = (Math.random() * 2 - 1) * half;
      y = (Math.random() * 2 - 1) * half;
    }
    return { x, y, z: sampleTerrain(t, x, y) + aglVisualM(), trail: [] };
  }

  function stepParticles(dt) {
    const t = state.terrain;
    if (!t || state.windFromDeg == null || state.windKt <= 0) return;
    const flow = windFlowVector(state.windFromDeg);
    // Knots -> m/s, scaled up so the motion reads clearly on screen.
    const speed = Math.max(45, state.windKt * 0.5144 * 22);
    const limit = t.n * t.cellM * 0.72;
    const want = windParticleCount();
    while (state.particles.length < want) state.particles.push(spawnParticle(true));
    if (state.particles.length > want) state.particles.length = want;
    for (const p of state.particles) {
      p.x += flow.x * speed * dt;
      p.y += flow.y * speed * dt;
      const target = sampleTerrain(t, p.x, p.y) + aglVisualM();
      p.z += (target - p.z) * Math.min(1, dt * 4);
      p.trail.push({ x: p.x, y: p.y, z: p.z });
      if (p.trail.length > 16) p.trail.shift();
      if (Math.abs(p.x) > limit || Math.abs(p.y) > limit) Object.assign(p, spawnParticle());
    }
  }

  // Placeholder mode (used while the USGS LIDAR download is paused): draw the
  // photo cover-fit, then flow forecast-wind streaks across it in screen space
  // so the layer buttons and hourly rows keep working before real terrain is
  // available. Meteorological wind is FROM-direction; on screen north is up, so
  // the flow's y component is inverted.
  function drawPhoto() {
    const img = state.photo;
    const scale = Math.max(W / img.width, H / img.height); // cover-fit, centered
    const dw = img.width * scale, dh = img.height * scale;
    ctx.drawImage(img, (W - dw) / 2, (H - dh) / 2, dw, dh);
    // Slight darkening so the streaks and caption stay readable.
    ctx.fillStyle = 'rgba(13,24,38,0.25)';
    ctx.fillRect(0, 0, W, H);
  }

  function spawnPhotoWind(scatter) {
    const flow = windFlowVector(state.windFromDeg == null ? 225 : state.windFromDeg);
    const dx = flow.x, dy = -flow.y;
    const margin = 60; // seed just off the upwind edge
    const u = Math.random() * 2 - 1;
    let x, y;
    if (Math.abs(dx) >= Math.abs(dy)) {
      x = dx >= 0 ? -margin : W + margin;
      y = H / 2 + u * H * 0.6;
    } else {
      y = dy >= 0 ? -margin : H + margin;
      x = W / 2 + u * W * 0.6;
    }
    if (scatter) {
      // Randomize the start: uniform over the photo instead of entering as
      // one wave from the upwind edge.
      x = Math.random() * W;
      y = Math.random() * H;
    }
    return { x, y, trail: [] };
  }

  function stepPhotoWind(dt) {
    if (state.windFromDeg == null || state.windKt <= 0) { state.photoWind.length = 0; return; }
    const flow = windFlowVector(state.windFromDeg);
    const dx = flow.x, dy = -flow.y;
    const speed = Math.max(40, state.windKt * 0.5144 * 9); // px/s, scaled to read on screen
    const want = windParticleCount();
    while (state.photoWind.length < want) state.photoWind.push(spawnPhotoWind(true));
    if (state.photoWind.length > want) state.photoWind.length = want;
    for (const p of state.photoWind) {
      p.x += dx * speed * dt;
      p.y += dy * speed * dt;
      p.trail.push({ x: p.x, y: p.y });
      if (p.trail.length > 16) p.trail.shift();
      if (p.x < -80 || p.x > W + 80 || p.y < -80 || p.y > H + 80) Object.assign(p, spawnPhotoWind());
    }
  }

  // Small oriented arrowhead marking a wind particle's head.
  function drawArrowHead(x, y, ang, fill) {
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.moveTo(x + Math.cos(ang) * 5.5, y + Math.sin(ang) * 5.5);
    ctx.lineTo(x + Math.cos(ang + 2.6) * 4, y + Math.sin(ang + 2.6) * 4);
    ctx.lineTo(x + Math.cos(ang - 2.6) * 4, y + Math.sin(ang - 2.6) * 4);
    ctx.closePath();
    ctx.fill();
  }

  function drawPhotoWind() {
    ctx.lineCap = 'round';
    for (const p of state.photoWind) {
      if (p.trail.length < 2) continue;
      ctx.beginPath();
      p.trail.forEach((tp, i) => {
        if (i === 0) ctx.moveTo(tp.x, tp.y); else ctx.lineTo(tp.x, tp.y);
      });
      ctx.strokeStyle = 'rgba(120,200,255,0.55)';
      ctx.lineWidth = 2;
      ctx.stroke();
      const head = p.trail[p.trail.length - 1];
      const prev = p.trail[p.trail.length - 2];
      drawArrowHead(head.x, head.y, Math.atan2(head.y - prev.y, head.x - prev.x), 'rgba(190,235,255,0.8)');
    }
  }

  function draw() {
    ctx.clearRect(0, 0, W, H);
    const sky = ctx.createLinearGradient(0, 0, 0, H);
    sky.addColorStop(0, '#0d1826');
    sky.addColorStop(1, '#182a3e');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, W, H);
    if (state.photo && !state.terrain) {
      drawPhoto();
      drawPhotoWind();
      ctx.fillStyle = 'rgba(230,237,243,0.85)';
      ctx.font = '12px system-ui';
      ctx.textAlign = 'left';
      ctx.fillText('Placeholder photo: windswept peaks (NPS, public domain) — 3D LIDAR terrain pending', 12, H - 12);
      return;
    }
    if (!state.terrain) {
      ctx.fillStyle = '#8b98a9';
      ctx.font = '14px system-ui';
      ctx.textAlign = 'center';
      ctx.fillText('Loading terrain…', W / 2, H / 2);
      return;
    }
    ctx.drawImage(off, 0, 0, W, H);

    // Wind trails, far-to-near so nearer particles draw on top.
    if (state.windFromDeg != null && state.windKt > 0) {
      const ps = state.particles.slice().sort((p1, p2) =>
        projectPoint(p2.x, p2.y, p2.z, cam).depth - projectPoint(p1.x, p1.y, p1.z, cam).depth);
      ctx.lineCap = 'round';
      for (const p of ps) {
        if (p.trail.length < 2) continue;
        ctx.beginPath();
        p.trail.forEach((tp, i) => {
          const s = projectPoint(tp.x, tp.y, tp.z, cam);
          if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y);
        });
        const head = projectPoint(p.x, p.y, p.z, cam);
        const alpha = Math.max(0.15, Math.min(0.85, 1.1 - head.depth / 12000));
        ctx.strokeStyle = 'rgba(120,200,255,' + alpha.toFixed(2) + ')';
        ctx.lineWidth = 2;
        ctx.stroke();
        // Arrowhead oriented along the trail direction.
        const prev = p.trail.length > 1
          ? projectPoint(p.trail[p.trail.length - 2].x, p.trail[p.trail.length - 2].y,
                         p.trail[p.trail.length - 2].z, cam)
          : { x: head.x - 1, y: head.y };
        drawArrowHead(head.x, head.y, Math.atan2(head.y - prev.y, head.x - prev.x),
          'rgba(190,235,255,' + Math.min(1, alpha + 0.25).toFixed(2) + ')');
      }
    }

    // Launch / LZ flags with the dotted glide path between them.
    if (state.markers) {
      const POLE = 26; // flag pole height in screen pixels
      const mk = state.markers;
      const lBase = projectPoint(mk.launch.x, mk.launch.y, mk.launch.z, cam);
      const zBase = projectPoint(mk.lz.x, mk.lz.y, mk.lz.z, cam);
      // Dotted glide path between the two flags.
      ctx.save();
      ctx.setLineDash([6, 6]);
      ctx.strokeStyle = 'rgba(255,255,255,0.7)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(lBase.x, lBase.y - POLE);
      ctx.lineTo(zBase.x, zBase.y - POLE);
      ctx.stroke();
      ctx.restore();
      // Glide ratio label at the midpoint of the path.
      if (mk.glideRatio != null) {
        const mx = (lBase.x + zBase.x) / 2;
        const my = (lBase.y + zBase.y) / 2 - POLE;
        const txt = 'Glide ' + mk.glideRatio.toFixed(1) + ' : 1';
        ctx.font = 'bold 11px system-ui';
        const w = ctx.measureText(txt).width;
        ctx.fillStyle = 'rgba(10,14,20,0.7)';
        ctx.fillRect(mx - w / 2 - 5, my - 21, w + 10, 16);
        ctx.fillStyle = '#e6edf3';
        ctx.textAlign = 'center';
        ctx.fillText(txt, mx, my - 9);
      }
      // Flags drawn on top of the line.
      for (const m of [mk.launch, mk.lz]) {
        const base = projectPoint(m.x, m.y, m.z, cam);
        ctx.strokeStyle = m.color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(base.x, base.y);
        ctx.lineTo(base.x, base.y - POLE);
        ctx.stroke();
        ctx.fillStyle = m.color;
        ctx.beginPath();
        ctx.moveTo(base.x, base.y - POLE);
        ctx.lineTo(base.x + 13, base.y - POLE + 5);
        ctx.lineTo(base.x, base.y - POLE + 10);
        ctx.closePath();
        ctx.fill();
        ctx.font = 'bold 11px system-ui';
        ctx.textAlign = 'center';
        const w = ctx.measureText(m.label).width;
        ctx.fillStyle = 'rgba(10,14,20,0.65)';
        ctx.fillRect(base.x - w / 2 - 4, base.y - POLE - 18, w + 8, 15);
        ctx.fillStyle = m.color;
        ctx.fillText(m.label, base.x, base.y - POLE - 7);
      }
    }

    // North arrow (top-right corner), oriented by the current yaw.
    const n0 = projectPoint(0, 0, 0, cam);
    const n1 = projectPoint(0, 300, 0, cam);
    const ang = Math.atan2(n1.y - n0.y, n1.x - n0.x);
    const ax = W - 40, ay = 36;
    ctx.strokeStyle = 'rgba(230,237,243,0.75)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(ax - Math.cos(ang) * 14, ay - Math.sin(ang) * 14);
    ctx.lineTo(ax + Math.cos(ang) * 14, ay + Math.sin(ang) * 14);
    ctx.stroke();
    ctx.fillStyle = 'rgba(230,237,243,0.85)';
    ctx.font = 'bold 11px system-ui';
    ctx.textAlign = 'center';
    ctx.fillText('N', ax + Math.cos(ang) * 24, ay + Math.sin(ang) * 24 + 4);
  }

  let last = 0;
  function frame(now) {
    if (!state.running) return;
    const dt = last ? Math.min(0.05, (now - last) / 1000) : 0.016;
    last = now;
    stepParticles(dt);
    if (state.photo && !state.terrain) stepPhotoWind(dt);
    draw();
    requestAnimationFrame(frame);
  }

  // Drag to orbit, wheel to zoom. Terrain re-renders on camera change only.
  let dragging = false, lastX = 0, lastY = 0;
  canvas.addEventListener('pointerdown', (e) => {
    dragging = true; lastX = e.clientX; lastY = e.clientY;
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointerup', () => { dragging = false; });
  canvas.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    cam.yaw += (e.clientX - lastX) * 0.008;
    cam.pitch = Math.max(0.15, Math.min(1.3, cam.pitch + (e.clientY - lastY) * 0.005));
    lastX = e.clientX; lastY = e.clientY;
    renderTerrain();
  });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    cam.dist = Math.max(4200, Math.min(20000, cam.dist + e.deltaY * 4));
    renderTerrain();
  }, { passive: false });

  return {
    state,
    async init(terrain) {
      state.terrain = terrain;
      state.markers = computeMarkers(terrain);
      renderTerrain();
      if (!state.running) {
        state.running = true;
        last = 0;
        requestAnimationFrame(frame);
      }
    },
    // Placeholder mode: load a photo and animate it instead of the heightfield
    // (used while the USGS LIDAR download is paused). Resolves once the image
    // is on screen; rejects if the image fails to load.
    initPlaceholder(src) {
      return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
          state.photo = img;
          if (!state.running) {
            state.running = true;
            last = 0;
            requestAnimationFrame(frame);
          }
          resolve();
        };
        img.onerror = () => reject(new Error('placeholder photo failed to load: ' + src));
        img.src = src;
      });
    },
    // Called when the user clicks an hourly row: update the visualised wind.
    setWind(knots, fromDeg, layerFt, label) {
      state.windKt = (knots == null || isNaN(knots)) ? 0 : knots;
      state.windFromDeg = (fromDeg == null || isNaN(fromDeg)) ? null : fromDeg;
      if (layerFt) state.layerFt = layerFt;
      state.particles.length = 0;
      if (infoEl) {
        const windTxt = (state.windKt > 0 && state.windFromDeg != null)
          ? Math.round(state.windKt) + ' kt from ' + degToCompass(state.windFromDeg) +
            ' (' + Math.round(state.windFromDeg) + '°) at ' + state.layerFt + ' ft AGL'
          : 'no wind data for this hour';
        infoEl.textContent = (label ? label + ' — ' : '') + windTxt;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Init (browser)
// ---------------------------------------------------------------------------
// 3D terrain view state (set up once in init(); row clicks / layer buttons update it).
let terrainView = null;
let selectedResult = null;
let timelineResults = [];

// Pick the wind row to show in the 3D view for the selected hour: the chosen
// layer (1000/2000/3000 ft buttons) when its data exists, else the target layer.
function windForLayer(r, layerFt) {
  const a = CONFIG.altitudesFt;
  if (layerFt === a.low) return { kt: r.vLow, dir: r.dLow };
  if (layerFt === a.high) return { kt: r.vHigh, dir: r.dHigh };
  return { kt: r.vTgt, dir: r.dTgt };
}

function updateTerrainWind(layerFt) {
  if (!terrainView) return;
  if (selectedResult) {
    const w = windForLayer(selectedResult, layerFt);
    const label = fmtTime(selectedResult.ts, lastTz) + (selectedResult.pass ? ' (FLY)' : '');
    terrainView.setWind(w.kt, w.dir, layerFt, label);
  } else {
    terrainView.setWind(0, null, layerFt, null);
  }
}

// Select an hour from either the Flyable windows list or the Hourly breakdown
// table: every element tagged with that hour's data-ts is highlighted, and the
// 3D view shows that hour's wind at the active layer.
function selectHourByTs(ts) {
  if (isNaN(ts)) return;
  const r = timelineResults.find((x) => x.ts === ts);
  if (!r) return;
  selectedResult = r;
  document.querySelectorAll('[data-ts].selected').forEach((el) => el.classList.remove('selected'));
  document.querySelectorAll('[data-ts="' + ts + '"]').forEach((el) => el.classList.add('selected'));
  const layerBtn = document.querySelector('.layer-btn.active');
  updateTerrainWind(layerBtn ? Number(layerBtn.dataset.ft) : CONFIG.altitudesFt.target);
}

let lastTz = 'America/New_York';

async function init() {
  const status = document.getElementById('status');
  const btn = document.getElementById('refreshBtn');
  const setStatus = (msg, isError) => { status.textContent = msg; status.className = 'status' + (isError ? ' error' : ''); };

  renderCriteria();
  btn.disabled = true;
  setStatus('Loading forecast from NWS…');
  try {
    const now = Date.now();
    const { samplers, tz, aloft } = await loadData();
    lastTz = tz;
    const results = buildTimeline(now, CONFIG.forecastHours, samplers);
    timelineResults = results;
    const windows = groupWindows(results);
    renderSummary(windows, results, tz);
    renderDetails(results, tz);
    // Clicking an hour row (in either section) shows that hour's wind in the
    // 3D terrain view, exactly as if the matching Hourly breakdown row had
    // been clicked.
    document.getElementById('detailsBody').addEventListener('click', (e) => {
      const tr = e.target.closest('tr[data-ts]');
      if (tr) selectHourByTs(Number(tr.dataset.ts));
    });
    document.getElementById('summaryBody').addEventListener('click', (e) => {
      const li = e.target.closest('li[data-ts]');
      if (li) selectHourByTs(Number(li.dataset.ts));
    });
    // Preselect the first hourly row so the 3D view is live on load, showing
    // that hour's wind at the active layer (2000 ft by default).
    const firstRow = document.querySelector('#detailsBody tr[data-ts]');
    if (firstRow) selectHourByTs(Number(firstRow.dataset.ts));
    const updated = new Intl.DateTimeFormat('en-US', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' }).format(new Date());
    setStatus('Updated ' + updated + ' (' + tz + ') — ' +
      (aloft ? 'winds aloft from Open-Meteo (925/850 hPa interpolation).'
             : 'winds aloft estimated from surface wind (power-law).'));
  } catch (err) {
    console.error(err);
    setStatus('Failed to load forecast: ' + err.message, true);
    document.getElementById('summaryBody').innerHTML =
      '<p class="muted">Could not load data. The NWS API may be rate-limiting or temporarily unavailable — try Refresh again.</p>';
  } finally {
    btn.disabled = false;
  }
}

if (typeof window !== 'undefined') {
  document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('refreshBtn').addEventListener('click', init);
    // 3D terrain view: local LIDAR heightfield; failure degrades to a message only.
    // While CONFIG.usePlaceholderPhoto is true (USGS LIDAR download paused), show
    // a photo of a windy mountain with the forecast wind over it instead.
    const canvas = document.getElementById('terrainCanvas');
    const infoEl = document.getElementById('terrainInfo');
    if (canvas) {
      terrainView = createTerrainView(canvas, infoEl);
      const showPlaceholder = (why) => {
        terrainView.initPlaceholder(CONFIG.placeholderPhoto)
          .catch((e) => console.warn('Placeholder photo failed:', e.message));
        if (infoEl) infoEl.textContent = 'Showing a placeholder photo because the terrain data is unavailable' +
          (why ? ' (' + why + ')' : '') +
          '. Re-run build_terrain.py to regenerate terrain.js from the LIDAR tiles.';
      };
      if (CONFIG.usePlaceholderPhoto) {
        showPlaceholder('USGS rate-limited');
      } else {
        loadTerrain()
          .then((t) => terrainView.init(t))
          .catch((e) => {
            console.warn('Terrain load failed:', e.message);
            showPlaceholder(e.message);
          });
      }
      document.querySelectorAll('.layer-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          document.querySelectorAll('.layer-btn').forEach((b) => b.classList.remove('active'));
          btn.classList.add('active');
          updateTerrainWind(Number(btn.dataset.ft));
        });
      });
    }
    init();
  });
} else {
  // Node test harness exports
  module.exports = {
    CONFIG, ftToM, mToFt, kmhToKt, angleDiff, withinTolerance, powerLawWind, degToCompass,
    interpLevelWind, makeOmSampler, buildAloft, buildOmGustSampler,
    parseISODurationMs, makeSampler, makeGustSampler, flattenWeather, getSunTimes, sunTimesForTs,
    fetchJson, loadData, evaluateHour, buildTimeline, groupWindows,
    projectPoint, terrainColor, sampleTerrain, windFlowVector,
    latLonToUtm, worldPointOf, computeMarkers,
  };
}

