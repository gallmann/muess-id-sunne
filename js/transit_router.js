/**
 * Unified Swiss geocoder (Swisstopo + OpenDataCH) and live door-to-door ÖV router
 * (MOTIS / Transitous + OpenDataCH fallback) running directly in the browser.
 */

import { GLOBAL_CACHE } from "./cache.js";

const MOTIS_MIRRORS = [
  "https://api.transitous.org",
  "https://europe.motis-project.de",
];
const OPENDATA_CH_BASE = "https://transport.opendata.ch";
const SWISSTOPO_SEARCH_URL = "https://api3.geo.admin.ch/rest/services/api/SearchServer";

const LATLNG_RE = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/;
const HTML_TAG_RE = /<[^>]+>/g;

const ZURICH_HHMM_FMT = new Intl.DateTimeFormat("de-CH", {
  timeZone: "Europe/Zurich",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const ZURICH_DATE_FMT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Zurich",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const SWISS_ALIASES = {
  zurich: ["Zürich HB", 47.37785, 8.54035, "Bahnhof"],
  zürich: ["Zürich HB", 47.37785, 8.54035, "Bahnhof"],
  "zurich hb": ["Zürich HB", 47.37785, 8.54035, "Bahnhof"],
  "zürich hb": ["Zürich HB", 47.37785, 8.54035, "Bahnhof"],
  "zürich oerlikon": ["Zürich Oerlikon", 47.41153, 8.54412, "Bahnhof"],
  "zurich oerlikon": ["Zürich Oerlikon", 47.41153, 8.54412, "Bahnhof"],
  oerlikon: ["Zürich Oerlikon", 47.41153, 8.54412, "Bahnhof"],
  "zürich stadelhofen": ["Zürich Stadelhofen", 47.36661, 8.54849, "Bahnhof"],
  stadelhofen: ["Zürich Stadelhofen", 47.36661, 8.54849, "Bahnhof"],
  "zürich hardbrücke": ["Zürich Hardbrücke", 47.38519, 8.51769, "Bahnhof"],
  hardbrücke: ["Zürich Hardbrücke", 47.38519, 8.51769, "Bahnhof"],
  "zürich altstetten": ["Zürich Altstetten", 47.39148, 8.48894, "Bahnhof"],
  altstetten: ["Zürich Altstetten", 47.39148, 8.48894, "Bahnhof"],
  schaffhausen: ["Schaffhausen", 47.69835, 8.63275, "Bahnhof"],
  "schaffhausen bahnhof": ["Schaffhausen", 47.69835, 8.63275, "Bahnhof"],
  neuhausen: ["Neuhausen", 47.68344, 8.61306, "Bahnhof"],
  winterthur: ["Winterthur", 47.50034, 8.72382, "Bahnhof"],
  "winterthur hb": ["Winterthur", 47.50034, 8.72382, "Bahnhof"],
  bülach: ["Bülach", 47.52431, 8.53723, "Bahnhof"],
  buelach: ["Bülach", 47.52431, 8.53723, "Bahnhof"],
  kloten: ["Kloten", 47.44853, 8.58333, "Bahnhof"],
  uster: ["Uster", 47.35022, 8.71802, "Bahnhof"],
  wetzikon: ["Wetzikon", 47.31932, 8.79355, "Bahnhof"],
  zug: ["Zug", 47.17362, 8.51529, "Bahnhof"],
  baden: ["Baden", 47.47642, 8.30769, "Bahnhof"],
  frauenfeld: ["Frauenfeld", 47.55825, 8.89652, "Bahnhof"],
  thalwil: ["Thalwil", 47.29596, 8.56422, "Bahnhof"],
};

export function distKm(a, b) {
  const meanLatRad = (((a[0] + b[0]) * 0.5) * Math.PI) / 180.0;
  const dLat = (b[0] - a[0]) * 111.32;
  const dLng = (b[1] - a[1]) * 111.32 * Math.cos(meanLatRad);
  return Math.hypot(dLat, dLng);
}

export function decodePolyline(encoded, precision = 7) {
  if (!encoded) return [];
  const factor = 10.0 ** precision;
  let index = 0;
  let lat = 0;
  let lng = 0;
  const coordinates = [];
  const length = encoded.length;

  while (index < length) {
    let shift = 0;
    let result = 0;
    while (true) {
      const b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
      if (b < 0x20) break;
    }
    const dlat = result & 1 ? ~(result >> 1) : result >> 1;
    lat += dlat;

    shift = 0;
    result = 0;
    while (true) {
      const b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
      if (b < 0x20) break;
    }
    const dlng = result & 1 ? ~(result >> 1) : result >> 1;
    lng += dlng;

    coordinates.push([
      Math.round((lat / factor) * 1e5) / 1e5,
      Math.round((lng / factor) * 1e5) / 1e5,
    ]);
  }
  return coordinates;
}

export function rdpSimplify(points, epsilon = 0.00025) {
  if (points.length <= 2) {
    return points.map((p) => [
      Math.round(p[0] * 1e5) / 1e5,
      Math.round(p[1] * 1e5) / 1e5,
    ]);
  }
  const [x1, y1] = points[0];
  const [x2, y2] = points[points.length - 1];
  const dx = x2 - x1;
  const dy = y2 - y1;
  const denom = Math.hypot(dx, dy);

  let maxD = -1.0;
  let idx = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const [px, py] = points[i];
    const d =
      denom === 0
        ? Math.hypot(px - x1, py - y1)
        : Math.abs(dy * px - dx * py + x2 * y1 - y2 * x1) / denom;
    if (d > maxD) {
      maxD = d;
      idx = i;
    }
  }

  if (maxD > epsilon) {
    const left = rdpSimplify(points.slice(0, idx + 1), epsilon);
    const right = rdpSimplify(points.slice(idx), epsilon);
    return left.slice(0, -1).concat(right);
  }
  return [
    [Math.round(x1 * 1e5) / 1e5, Math.round(y1 * 1e5) / 1e5],
    [Math.round(x2 * 1e5) / 1e5, Math.round(y2 * 1e5) / 1e5],
  ];
}

