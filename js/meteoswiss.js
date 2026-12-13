/**
 * MeteoSwiss Open Data client, solar position calculator,
 * fog ceiling estimator, and ~820 m Hochnebel simulator.
 */

import { GLOBAL_CACHE } from "./cache.js";

const SMN_META_URL =
  "https://data.geo.admin.ch/ch.meteoschweiz.ogd-smn/ogd-smn_meta_stations.csv";
const VQHA80_URL =
  "https://data.geo.admin.ch/ch.meteoschweiz.messwerte-aktuell/VQHA80.csv";

const ZURICH_PARTS_FMT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Zurich",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

const ZURICH_HHMM_FMT = new Intl.DateTimeFormat("de-CH", {
  timeZone: "Europe/Zurich",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

async function fetchWithTimeout(url, timeoutMs = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    // Plain GET with no custom headers so browsers perform a CORS simple request
    const resp = await fetch(url, { signal: ctrl.signal });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} fetching ${url}`);
    }
    return resp;
  } finally {
    clearTimeout(timer);
  }
}

function parseFloatOrNull(val) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  if (!s || s === "-") return null;
  const num = Number(s);
  return Number.isFinite(num) ? num : null;
}

function parseSemicolonCsv(text) {
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  if (!lines.length) return [];
  const headers = lines[0].split(";").map((h) => h.trim());
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const ln = lines[i].trim();
    if (!ln) continue;
    const cols = ln.split(";");
    const row = {};
    for (let j = 0; j < headers.length; j++) {
      row[headers[j]] = cols[j] !== undefined ? cols[j] : "";
    }
    rows.push(row);
  }
  return rows;
}

function zurichParts(date) {
  const parts = {};
  for (const p of ZURICH_PARTS_FMT.formatToParts(date)) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  return parts;
}

function formatZurichHHMM(date) {
  return ZURICH_HHMM_FMT.format(date);
}

function parseObsTimestamp(tsStr) {
  const s = (tsStr || "").trim();
  if (s.length !== 12 || !/^\d{12}$/.test(s)) {
    return { obsTsUtc: "", obsLocal: "" };
  }
  const y = Number(s.slice(0, 4));
  const m = Number(s.slice(4, 6));
  const d = Number(s.slice(6, 8));
  const hh = Number(s.slice(8, 10));
  const mm = Number(s.slice(10, 12));
  const dt = new Date(Date.UTC(y, m - 1, d, hh, mm, 0));
  return {
    obsTsUtc: dt.toISOString().replace(".000Z", "Z"),
    obsLocal: formatZurichHHMM(dt),
  };
}

export async function fetchStationMetadata() {
  const cached = GLOBAL_CACHE.get("meteoswiss", "smn_meta_v1", 86400 * 7);
  if (cached) return cached;

  const resp = await fetchWithTimeout(SMN_META_URL, 15000);
  const buf = await resp.arrayBuffer();
  // ogd-smn_meta_stations.csv is latin-1 (ISO-8859-1) encoded
  const text = new TextDecoder("iso-8859-1").decode(buf);
  const rows = parseSemicolonCsv(text);

  const meta = {};
  for (const row of rows) {
    const abbr = (row.station_abbr || "").trim();
    const lat = parseFloatOrNull(row.station_coordinates_wgs84_lat);
    const lon = parseFloatOrNull(row.station_coordinates_wgs84_lon);
    const elev = parseFloatOrNull(row.station_height_masl);
    if (!abbr || lat === null || lon === null || elev === null) continue;
    meta[abbr] = {
      abbr,
      name: (row.station_name || abbr).trim(),
      canton: (row.station_canton || "").trim(),
      elevation_m: elev,
      lat,
      lon,
    };
  }

  if (Object.keys(meta).length > 0) {
    GLOBAL_CACHE.set("meteoswiss", "smn_meta_v1", meta, 86400 * 7);
  }
  return meta;
}

export async function fetchLiveStations() {
  const cached = GLOBAL_CACHE.get("meteoswiss", "live_stations_v1", 300);
  if (cached) return cached;

  const [meta, resp] = await Promise.all([
    fetchStationMetadata(),
    fetchWithTimeout(VQHA80_URL, 15000),
  ]);
  const text = await resp.text();
  const rows = parseSemicolonCsv(text);

  const stations = [];
  let maxObsMs = 0;
  for (const row of rows) {
    const abbr = (row["Station/Location"] || "").trim();
    const m = meta[abbr];
    if (!m) continue;

    const sunMin = parseFloatOrNull(row.sre000z0);
    const radiationWm2 = parseFloatOrNull(row.gre000z0);
    let tempC = parseFloatOrNull(row.tre200s0);
    if (tempC === null) tempC = parseFloatOrNull(row.ta1tows0);
    let humidityPct = parseFloatOrNull(row.ure200s0);
    if (humidityPct === null) humidityPct = parseFloatOrNull(row.uretows0);
    const precipMm = parseFloatOrNull(row.rre150z0);
    let windKmh = parseFloatOrNull(row.fu3010z0);
    if (windKmh === null) windKmh = parseFloatOrNull(row.fu3towz0);

    const { obsTsUtc, obsLocal } = parseObsTimestamp(row.Date);
    if (obsTsUtc) {
      const obsMs = Date.parse(obsTsUtc);
      if (Number.isFinite(obsMs) && obsMs > maxObsMs) {
        maxObsMs = obsMs;
      }
    }
    stations.push({
      abbr,
      name: m.name,
      canton: m.canton,
      elevation_m: m.elevation_m,
      lat: m.lat,
      lon: m.lon,
      sun_min: sunMin,
      radiation_wm2: radiationWm2,
      temp_c: tempC,
      humidity_pct: humidityPct,
      precip_mm: precipMm,
      wind_kmh: windKmh,
      obs_ts_utc: obsTsUtc,
      obs_local: obsLocal,
    });
  }

  if (maxObsMs > 0) {
    const staleCutoffMs = maxObsMs - 5400 * 1000;
    for (const s of stations) {
      if (!s.obs_ts_utc) continue;
      const obsMs = Date.parse(s.obs_ts_utc);
      if (Number.isFinite(obsMs) && obsMs < staleCutoffMs) {
        s.sun_min = null;
      }
    }
  }

  if (stations.length > 0) {
    GLOBAL_CACHE.set("meteoswiss", "live_stations_v1", stations, 300);
  }
  return stations;
}

function dayOfYearUtc(date) {
  const start = Date.UTC(date.getUTCFullYear(), 0, 0);
  const current = Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate()
  );
  return Math.floor((current - start) / 86400000);
}

export function solarElevationDeg(latDeg, lonDeg, date) {
  const doy = dayOfYearUtc(date);
  const hourUtc =
    date.getUTCHours() +
    date.getUTCMinutes() / 60.0 +
    date.getUTCSeconds() / 3600.0;

  const gamma = ((2.0 * Math.PI) / 365.0) * (doy - 1 + (hourUtc - 12.0) / 24.0);
  const eqtime =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(gamma) -
      0.032077 * Math.sin(gamma) -
      0.014615 * Math.cos(2 * gamma) -
      0.040849 * Math.sin(2 * gamma));
  const decl =
    0.006918 -
    0.399912 * Math.cos(gamma) +
    0.070257 * Math.sin(gamma) -
    0.006758 * Math.cos(2 * gamma) +
    0.000907 * Math.sin(2 * gamma) -
    0.002697 * Math.cos(3 * gamma) +
    0.00148 * Math.sin(3 * gamma);

  const timeOffset = eqtime + 4.0 * lonDeg;
  const tst = hourUtc * 60.0 + timeOffset;
  const haRad = ((tst / 4.0 - 180.0) * Math.PI) / 180.0;
  const latRad = (latDeg * Math.PI) / 180.0;

  let cosZenith =
    Math.sin(latRad) * Math.sin(decl) +
    Math.cos(latRad) * Math.cos(decl) * Math.cos(haRad);
  cosZenith = Math.max(-1.0, Math.min(1.0, cosZenith));
  const zenithDeg = (Math.acos(cosZenith) * 180.0) / Math.PI;
  return 90.0 - zenithDeg;
}

export function zurichDateTimeToUtc(year, month, day, hour = 0, minute = 0) {
  const targetWallMs = Date.UTC(year, month - 1, day, hour, minute, 0);
  const zp1 = zurichParts(new Date(targetWallMs));
  const offset1Ms =
    Date.UTC(zp1.year, zp1.month - 1, zp1.day, zp1.hour, zp1.minute, 0) - targetWallMs;
  const guessUtcMs = targetWallMs - offset1Ms;
  const zp2 = zurichParts(new Date(guessUtcMs));
  const offset2Ms =
    Date.UTC(zp2.year, zp2.month - 1, zp2.day, zp2.hour, zp2.minute, 0) - guessUtcMs;
  return new Date(targetWallMs - offset2Ms);
}

function zurichMidnightDate(nowDate) {
  const zp = zurichParts(nowDate);
  return zurichDateTimeToUtc(zp.year, zp.month, zp.day, 0, 0);
}

export function getSolarStatus(lat = 47.38, lon = 8.54, nowDate = new Date()) {
  const elevNow = solarElevationDeg(lat, lon, nowDate);
  const elev45 = solarElevationDeg(
    lat,
    lon,
    new Date(nowDate.getTime() + 45 * 60000)
  );

  const localMidnight = zurichMidnightDate(nowDate);
  let sunriseDt = null;
  let sunsetDt = null;
  let prevElev = null;

  for (let m = 0; m <= 24 * 60; m += 5) {
    const cand = new Date(localMidnight.getTime() + m * 60000);
    const candElev = solarElevationDeg(lat, lon, cand);
    if (prevElev !== null) {
      if (prevElev < -0.5 && candElev >= -0.5 && sunriseDt === null) {
        sunriseDt = cand;
      }
      if (prevElev >= -0.5 && candElev < -0.5) {
        sunsetDt = cand;
      }
    }
    prevElev = candElev;
  }

  const minutesToSunset = sunsetDt
    ? Math.round((sunsetDt.getTime() - nowDate.getTime()) / 60000)
    : 0;

  let nextSunrise = sunriseDt;
  if (sunriseDt && nowDate > sunriseDt && (elevNow < -1.0 || minutesToSunset < 25)) {
    const tomorrowMidnight = new Date(localMidnight.getTime() + 86400000);
    let prevE = null;
    for (let m = 4 * 60; m < 11 * 60; m += 5) {
      const cand = new Date(tomorrowMidnight.getTime() + m * 60000);
      const candE = solarElevationDeg(lat, lon, cand);
      if (prevE !== null && prevE < -0.5 && candE >= -0.5) {
        nextSunrise = cand;
        break;
      }
      prevE = candE;
    }
  }

  const isNight = elevNow < -1.0;
  const tooCloseToSunset = !isNight && minutesToSunset < 25;
  const nextDayIsToday = Boolean(isNight && sunriseDt && nowDate < sunriseDt);

  return {
    elevation_deg: Math.round(elevNow * 10) / 10,
    elevation_45m_deg: Math.round(elev45 * 10) / 10,
    is_night: isNight,
    too_close_to_sunset: tooCloseToSunset,
    minutes_to_sunset: minutesToSunset,
    sunset_local: sunsetDt ? formatZurichHHMM(sunsetDt) : "",
    sunrise_local: nextSunrise ? formatZurichHHMM(nextSunrise) : "",
    sunset_epoch: sunsetDt ? Math.round(sunsetDt.getTime() / 1000) : null,
    next_sunrise_epoch: nextSunrise ? Math.round(nextSunrise.getTime() / 1000) : null,
    next_day_is_today: nextDayIsToday,
  };
}

const ZURICH_DAY_LABEL_FMT = new Intl.DateTimeFormat("de-CH", {
  timeZone: "Europe/Zurich",
  weekday: "short",
  day: "2-digit",
  month: "2-digit",
});

export function getNextDayDepartureInfo(
  lat = 47.38,
  lon = 8.54,
  departureHour = 9,
  nowDate = new Date()
) {
  const solar = getSolarStatus(lat, lon, nowDate);
  const zp = zurichParts(nowDate);
  const addDays = solar.next_day_is_today ? 0 : 1;
  const targetCal = new Date(Date.UTC(zp.year, zp.month - 1, zp.day + addDays));
  const year = targetCal.getUTCFullYear();
  const month = targetCal.getUTCMonth() + 1;
  const day = targetCal.getUTCDate();
  const date = zurichDateTimeToUtc(year, month, day, departureHour, 0);
  const ymd = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

  const parts = {};
  for (const p of ZURICH_DAY_LABEL_FMT.formatToParts(date)) {
    if (p.type !== "literal") parts[p.type] = p.value;
  }
  const weekday = (parts.weekday || "").replace(/\.$/, "");
  const dd = parts.day || String(day).padStart(2, "0");
  const mm = parts.month || String(month).padStart(2, "0");
  const label = weekday ? `${weekday}, ${dd}.${mm}.` : `${dd}.${mm}.`;

  return {
    date,
    epoch: Math.round(date.getTime() / 1000),
    ymd,
    label,
    is_today: solar.next_day_is_today,
    departure_hour: departureHour,
    departure_local: `${String(departureHour).padStart(2, "0")}:00`,
  };
}

export function estimateFogCeiling(stations) {
  const north = stations.filter(
    (s) => s.lat >= 46.85 && s.sun_min !== null && s.sun_min !== undefined
  );
  const foggyLow = north.filter(
    (s) =>
      s.sun_min <= 1.0 &&
      (s.humidity_pct === null || s.humidity_pct === undefined || s.humidity_pct >= 80.0) &&
      (s.precip_mm === null || s.precip_mm === undefined || s.precip_mm < 0.2)
  );
  const sunnyHigh = north.filter((s) => s.sun_min >= 5.0);

  if (foggyLow.length < 3 || sunnyHigh.length < 2) {
    return {
      detected: false,
      ceiling_m: null,
      foggy_count: foggyLow.length,
      sunny_high_count: sunnyHigh.length,
    };
  }

  const sunnyElevs = sunnyHigh.map((s) => s.elevation_m).sort((a, b) => a - b);
  const minSunnyElev = sunnyElevs[0];
  const foggyBelowSunny = foggyLow
    .filter((s) => s.elevation_m < minSunnyElev + 100)
    .map((s) => s.elevation_m);

  if (!foggyBelowSunny.length || minSunnyElev < 550) {
    return {
      detected: false,
      ceiling_m: null,
      foggy_count: foggyLow.length,
      sunny_high_count: sunnyHigh.length,
    };
  }

  const maxFoggyElev = Math.max(...foggyBelowSunny);
  if (minSunnyElev <= maxFoggyElev - 150) {
    return {
      detected: false,
      ceiling_m: null,
      foggy_count: foggyLow.length,
      sunny_high_count: sunnyHigh.length,
    };
  }

  const rawCeiling = (maxFoggyElev + minSunnyElev) * 0.5;
  const ceilingM = Math.round(rawCeiling / 50.0) * 50;
  return {
    detected: true,
    ceiling_m: ceilingM,
    foggy_count: foggyLow.length,
    sunny_high_count: sunnyHigh.length,
  };
}

export function applyFogSimulation(stations, ceilingM = 820.0) {
  return stations.map((orig) => {
    const stn = { ...orig };
    const elev = stn.elevation_m;
    if (stn.lat >= 46.75) {
      if (elev < ceilingM) {
        stn.sun_min = 0.0;
        stn.radiation_wm2 = 18.0;
        stn.humidity_pct = 96.0;
        stn.temp_c = 2.1;
        stn.precip_mm = 0.0;
      } else {
        stn.sun_min = elev >= 1000 ? 10.0 : 9.0;
        stn.radiation_wm2 = 245.0;
        stn.humidity_pct = 46.0;
        stn.temp_c = Math.round((7.5 - Math.max(0.0, elev - 900.0) * 0.004) * 10) / 10;
        stn.precip_mm = 0.0;
      }
    } else {
      stn.sun_min = 10.0;
      stn.radiation_wm2 = 260.0;
      stn.humidity_pct = 42.0;
      stn.temp_c = 10.5;
      stn.precip_mm = 0.0;
    }
    return stn;
  });
}

const OPEN_METEO_BASE = "https://api.open-meteo.com/v1/forecast";

function parseUtcHourEpoch(isoStr) {
  const s = String(isoStr || "").trim();
  if (!s) return 0;
  const normalized = /(?:Z|[+-]\d{2}:?\d{2})$/.test(s) ? s : `${s}Z`;
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? 0 : Math.round(ms / 1000);
}

function parseOpenMeteoItem(item) {
  const h = (item && item.hourly) || {};
  const rawTimes = h.time || [];
  const rawSun = h.sunshine_duration || [];
  const rawCloud = h.cloud_cover || [];
  const rawPrecip = h.precipitation || [];
  const rawTemp = h.temperature_2m || [];

  if (!rawTimes.length) return null;

  const times_epoch = [];
  const sun_min_h = [];
  const cloud_pct = [];
  const precip_mm = [];
  const temp_c = [];

  for (let i = 0; i < rawTimes.length; i++) {
    const ep = parseUtcHourEpoch(rawTimes[i]);
    if (!ep) continue;
    times_epoch.push(ep);
    sun_min_h.push(Math.max(0, Math.min(60, Math.round((Number(rawSun[i]) || 0) / 60))));
    cloud_pct.push(Math.max(0, Math.min(100, Math.round(Number(rawCloud[i]) || 0))));
    precip_mm.push(Math.round((Number(rawPrecip[i]) || 0) * 10) / 10);
    const tVal = parseFloatOrNull(rawTemp[i]);
    temp_c.push(tVal !== null ? Math.round(tVal * 10) / 10 : null);
  }

  const elev = parseFloatOrNull(item && item.elevation);
  return times_epoch.length
    ? {
        times_epoch,
        sun_min_h,
        cloud_pct,
        precip_mm,
        temp_c,
        elevation_m: elev !== null ? Math.round(elev) : null,
      }
    : null;
}

export async function fetchIconChForecastBatch(points, { forecastHours = 10 } = {}) {
  if (!points || !points.length) return [];

  const results = new Array(points.length).fill(null);
  const uncachedIndices = [];
  const uncachedKeys = [];

  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const key = `v3:${Number(p.lat).toFixed(3)},${Number(p.lon).toFixed(3)}:h${forecastHours}`;
    const cached = GLOBAL_CACHE.get("icon_ch", key, 1800);
    if (cached !== null) {
      results[i] = cached;
    } else {
      uncachedIndices.push(i);
      uncachedKeys.push(key);
    }
  }

  if (!uncachedIndices.length) return results;

  try {
    const lats = uncachedIndices.map((i) => Number(points[i].lat).toFixed(4)).join(",");
    const lons = uncachedIndices.map((i) => Number(points[i].lon).toFixed(4)).join(",");
    const url =
      `${OPEN_METEO_BASE}?latitude=${lats}&longitude=${lons}` +
      `&hourly=sunshine_duration,cloud_cover,precipitation,temperature_2m` +
      `&models=meteoswiss_icon_seamless&forecast_hours=${forecastHours}&timezone=UTC`;

    const resp = await fetchWithTimeout(url, forecastHours > 10 ? 15000 : 8000);
    const data = await resp.json();
    const list = Array.isArray(data) ? data : [data];

    for (let j = 0; j < uncachedIndices.length; j++) {
      const idx = uncachedIndices[j];
      const parsed = parseOpenMeteoItem(list[j]);
      results[idx] = parsed;
      if (parsed) {
        GLOBAL_CACHE.set("icon_ch", uncachedKeys[j], parsed, 1800);
      }
    }
  } catch {
    // Degrade gracefully; live SwissMetNet observations still work
  }

  return results;
}

export function evaluateArrivalForecast(forecast, arrivalEpochSec, options = {}) {
  if (!forecast || !forecast.times_epoch || !forecast.times_epoch.length) {
    return null;
  }

  const { sunsetEpochSec = null } = options || {};
  const hasSunset = Number.isFinite(sunsetEpochSec);
  const { times_epoch, sun_min_h, cloud_pct, precip_mm } = forecast;

  const bucketAvailSec = (t) =>
    hasSunset ? Math.max(0, Math.min(3600, sunsetEpochSec - (t - 3600))) : 3600;

  let indices = [];
  for (let i = 0; i < times_epoch.length; i++) {
    const t = times_epoch[i];
    if (t >= arrivalEpochSec && t <= arrivalEpochSec + 7200) {
      if (hasSunset && bucketAvailSec(t) < 900) continue;
      indices.push(i);
      if (indices.length >= 2) break;
    }
  }

  if (!indices.length && hasSunset) {
    let latestDayIdx = -1;
    for (let i = 0; i < times_epoch.length; i++) {
      if (bucketAvailSec(times_epoch[i]) >= 900 && times_epoch[i] <= arrivalEpochSec + 7200) {
        latestDayIdx = i;
      }
    }
    if (latestDayIdx >= 0) {
      indices = [latestDayIdx];
    }
  }

  if (!indices.length) {
    let bestIdx = times_epoch.length - 1;
    let bestDiff = Infinity;
    for (let i = 0; i < times_epoch.length; i++) {
      const diff = times_epoch[i] - arrivalEpochSec;
      if (diff >= 0 && diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    indices = [bestIdx];
  }

  const effectiveSun = (idx) => {
    const raw = sun_min_h[idx] ?? 0;
    if (!hasSunset) return raw;
    const avail = bucketAvailSec(times_epoch[idx]);
    if (avail >= 900 && avail < 3600) {
      return Math.min(60, Math.round(raw * (3600 / avail)));
    }
    return raw;
  };

  const avgSun = Math.round(
    indices.reduce((acc, idx) => acc + effectiveSun(idx), 0) / indices.length
  );
  const sunPct = Math.round((avgSun / 60) * 100);
  const avgCloud = Math.round(
    indices.reduce((acc, idx) => acc + (cloud_pct[idx] ?? 0), 0) / indices.length
  );
  const maxPrecip = Math.max(...indices.map((idx) => precip_mm[idx] ?? 0));
  const rawTemps = Array.isArray(forecast.temp_c)
    ? indices
        .map((idx) => forecast.temp_c[idx])
        .filter((v) => v !== null && v !== undefined && Number.isFinite(v))
    : [];
  const avgTemp = rawTemps.length
    ? Math.round((rawTemps.reduce((a, b) => a + b, 0) / rawTemps.length) * 10) / 10
    : null;

  let trend = "sunny";
  let label = "Blibt sunnig";
  if (avgSun < 15 || maxPrecip >= 0.3) {
    trend = "fading";
    label = "Zieht bis Akunft zue";
  } else if (avgSun < 35) {
    trend = "partly";
    label = "Wechselhaft bi Akunft";
  }

  return {
    sun_min_h: avgSun,
    sun_pct: sunPct,
    cloud_pct: avgCloud,
    precip_mm: Math.round(maxPrecip * 10) / 10,
    temp_c: avgTemp,
    trend,
    label,
  };
}

export function findOriginClearingTime(forecast, refEpochSec, options = {}) {
  if (!forecast || !forecast.times_epoch || !forecast.times_epoch.length) {
    return null;
  }

  const {
    maxEpochSec = null,
    minSunMinH = 35,
    maxPrecipMm = 0.2,
    liveSunMin = null,
    fogDetected = false,
    solarElevationDegVal = null,
  } = options;

  const { times_epoch, sun_min_h, precip_mm, temp_c } = forecast;

  // Guard against stubborn Hochnebel where ICON-CH thinks it is already sunny
  // at high sun elevation, while live observations still read near 0/10.
  if (
    liveSunMin !== null &&
    liveSunMin < 2.0 &&
    fogDetected &&
    (solarElevationDegVal === null || solarElevationDegVal >= 10.0)
  ) {
    let latestPastIdx = -1;
    for (let i = 0; i < times_epoch.length; i++) {
      if (times_epoch[i] <= refEpochSec) {
        latestPastIdx = i;
      } else {
        break;
      }
    }
    if (
      latestPastIdx >= 0 &&
      (sun_min_h[latestPastIdx] ?? 0) >= minSunMinH &&
      (precip_mm[latestPastIdx] ?? 0) < maxPrecipMm
    ) {
      return null;
    }
  }

  for (let i = 0; i < times_epoch.length; i++) {
    const t = times_epoch[i];
    if (t <= refEpochSec) continue;
    if (maxEpochSec !== null && t > maxEpochSec) break;

    const sun = sun_min_h[i] ?? 0;
    const precip = precip_mm[i] ?? 0;
    if (sun >= minSunMinH && precip < maxPrecipMm) {
      if (
        i + 1 < times_epoch.length &&
        (maxEpochSec === null || times_epoch[i + 1] <= maxEpochSec)
      ) {
        const nextSun = sun_min_h[i + 1] ?? 0;
        const nextPrecip = precip_mm[i + 1] ?? 0;
        if (nextPrecip >= 0.3 || nextSun < 25) continue;
      }

      return {
        epoch: t,
        local_time: formatZurichHHMM(new Date(t * 1000)),
        minutes_from_ref: Math.max(1, Math.round((t - refEpochSec) / 60)),
        sun_min_h: sun,
        sun_pct: Math.round((sun / 60) * 100),
        temp_c: Array.isArray(temp_c) ? temp_c[i] ?? null : null,
      };
    }
  }

  return null;
}

const METEOSWISS_FORECAST_BASE =
  "https://www.meteoschweiz.admin.ch/lokalprognose";

const METEOSWISS_EXONYMS = {
  "genève": "genf",
  "neuchâtel": "neuenburg",
  fribourg: "freiburg",
  sierre: "siders",
  "delémont": "delsberg",
  porrentruy: "pruntrut",
};

export function buildMeteoSwissLink(path = null) {
  if (!path) return `${METEOSWISS_FORECAST_BASE}.html`;
  const clean = String(path)
    .trim()
    .replace(/^\/+/, "")
    .replace(/\.html$/i, "");
  return clean
    ? `${METEOSWISS_FORECAST_BASE}/${clean}.html`
    : `${METEOSWISS_FORECAST_BASE}.html`;
}

export function slugifyMeteoPlace(name) {
  if (!name) return "";
  const trimmed = String(name).trim();
  const lower = trimmed.toLowerCase();
  const mapped = METEOSWISS_EXONYMS[lower] || lower;
  const keepTrailingDash = trimmed.endsWith(")");
  let slug = mapped
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "");
  if (!keepTrailingDash) {
    slug = slug.replace(/-+$/, "");
  }
  return /[a-z0-9]/.test(slug) ? slug : "";
}

export async function lookupMeteoSwissLinkForCoords(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return buildMeteoSwissLink(null);
  }
  const key = `${Number(lat).toFixed(3)}_${Number(lon).toFixed(3)}`;
  const cached = GLOBAL_CACHE.get("meteoswiss_link", key, 86400 * 14);
  if (cached) return cached;

  try {
    const url =
      "https://api3.geo.admin.ch/rest/services/api/MapServer/identify" +
      `?geometry=${encodeURIComponent(`${lon},${lat}`)}` +
      "&geometryType=esriGeometryPoint&sr=4326" +
      "&layers=all:ch.swisstopo-vd.ortschaftenverzeichnis_plz" +
      "&tolerance=0&returnGeometry=false";
    const resp = await fetchWithTimeout(url, 5000);
    const data = await resp.json();
    const attrs =
      data &&
      Array.isArray(data.results) &&
      data.results[0] &&
      data.results[0].attributes;
    const plz = attrs && attrs.plz ? String(attrs.plz).trim() : "";
    const slug = attrs && attrs.langtext ? slugifyMeteoPlace(attrs.langtext) : "";
    if (/^\d{4}$/.test(plz) && slug) {
      const link = buildMeteoSwissLink(`${slug}/${plz}`);
      GLOBAL_CACHE.set("meteoswiss_link", key, link, 86400 * 14);
      return link;
    }
  } catch {
    // Fall back to main Lokalprognose page without caching errors
  }

  return buildMeteoSwissLink(null);
}

export function wgs84ToLv95(lat, lon) {
  const phi = (lat * 3600 - 169028.66) / 10000;
  const lam = (lon * 3600 - 26782.5) / 10000;
  const easting =
    2600072.37 +
    211455.93 * lam -
    10938.51 * lam * phi -
    0.36 * lam * phi * phi -
    44.54 * lam * lam * lam;
  const northing =
    1200147.07 +
    308807.95 * phi +
    3745.25 * lam * lam +
    76.63 * phi * phi -
    194.56 * lam * lam * phi +
    119.79 * phi * phi * phi;
  return { easting, northing };
}

export async function fetchElevation(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < 45.7 || lat > 47.9 || lon < 5.8 || lon > 10.6) return null;

  const key = `${Number(lat).toFixed(3)},${Number(lon).toFixed(3)}`;
  const cached = GLOBAL_CACHE.get("elevation", key, 86400 * 30);
  if (cached !== null) return cached;

  try {
    const { easting, northing } = wgs84ToLv95(lat, lon);
    const url =
      `https://api3.geo.admin.ch/rest/services/height?easting=${easting.toFixed(1)}` +
      `&northing=${northing.toFixed(1)}&sr=2056`;
    const resp = await fetchWithTimeout(url, 5000);
    const data = await resp.json();
    const h = parseFloatOrNull(data && data.height);
    if (h !== null) {
      const rounded = Math.round(h);
      GLOBAL_CACHE.set("elevation", key, rounded, 86400 * 30);
      return rounded;
    }
  } catch {
    // Degrade gracefully when height service is unavailable
  }
  return null;
}