export function fmtDuration(seconds) {
  const mins = Math.max(1, Math.round(seconds / 60.0));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return `${m} Min`;
  if (m === 0) return `${h}h`;
  return `${h}h ${String(m).padStart(2, "0")}m`;
}

export function isoToLocalHHMM(isoStr) {
  if (!isoStr) return "";
  const ts = Date.parse(isoStr);
  if (Number.isNaN(ts)) {
    return isoStr.length >= 16 ? isoStr.slice(11, 16) : isoStr;
  }
  return ZURICH_HHMM_FMT.format(new Date(ts));
}

export function isoToLocalDate(isoStr) {
  if (!isoStr) return "";
  const ts = Date.parse(isoStr);
  if (Number.isNaN(ts)) {
    return /^\d{4}-\d{2}-\d{2}/.test(isoStr) ? isoStr.slice(0, 10) : "";
  }
  return ZURICH_DATE_FMT.format(new Date(ts));
}

export function isoToEpoch(isoStr) {
  if (!isoStr) return 0;
  const ts = Date.parse(isoStr);
  return Number.isNaN(ts) ? 0 : ts / 1000.0;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const CIRCUIT_FAILURE_THRESHOLD = 2;
const CIRCUIT_OPEN_MS = 60000;
const _motisMirrorHealth = new Map();

export function resetMotisCircuitBreaker() {
  _motisMirrorHealth.clear();
}

export function _recordMotisMirrorOutcome(mirror, ok, nowMs = Date.now()) {
  if (!mirror) return;
  if (ok) {
    _motisMirrorHealth.set(mirror, { failures: 0, openUntil: 0 });
    return;
  }
  const prev = _motisMirrorHealth.get(mirror) || { failures: 0, openUntil: 0 };
  const failures = prev.failures + 1;
  const openUntil =
    failures >= CIRCUIT_FAILURE_THRESHOLD ? nowMs + CIRCUIT_OPEN_MS : prev.openUntil;
  _motisMirrorHealth.set(mirror, { failures, openUntil });
}

export function _getMotisMirrorOrder(requestedUrl, nowMs = Date.now()) {
  const matched = MOTIS_MIRRORS.find((m) => requestedUrl.startsWith(m)) || null;
  if (!matched) {
    return [{ url: requestedUrl, mirror: null }];
  }
  const ordered = [matched, ...MOTIS_MIRRORS.filter((m) => m !== matched)];
  const healthy = ordered.filter((m) => {
    const st = _motisMirrorHealth.get(m);
    return !st || st.openUntil <= nowMs;
  });
  let selected;
  if (healthy.length) {
    selected = healthy;
  } else {
    selected = [...ordered]
      .sort((a, b) => {
        const ta = (_motisMirrorHealth.get(a) || {}).openUntil || 0;
        const tb = (_motisMirrorHealth.get(b) || {}).openUntil || 0;
        return ta - tb;
      })
      .slice(0, 1);
  }
  return selected.map((m) => ({
    url: requestedUrl.replace(matched, m),
    mirror: m,
  }));
}

async function httpGetJson(url, timeoutMs = 8000) {
  const attempts = _getMotisMirrorOrder(url);

  let lastErr = null;
  for (let i = 0; i < attempts.length; i++) {
    const { url: targetUrl, mirror } = attempts[i];
    if (i > 0) await sleep(200);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      // Plain GET with no custom headers to avoid CORS preflight
      const resp = await fetch(targetUrl, { signal: ctrl.signal });
      if (!resp.ok) {
        lastErr = new Error(`HTTP ${resp.status}`);
        if (resp.status === 403 || resp.status === 429 || resp.status >= 500) {
          _recordMotisMirrorOutcome(mirror, false);
          continue;
        }
        throw lastErr;
      }
      const data = await resp.json();
      _recordMotisMirrorOutcome(mirror, true);
      return data;
    } catch (err) {
      lastErr = err;
      if (mirror) {
        const isHttp4xxNonRetry =
          err instanceof Error &&
          /^HTTP 4\d\d$/.test(err.message) &&
          err.message !== "HTTP 403" &&
          err.message !== "HTTP 429";
        if (!isHttp4xxNonRetry) {
          _recordMotisMirrorOutcome(mirror, false);
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error(`Failed to fetch ${url}`);
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function cleanSwisstopoLabel(rawLabel) {
  const noTags = String(rawLabel || "").replace(HTML_TAG_RE, "");
  return decodeHtmlEntities(noTags.replace(/\s+/g, " ")).trim();
}

async function fetchOpendataStations(query, limit) {
  try {
    const enc = encodeURIComponent(query);
    const data = await httpGetJson(
      `${OPENDATA_CH_BASE}/v1/locations?query=${enc}&type=station`,
      5000
    );
    const out = [];
    for (const st of (data.stations || []).slice(0, limit)) {
      const coord = st.coordinate || {};
      const name = String(st.name || "").trim();
      if (coord.x && coord.y && name) {
        out.push({
          name,
          lat: Math.round(Number(coord.x) * 1e5) / 1e5,
          lon: Math.round(Number(coord.y) * 1e5) / 1e5,
          area: "ÖV-Haltestell",
          kind: "station",
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

async function fetchSwisstopoAddresses(query, limit) {
  try {
    const params = new URLSearchParams({
      searchText: query,
      type: "locations",
      limit: String(limit),
      sr: "4326",
    });
    const data = await httpGetJson(`${SWISSTOPO_SEARCH_URL}?${params}`, 5000);
    const out = [];
    for (const item of (data.results || []).slice(0, limit)) {
      const attrs = item.attrs || {};
      const lat = attrs.lat;
      const lon = attrs.lon;
      const label = cleanSwisstopoLabel(attrs.label);
      if (label && lat !== undefined && lat !== null && lon !== undefined && lon !== null) {
        const originType = String(attrs.origin || "");
        const area = originType === "address" || originType === "building" ? "Adrässe" : "Ort";
        out.push({
          name: label,
          lat: Math.round(Number(lat) * 1e5) / 1e5,
          lon: Math.round(Number(lon) * 1e5) / 1e5,
          area,
          kind: "address",
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function geocodeSuggestions(query, limit = 7) {
  const q = String(query || "").trim();
  if (!q) return [];

  const m = LATLNG_RE.exec(q);
  if (m) {
    const lat = Number(m[1]);
    const lon = Number(m[2]);
    return [
      {
        name: `${lat.toFixed(4)}, ${lon.toFixed(4)}`,
        lat,
        lon,
        area: "Koordinate",
        kind: "coords",
      },
    ];
  }

  const cacheKey = `suggest_v2:${q.toLowerCase()}:${limit}`;
  const cached = GLOBAL_CACHE.get("geocode", cacheKey, 86400 * 14);
  if (cached) return cached;

  const results = [];
  const qLow = q.toLowerCase();
  for (const [aliasK, [aliasName, alat, alon, area]] of Object.entries(SWISS_ALIASES)) {
    if (qLow === aliasK || aliasName.toLowerCase().startsWith(qLow)) {
      if (!results.some((r) => r.name.toLowerCase() === aliasName.toLowerCase())) {
        results.push({ name: aliasName, lat: alat, lon: alon, area, kind: "station" });
      }
    }
  }

  const [stations, addresses] = await Promise.all([
    fetchOpendataStations(q, limit),
    fetchSwisstopoAddresses(q, limit),
  ]);

  const hasDigit = /\d/.test(q);
  const ordered = hasDigit
    ? addresses.concat(stations)
    : stations.slice(0, 4).concat(addresses, stations.slice(4));

  for (const item of ordered) {
    const nameLow = item.name.toLowerCase();
    if (results.some((r) => r.name.toLowerCase() === nameLow)) continue;
    results.push(item);
  }

  const out = results.slice(0, limit);
  if (out.length) {
    GLOBAL_CACHE.set("geocode", cacheKey, out, 86400 * 14);
  }
  return out;
}

export async function reverseGeocode(lat, lon) {
  const cacheKey = `rev:${lat.toFixed(4)},${lon.toFixed(4)}`;
  const cached = GLOBAL_CACHE.get("geocode", cacheKey, 86400 * 14);
  if (cached) return cached;

  const fallback = {
    name: `${lat.toFixed(4)}, ${lon.toFixed(4)}`,
    station_name: `${lat.toFixed(4)}, ${lon.toFixed(4)}`,
    distance_m: null,
    lat,
    lon,
  };
  try {
    const data = await httpGetJson(
      `${OPENDATA_CH_BASE}/v1/locations?x=${lat.toFixed(6)}&y=${lon.toFixed(6)}&type=station`,
      5000
    );
    for (const st of data.stations || []) {
      const name = String(st.name || "").trim();
      if (!name) continue;
      const coord = st.coordinate || {};
      const stLat = coord.x ? Number(coord.x) : lat;
      const stLon = coord.y ? Number(coord.y) : lon;
      const distVal = st.distance;
      const distM =
        distVal !== null && distVal !== undefined
          ? Number(distVal)
          : Math.round(distKm([lat, lon], [stLat, stLon]) * 1000.0);
      const res = {
        name: distM > 120 ? `Bi ${name}` : name,
        station_name: name,
        distance_m: Math.round(distM),
        lat: stLat,
        lon: stLon,
      };
      GLOBAL_CACHE.set("geocode", cacheKey, res, 86400 * 14);
      return res;
    }
  } catch {
    // Fall back cleanly
  }
  return fallback;
}

export function buildSbbLink(fromName, toName, dateYmd = "", timeHHMM = "") {
  const params = new URLSearchParams({ von: fromName, nach: toName });
  if (dateYmd) params.set("datum", dateYmd);
  if (timeHHMM) params.set("zeit", timeHHMM);
  params.set("an", "false");
  return `https://www.sbb.ch/de?${params}`;
}

export function buildSbbAppLink(fromName, toName, dateYmd = "", timeHHMM = "") {
  const params = new URLSearchParams({ from: fromName, to: toName });
  if (dateYmd) params.set("date", dateYmd);
  if (timeHHMM) params.set("time", timeHHMM);
  return `https://a.sbbmobile.ch/timetable?${params}`;
}

const SWISS_ACRONYM_STOPS = new Set(["EPFL", "CERN", "ETH", "EMPA", "PSI", "FHNW", "HSR"]);

export function isForeignOrAllCapsStop(name, stopId = "") {
  const s = String(name || "").trim();
  if (!s) return false;
  const id = String(stopId || "").trim().toLowerCase();
  if (/^(it|de|fr|at|eu)-/.test(id)) return true;
  if (SWISS_ACRONYM_STOPS.has(s)) return false;
  return /[A-Z]{3}/.test(s) && s === s.toUpperCase();
}

export function classifyProductKind(mode, route) {
  if (mode === "WALK") return "walk";
  const r = String(route || "").trim().toUpperCase();
  if (["AREAL_LIFT", "AERIAL_LIFT", "FUNICULAR", "CABLE_CAR", "GONDOLA"].includes(mode)) {
    return "cable";
  }
  if (mode === "FERRY") return "ferry";
  if (mode === "TRAM") return "tram";
  if (mode === "BUS" || mode === "COACH") return "bus";
  if (
    /^(IC|IR|RE|EC|ICE|TGV|RJX|PE|ECN|NJ)\b/.test(r) ||
    /^(IC|IR|RE|EC|ICE|TGV|RJX|PE)\d/.test(r) ||
    ["HIGHSPEED_RAIL", "LONG_DISTANCE", "NIGHT_RAIL"].includes(mode)
  ) {
    return "long_distance";
  }
  if (
    /^[SR]\d+/.test(r) ||
    ["REGIONAL_RAIL", "REGIONAL_FAST_RAIL", "RAIL", "METRO", "SUBWAY"].includes(mode)
  ) {
    return "sbahn";
  }
  return "sbahn";
}

function finalizeItinerary({ startIso, endIso, durS, legs, source }) {
  const walkS = legs
    .filter((l) => l.mode === "WALK")
    .reduce((acc, l) => acc + l.duration_s, 0);
  const transitIndices = [];
  legs.forEach((l, i) => {
    if (l.mode !== "WALK") transitIndices.push(i);
  });
  const transitLegs = transitIndices.map((i) => legs[i]);

  const firstTIdx = transitIndices.length ? transitIndices[0] : -1;
  const lastTIdx = transitIndices.length ? transitIndices[transitIndices.length - 1] : -1;

  legs.forEach((l, i) => {
    l.is_transfer = Boolean(
      l.mode === "WALK" && firstTIdx !== -1 && i > firstTIdx && i < lastTIdx
    );
    if (!l.product_kind) {
      l.product_kind = classifyProductKind(l.mode, l.route || "");
    }
    if (l.headsign === undefined) l.headsign = "";
    if (l.from_track === undefined) l.from_track = "";
    if (l.to_track === undefined) l.to_track = "";
    if (l.distance_m === undefined) l.distance_m = null;
  });

  const preWalkMin =
    legs.length &&
    legs[0].mode === "WALK" &&
    !legs[0].is_transfer &&
    legs[0].duration_s >= 60 &&
    transitLegs.length
      ? Math.max(1, Math.round(legs[0].duration_s / 60.0))
      : 0;

  const lastLeg = legs[legs.length - 1];
  const postWalkMin =
    legs.length &&
    lastLeg.mode === "WALK" &&
    !lastLeg.is_transfer &&
    lastLeg.duration_s >= 60 &&
    transitLegs.length
      ? Math.max(1, Math.round(lastLeg.duration_s / 60.0))
      : 0;

  let firstTransit = null;
  if (transitLegs.length) {
    const ft = transitLegs[0];
    firstTransit = {
      route: ft.route || ft.mode.replace(/_/g, " "),
      product_kind: ft.product_kind,
      mode: ft.mode,
      from: ft.from,
      from_lat: ft.from_lat ?? null,
      from_lon: ft.from_lon ?? null,
      from_stop_id: ft.from_stop_id || "",
      from_track: ft.from_track,
      headsign: ft.headsign,
      dep_date: ft.dep_date || isoToLocalDate(startIso),
      dep_time: ft.dep_time,
    };
  }

  const transitBadges = transitLegs.map((l) => ({
    route: l.route || l.mode.replace(/_/g, " "),
    product_kind: l.product_kind,
    mode: l.mode,
  }));

  let pearlRaw = [];
  for (const l of legs) {
    if (l.mode === "WALK" && l.duration_s < 60 && legs.length > 1) continue;
    pearlRaw.push({
      kind: l.mode === "WALK" ? "walk" : "transit",
      product_kind: l.product_kind,
      dur_s: Math.max(60, Number(l.duration_s || 0)),
    });
  }
  if (!pearlRaw.length) {
    pearlRaw = [{ kind: "walk", product_kind: "walk", dur_s: Math.max(60, durS) }];
  }

  const totalPearlS = pearlRaw.reduce((acc, p) => acc + p.dur_s, 0) || 1;
  const rawRatios = pearlRaw.map((p) => Math.max(0.06, p.dur_s / totalPearlS));
  const ratioSum = rawRatios.reduce((acc, r) => acc + r, 0) || 1.0;
  const pearlSegments = pearlRaw.map((p, idx) => ({
    kind: p.kind,
    product_kind: p.product_kind,
    ratio: Math.round((rawRatios[idx] / ratioSum) * 10000) / 10000,
  }));

  const chainParts = [];
  for (const l of legs) {
    if (l.mode === "WALK" && l.duration_s < 150 && legs.length > 1) continue;
    if (l.mode === "WALK") {
      chainParts.push(`${fmtDuration(l.duration_s)} z'Fuess`);
    } else {
      chainParts.push(l.route || l.mode.replace(/_/g, " "));
    }
  }

  return {
    dep_date: isoToLocalDate(startIso) || ZURICH_DATE_FMT.format(new Date()),
    dep_time: isoToLocalHHMM(startIso),
    arr_time: isoToLocalHHMM(endIso),
    start_epoch: isoToEpoch(startIso),
    end_epoch: isoToEpoch(endIso),
    duration_s: durS,
    duration_min: Math.max(1, Math.round(durS / 60.0)),
    duration_str: fmtDuration(durS),
    walk_s: walkS,
    walk_min: Math.round(walkS / 60.0),
    pre_walk_min: preWalkMin,
    post_walk_min: postWalkMin,
    transfers: Math.max(0, transitLegs.length - 1),
    first_transit: firstTransit,
    transit_badges: transitBadges,
    pearl_segments: pearlSegments,
    mode_chain: chainParts.length ? chainParts.join(" → ") : "Z'Fuess",
    legs,
    source,
  };
}

export function parseMotisItinerary(rawItin) {
  const legs = [];
  for (const rawLeg of rawItin.legs || []) {
    const mode = String(rawLeg.mode || "WALK");
    const routeShort = String(rawLeg.routeShortName || rawLeg.displayName || "").trim();
    const headsign = String(rawLeg.headsign || "").trim();
    const frObj = rawLeg.from || {};
    const toObj = rawLeg.to || {};
    const fromTrack = String(frObj.track || "").trim();
    const toTrack = String(toObj.track || "").trim();
    const distanceM =
      rawLeg.distance !== undefined && rawLeg.distance !== null
        ? Math.round(Number(rawLeg.distance))
        : null;
    const startIso = String(rawLeg.startTime || "");
    const endIso = String(rawLeg.endTime || "");
    const durS = Number(rawLeg.duration || 0);

    const geomObj = rawLeg.legGeometry || {};
    const ptsEnc = String(geomObj.points || "");
    const prec = Number(geomObj.precision || 7);
    let coords = ptsEnc ? decodePolyline(ptsEnc, prec) : [];
    if (!coords.length && frObj.lat && toObj.lat) {
      coords = [
        [Math.round(Number(frObj.lat) * 1e5) / 1e5, Math.round(Number(frObj.lon) * 1e5) / 1e5],
        [Math.round(Number(toObj.lat) * 1e5) / 1e5, Math.round(Number(toObj.lon) * 1e5) / 1e5],
      ];
    }
    if (coords.length > 4) {
      coords = rdpSimplify(coords, 0.00025);
    }

    legs.push({
      mode,
      product_kind: classifyProductKind(mode, routeShort),
      route: routeShort,
      headsign,
      from: String(frObj.name || "Start"),
      to: String(toObj.name || "Ziel"),
      from_lat: Number.isFinite(Number(frObj.lat)) ? Number(frObj.lat) : null,
      from_lon: Number.isFinite(Number(frObj.lon)) ? Number(frObj.lon) : null,
      from_stop_id: String(frObj.stopId || ""),
      from_track: fromTrack,
      to_track: toTrack,
      distance_m: distanceM,
      dep_date: isoToLocalDate(startIso),
      dep_time: isoToLocalHHMM(startIso),
      arr_time: isoToLocalHHMM(endIso),
      duration_s: durS,
      duration_str: fmtDuration(durS),
      coords,
    });
  }

  const totalDurS =
    Number(rawItin.duration) || legs.reduce((acc, l) => acc + l.duration_s, 0);

  return finalizeItinerary({
    startIso: String(rawItin.startTime || ""),
    endIso: String(rawItin.endTime || ""),
    durS: totalDurS,
    legs,
    source: "motis",
  });
}

function parseOpendataDuration(durStr) {
  const m = /^(\d+)d(\d+):(\d+):(\d+)$/.exec(durStr || "");
  if (!m) return 0;
  return (
    Number(m[1]) * 86400 +
    Number(m[2]) * 3600 +
    Number(m[3]) * 60 +
    Number(m[4])
  );
}

async function planViaOpendata(frStation, toStation, departureEpoch = null) {
  try {
    const params = new URLSearchParams({
      from: frStation,
      to: toStation,
      limit: "3",
    });
    if (departureEpoch) {
      const depDt = new Date(departureEpoch * 1000);
      params.set("date", ZURICH_DATE_FMT.format(depDt));
      params.set("time", ZURICH_HHMM_FMT.format(depDt));
    }
    const data = await httpGetJson(`${OPENDATA_CH_BASE}/v1/connections?${params}`, 7000);
    const conns = data.connections || [];
    if (!conns.length) return null;

    const parsed = [];
    for (const conn of conns) {
      const fr = conn.from || {};
      const to = conn.to || {};
      const startIso = String(fr.departure || "");
      const endIso = String(to.arrival || "");
      const durS = parseOpendataDuration(String(conn.duration || ""));
      const legs = [];

      for (const sec of conn.sections || []) {
        const dep = sec.departure || {};
        const arr = sec.arrival || {};
        const journey = sec.journey;
        const walk = sec.walk;
        const depIso = String(dep.departure || "");
        const arrIso = String(arr.arrival || "");
        let secDur = Math.max(60, Math.round(isoToEpoch(arrIso) - isoToEpoch(depIso)));
        let mode;
        let route;

        if (walk && !journey) {
          secDur = Number(walk.duration || secDur);
          mode = "WALK";
          route = "Fuesswäg";
        } else {
          const cat = String((journey && journey.category) || "").toUpperCase();
          const num = String((journey && journey.number) || "").trim();
          if (["T", "TRAM", "NFT"].includes(cat)) mode = "TRAM";
          else if (["B", "BUS", "NFB", "PAG", "TX", "EV"].includes(cat)) mode = "BUS";
          else if (cat === "BAT" || cat === "SCHIFF") mode = "FERRY";
          else if (["FUN", "GB", "PB", "SL", "LB", "KB", "SB"].includes(cat)) mode = "AERIAL_LIFT";
          else mode = "RAIL";
          route =
            cat && num && !num.startsWith(cat)
              ? `${cat}${num}`
              : num || cat;
        }

        const depSt = dep.station || {};
        const arrSt = arr.station || {};
        const depC = depSt.coordinate || {};
        const arrC = arrSt.coordinate || {};
        const coords =
          depC.x && depC.y && arrC.x && arrC.y
            ? [
                [Math.round(Number(depC.x) * 1e5) / 1e5, Math.round(Number(depC.y) * 1e5) / 1e5],
                [Math.round(Number(arrC.x) * 1e5) / 1e5, Math.round(Number(arrC.y) * 1e5) / 1e5],
              ]
            : [];

        legs.push({
          mode,
          product_kind: classifyProductKind(mode, route),
          route,
          headsign: String((journey && journey.to) || "").trim(),
          from: String(depSt.name || "Start"),
          to: String(arrSt.name || "Ziel"),
          from_track: String(dep.platform || "").trim(),
          to_track: String(arr.platform || "").trim(),
          distance_m: null,
          dep_date: isoToLocalDate(depIso),
          dep_time: isoToLocalHHMM(depIso),
          arr_time: isoToLocalHHMM(arrIso),
          duration_s: secDur,
          duration_str: fmtDuration(secDur),
          coords,
        });
      }
      if (legs.length) {
        parsed.push(finalizeItinerary({ startIso, endIso, durS, legs, source: "opendata" }));
      }
    }

    if (!parsed.length) return null;
    parsed.sort((a, b) => (a.end_epoch || Infinity) - (b.end_epoch || Infinity));
    return parsed[0];
  } catch {
    return null;
  }
}

export async function planTransitNow(
  frLat,
  frLon,
  toLat,
  toLon,
  {
    sbbDestName = null,
    frStationName = null,
    maxWalkS = 2400,
    departureEpoch = null,
    allowOpendataFallback = true,
  } = {}
) {
  const refEpoch = departureEpoch || Date.now() / 1000.0;
  const cacheTtl = departureEpoch ? 1800 : 180;
  const depScope = departureEpoch ? `dep=${Math.floor(departureEpoch / 300)}` : "live";
  const cacheKey = `v4:${frLat.toFixed(4)},${frLon.toFixed(4)}->${toLat.toFixed(4)},${toLon.toFixed(4)}:${depScope}:w=${maxWalkS}:fb=${allowOpendataFallback ? 1 : 0}`;
  const cached = GLOBAL_CACHE.get("transit_now", cacheKey, cacheTtl);
  if (cached) return cached;

  const directKm = distKm([frLat, frLon], [toLat, toLon]);
  if (directKm < 0.35) {
    const walkS = Math.max(60, Math.round((directKm * 1000) / 1.25));
    const startDt = new Date(refEpoch * 1000);
    const endDt = new Date(startDt.getTime() + walkS * 1000);
    const res = finalizeItinerary({
      startIso: startDt.toISOString(),
      endIso: endDt.toISOString(),
      durS: walkS,
      legs: [
        {
          mode: "WALK",
          product_kind: "walk",
          route: "Fuesswäg",
          headsign: "",
          from: frStationName || "Standort",
          to: sbbDestName || "Ziel",
          from_track: "",
          to_track: "",
          distance_m: Math.round(directKm * 1000),
          dep_date: isoToLocalDate(startDt.toISOString()),
          dep_time: isoToLocalHHMM(startDt.toISOString()),
          arr_time: isoToLocalHHMM(endDt.toISOString()),
          duration_s: walkS,
          duration_str: fmtDuration(walkS),
          coords: [
            [Math.round(frLat * 1e5) / 1e5, Math.round(frLon * 1e5) / 1e5],
            [Math.round(toLat * 1e5) / 1e5, Math.round(toLon * 1e5) / 1e5],
          ],
        },
      ],
      source: "walk",
    });
    GLOBAL_CACHE.set("transit_now", cacheKey, res, cacheTtl);
    return res;
  }

  const utcIso = new Date(refEpoch * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const url =
    `${MOTIS_MIRRORS[0]}/api/v1/plan?` +
    `fromPlace=${frLat.toFixed(5)},${frLon.toFixed(5)}&` +
    `toPlace=${toLat.toFixed(5)},${toLon.toFixed(5)}&` +
    `time=${utcIso}&arriveBy=false&numItineraries=5&` +
    `maxPreTransitTime=1800&maxPostTransitTime=${maxWalkS}`;

  let best = null;
  try {
    const data = await httpGetJson(url, 8000);
    const rawItins = data.itineraries || [];
    if (rawItins.length) {
      const parsed = rawItins.map(parseMotisItinerary);
      const withinWalk = parsed.filter(
        (it) => it.post_walk_min * 60 <= maxWalkS && it.walk_s <= maxWalkS + 1800
      );
      if (withinWalk.length) {
        let pool = withinWalk;
        const soon = pool.filter((it) => it.start_epoch <= refEpoch + 3600);
        if (soon.length) pool = soon;
        pool.sort(
          (a, b) =>
            a.end_epoch - b.end_epoch ||
            a.transfers - b.transfers ||
            a.walk_s - b.walk_s
        );
        best = pool[0];
      }
    }
  } catch {
    best = null;
  }

  if (!best && allowOpendataFallback && frStationName && sbbDestName) {
    best = await planViaOpendata(frStationName, sbbDestName, departureEpoch);
  }

  if (best) {
    const storeTtl =
      best.source === "opendata" ? Math.min(cacheTtl, 300) : cacheTtl;
    GLOBAL_CACHE.set("transit_now", cacheKey, best, storeTtl);
  }
  return best;
}
