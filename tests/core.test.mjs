import assert from "node:assert/strict";
import test from "node:test";

import { CacheStore } from "../js/cache.js";
import {
  applyFogSimulation,
  buildMeteoSwissLink,
  estimateFogCeiling,
  evaluateArrivalForecast,
  fetchIconChForecastBatch,
  findOriginClearingTime,
  getNextDayDepartureInfo,
  getSolarStatus,
  lookupMeteoSwissLinkForCoords,
  slugifyMeteoPlace,
  zurichDateTimeToUtc,
} from "../js/meteoswiss.js";
import { CURATED_SPOTS } from "../js/spots.js";
import {
  applyArrivalForecastAdjustment,
  estimateOriginWeather,
  filterAndSortByArrivalForecast,
  findSunEscape,
  isOriginClearingFaster,
  isSpotSeasonallyClosed,
  sanitizeItineraryLabels,
} from "../js/sun_finder.js";
import {
  buildSbbAppLink,
  buildSbbLink,
  classifyProductKind,
  decodePolyline,
  fmtDuration,
  geocodeSuggestions,
  isForeignOrAllCapsStop,
  parseMotisItinerary,
  resetMotisCircuitBreaker,
  _getMotisMirrorOrder,
  _recordMotisMirrorOutcome,
} from "../js/transit_router.js";

test("solar elevation distinguishes midday from midnight", () => {
  const midday = new Date("2026-06-21T11:30:00Z");
  const midnight = new Date("2026-06-21T23:30:00Z");
  const stDay = getSolarStatus(47.38, 8.54, midday);
  const stNight = getSolarStatus(47.38, 8.54, midnight);
  assert.equal(stDay.is_night, false);
  assert.ok(stDay.elevation_deg > 50);
  assert.equal(stNight.is_night, true);
  assert.ok(stNight.elevation_deg < -10);
});

test("fog ceiling estimator detects inversion vs uniform overcast", () => {
  const inversionStations = [
    { abbr: "KLO", lat: 47.48, elevation_m: 426, sun_min: 0.0, humidity_pct: 94.0, precip_mm: 0.0 },
    { abbr: "SHA", lat: 47.69, elevation_m: 438, sun_min: 0.0, humidity_pct: 92.0, precip_mm: 0.0 },
    { abbr: "REH", lat: 47.43, elevation_m: 444, sun_min: 0.0, humidity_pct: 95.0, precip_mm: 0.0 },
    { abbr: "UEB", lat: 47.35, elevation_m: 854, sun_min: 10.0, humidity_pct: 45.0, precip_mm: 0.0 },
    { abbr: "HOE", lat: 47.37, elevation_m: 1133, sun_min: 10.0, humidity_pct: 40.0, precip_mm: 0.0 },
  ];
  const res = estimateFogCeiling(inversionStations);
  assert.equal(res.detected, true);
  assert.ok(res.ceiling_m >= 550 && res.ceiling_m <= 800);

  const overcastStations = [
    { abbr: "KLO", lat: 47.48, elevation_m: 426, sun_min: 0.0, humidity_pct: 94.0, precip_mm: 0.0 },
    { abbr: "SHA", lat: 47.69, elevation_m: 438, sun_min: 0.0, humidity_pct: 92.0, precip_mm: 0.0 },
    { abbr: "REH", lat: 47.43, elevation_m: 444, sun_min: 0.0, humidity_pct: 95.0, precip_mm: 0.0 },
    { abbr: "UEB", lat: 47.35, elevation_m: 854, sun_min: 0.0, humidity_pct: 98.0, precip_mm: 0.0 },
    { abbr: "SAE", lat: 47.25, elevation_m: 2501, sun_min: 0.0, humidity_pct: 99.0, precip_mm: 0.0 },
  ];
  const resOvercast = estimateFogCeiling(overcastStations);
  assert.equal(resOvercast.detected, false);
  assert.equal(resOvercast.ceiling_m, null);
});

test("applyFogSimulation simulates ceiling without mutating input", () => {
  const sample = [
    { abbr: "KLO", lat: 47.48, elevation_m: 426.0, sun_min: 8.0, humidity_pct: 50.0, temp_c: 10.0 },
    { abbr: "UEB", lat: 47.35, elevation_m: 854.0, sun_min: 0.0, humidity_pct: 95.0, temp_c: 2.0 },
    { abbr: "OTL", lat: 46.17, elevation_m: 367.0, sun_min: 0.0, humidity_pct: 90.0, temp_c: 5.0 },
  ];
  const sim = applyFogSimulation(sample, 820.0);
  assert.equal(sim[0].sun_min, 0.0);
  assert.ok(sim[1].sun_min >= 9.0);
  assert.equal(sim[2].sun_min, 10.0);
  assert.equal(sample[0].sun_min, 8.0);
});

test("polyline decoding and duration formatting", () => {
  assert.equal(fmtDuration(600), "10 Min");
  assert.equal(fmtDuration(3600), "1h");
  assert.equal(fmtDuration(5400), "1h 30m");
  assert.deepEqual(decodePolyline("", 7), []);
  const pts5 = decodePolyline("_p~iF~ps|U_ulLnnqC", 5);
  assert.equal(pts5.length, 2);
  assert.ok(Math.abs(pts5[0][0] - 38.5) < 0.001);
  assert.ok(Math.abs(pts5[0][1] - -120.2) < 0.001);
});

test("parseMotisItinerary extracts SBB metadata and sanitizes START/END", () => {
  const rawItin = {
    startTime: "2026-12-11T09:07:00Z",
    endTime: "2026-12-11T12:02:00Z",
    duration: 10500,
    legs: [
      {
        mode: "WALK",
        from: { name: "START", lat: 47.69, lon: 8.63 },
        to: { name: "Schaffhausen", track: "3", lat: 47.698, lon: 8.633 },
        startTime: "2026-12-11T09:07:00Z",
        endTime: "2026-12-11T09:17:00Z",
        duration: 600,
        distance: 750.4,
      },
      {
        mode: "REGIONAL_RAIL",
        routeShortName: "RE48",
        headsign: "Zürich HB",
        from: { name: "Schaffhausen", track: "3", lat: 47.698, lon: 8.633 },
        to: { name: "Zürich HB", track: "6", lat: 47.378, lon: 8.54 },
        startTime: "2026-12-11T09:17:00Z",
        endTime: "2026-12-11T09:55:00Z",
        duration: 2280,
      },
      {
        mode: "WALK",
        from: { name: "Zürich HB", track: "6", lat: 47.378, lon: 8.54 },
        to: { name: "Zürich HB", track: "13", lat: 47.378, lon: 8.541 },
        startTime: "2026-12-11T09:55:00Z",
        endTime: "2026-12-11T10:02:00Z",
        duration: 420,
        distance: 340.0,
      },
      {
        mode: "LONG_DISTANCE",
        routeShortName: "IC2",
        headsign: "Lugano",
        from: { name: "Zürich HB", track: "13", lat: 47.378, lon: 8.541 },
        to: { name: "Lugano", track: "2", lat: 46.005, lon: 8.947 },
        startTime: "2026-12-11T10:05:00Z",
        endTime: "2026-12-11T11:58:00Z",
        duration: 6780,
      },
      {
        mode: "WALK",
        from: { name: "Lugano", track: "2", lat: 46.005, lon: 8.947 },
        to: { name: "END", lat: 46.006, lon: 8.948 },
        startTime: "2026-12-11T11:58:00Z",
        endTime: "2026-12-11T12:02:00Z",
        duration: 240,
        distance: 276.0,
      },
    ],
  };

  const parsed = parseMotisItinerary(rawItin);
  assert.equal(parsed.pre_walk_min, 10);
  assert.equal(parsed.post_walk_min, 4);
  assert.equal(parsed.transfers, 1);
  assert.equal(parsed.first_transit.route, "RE48");
  assert.equal(parsed.first_transit.from_track, "3");
  assert.equal(parsed.first_transit.headsign, "Zürich HB");
  assert.equal(parsed.first_transit.from_lat, 47.698);
  assert.equal(parsed.first_transit.from_lon, 8.633);
  assert.equal(parsed.first_transit.from_stop_id, "");

  assert.equal(isForeignOrAllCapsStop("ZUERICH HB", "it-trenitalia_850003000"), true);
  assert.equal(isForeignOrAllCapsStop("BELLINZONA", ""), true);
  assert.equal(isForeignOrAllCapsStop("Zürich HB", "ch_8503000"), false);

  const legs = parsed.legs;
  assert.equal(legs[0].is_transfer, false);
  assert.equal(legs[0].distance_m, 750);
  assert.equal(legs[1].product_kind, "long_distance");
  assert.equal(legs[1].from_track, "3");
  assert.equal(legs[1].to_track, "6");
  assert.equal(legs[2].is_transfer, true);
  assert.equal(legs[3].product_kind, "long_distance");
  assert.equal(legs[4].is_transfer, false);

  assert.equal(parsed.pearl_segments.length, 5);
  const ratioSum = parsed.pearl_segments.reduce((a, s) => a + s.ratio, 0);
  assert.ok(Math.abs(ratioSum - 1.0) < 0.01);

  const cleaned = sanitizeItineraryLabels(parsed, "Stahlgiesserei 3", "Lugano");
  assert.equal(cleaned.legs[0].from, "Stahlgiesserei 3");
  assert.equal(cleaned.legs[cleaned.legs.length - 1].to, "Lugano");

  assert.equal(parsed.dep_date, "2026-12-11");
  assert.equal(parsed.first_transit.dep_date, "2026-12-11");

  const webUrl = new URL(
    buildSbbLink("Schaffhausen", "Lugano", "2026-12-11", "10:17")
  );
  assert.equal(webUrl.origin + webUrl.pathname, "https://www.sbb.ch/de");
  assert.equal(webUrl.searchParams.get("von"), "Schaffhausen");
  assert.equal(webUrl.searchParams.get("nach"), "Lugano");
  assert.equal(webUrl.searchParams.get("datum"), "2026-12-11");
  assert.equal(webUrl.searchParams.get("zeit"), "10:17");
  assert.equal(webUrl.searchParams.get("an"), "false");

  const appUrl = new URL(
    buildSbbAppLink("Schaffhausen", "Lugano", "2026-12-11", "10:17")
  );
  assert.equal(
    appUrl.origin + appUrl.pathname,
    "https://a.sbbmobile.ch/timetable"
  );
  assert.equal(appUrl.searchParams.get("from"), "Schaffhausen");
  assert.equal(appUrl.searchParams.get("to"), "Lugano");
  assert.equal(appUrl.searchParams.get("date"), "2026-12-11");
  assert.equal(appUrl.searchParams.get("time"), "10:17");
});

test("evaluateArrivalForecast classifies sunny, partly, and fading trends", () => {
  const baseEpoch = Math.round(Date.parse("2026-12-11T10:00:00Z") / 1000);
  const fc = {
    times_epoch: [baseEpoch, baseEpoch + 3600, baseEpoch + 7200, baseEpoch + 10800],
    sun_min_h: [55, 50, 25, 5],
    cloud_pct: [10, 15, 60, 95],
    precip_mm: [0, 0, 0.1, 0],
  };

  const sunny = evaluateArrivalForecast(fc, baseEpoch);
  assert.equal(sunny.trend, "sunny");
  assert.equal(sunny.sun_min_h, 53);
  assert.equal(sunny.sun_pct, 88);

  const partly = evaluateArrivalForecast(fc, baseEpoch + 7200);
  assert.equal(partly.trend, "partly");
  assert.equal(partly.sun_min_h, 15);

  const fadingByCloud = evaluateArrivalForecast(fc, baseEpoch + 10800);
  assert.equal(fadingByCloud.trend, "fading");

  const fcRain = {
    times_epoch: [baseEpoch, baseEpoch + 3600],
    sun_min_h: [30, 25],
    cloud_pct: [70, 80],
    precip_mm: [0.4, 0.5],
  };
  const fadingByRain = evaluateArrivalForecast(fcRain, baseEpoch);
  assert.equal(fadingByRain.trend, "fading");
  assert.equal(fadingByRain.precip_mm, 0.5);
});

test("applyArrivalForecastAdjustment handicaps and filters clearing spots", () => {
  const nearbyClearing = { id: "rigi", rank_score: 50, is_forecast_clearing: true };
  const equallyFastLive = { id: "uetli", rank_score: 50, is_forecast_clearing: false };
  const farawayLive = { id: "lugano", rank_score: 140, is_forecast_clearing: false };

  const strongSun = { sun_min_h: 50, sun_pct: 83, cloud_pct: 10, precip_mm: 0, trend: "sunny", label: "Blibt sunnig" };
  const weakSun = { sun_min_h: 10, sun_pct: 17, cloud_pct: 85, precip_mm: 0, trend: "fading", label: "Zieht bis Akunft zue" };
  const rainy = { sun_min_h: 35, sun_pct: 58, cloud_pct: 70, precip_mm: 0.5, trend: "fading", label: "Zieht bis Akunft zue" };

  const adjClearing = applyArrivalForecastAdjustment(nearbyClearing, strongSun);
  const adjLiveFast = applyArrivalForecastAdjustment(equallyFastLive, strongSun);
  const adjLiveFar = applyArrivalForecastAdjustment(farawayLive, strongSun);

  assert.equal(adjClearing.drop_clearing, false);
  assert.equal(adjClearing.arrival_forecast.trend, "clearing");
  assert.equal(adjClearing.rank_score, 62); // +12 min confidence handicap
  assert.ok(adjLiveFast.rank_score < adjClearing.rank_score);
  assert.ok(adjClearing.rank_score < adjLiveFar.rank_score);

  assert.equal(applyArrivalForecastAdjustment(nearbyClearing, weakSun).drop_clearing, true);
  assert.equal(applyArrivalForecastAdjustment(nearbyClearing, rainy).drop_clearing, true);
});

test("live ICON-CH forecast batch returns hourly sunshine for Zürich and Lugano", async () => {
  const batch = await fetchIconChForecastBatch([
    { lat: 47.37785, lon: 8.54035 },
    { lat: 46.0053, lon: 8.9469 },
  ]);
  assert.equal(batch.length, 2);
  for (const fc of batch) {
    assert.ok(fc);
    assert.ok(fc.times_epoch.length >= 6);
    for (const s of fc.sun_min_h) {
      assert.ok(s >= 0 && s <= 60);
    }
  }
});

test("live geocoding returns Swiss addresses and ÖV stations", async () => {
  const addrRes = await geocodeSuggestions("Bahnhofstrasse 1 Zürich");
  assert.ok(addrRes.length > 0);
  assert.ok(addrRes.some((r) => r.kind === "address"));
  assert.ok(Math.abs(addrRes[0].lat - 47.37) < 0.05);

  const stRes = await geocodeSuggestions("Schaffhausen");
  assert.ok(stRes.length > 0);
  assert.equal(stRes[0].name, "Schaffhausen");
});

test("live escape from Zürich HB and Schaffhausen with simulated fog", async () => {
  const zrh = await findSunEscape({
    lat: 47.37785,
    lon: 8.54035,
    label: "Zürich HB",
    simulateFog: true,
  });
  assert.equal(zrh.status, "found");
  assert.ok(zrh.best);
  assert.ok(zrh.best.sun_min >= 5.0);
  assert.ok(zrh.best.itinerary.legs.length > 0);
  assert.ok(zrh.best.minutes_from_now < 165);
  assert.ok(zrh.best.sbb_url.startsWith("https://www.sbb.ch/de?"));
  assert.ok(zrh.best.sbb_url.includes("datum="));
  assert.ok(zrh.best.sbb_url.includes("zeit="));
  assert.ok(zrh.best.sbb_app_url.startsWith("https://a.sbbmobile.ch/timetable?"));
  assert.ok(zrh.best.sbb_app_url.includes("date="));
  assert.ok(zrh.best.sbb_app_url.includes("time="));
  assert.ok(zrh.best.arrival_forecast);
  assert.equal(zrh.best.arrival_forecast.trend, "sunny");
  assert.ok(zrh.alternatives.length >= 3);
  const blockedIds = new Set(["smn_lei", "smn_bez", "smn_goe", "smn_mub", "smn_psi"]);
  for (const cand of [zrh.best, ...zrh.alternatives]) {
    assert.ok(!blockedIds.has(cand.id));
    assert.ok(cand.meteoswiss_url.startsWith("https://www.meteoschweiz.admin.ch/lokalprognose"));
    assert.ok(cand.meteoswiss_url.endsWith(".html"));
  }
  for (const leg of zrh.best.itinerary.legs) {
    assert.ok(!["START", "END"].includes(leg.from.toUpperCase()));
    assert.ok(!["START", "END"].includes(leg.to.toUpperCase()));
  }

  const sh = await findSunEscape({
    lat: 47.69835,
    lon: 8.63275,
    label: "Schaffhausen",
    simulateFog: true,
  });
  assert.equal(sh.status, "found");
  assert.ok(sh.best);
  assert.ok(sh.best.sun_min >= 5.0);
  assert.ok(sh.alternatives.length >= 3);
  for (const cand of [sh.best, ...sh.alternatives]) {
    assert.ok(!blockedIds.has(cand.id));
    assert.ok(cand.meteoswiss_url.startsWith("https://www.meteoschweiz.admin.ch/lokalprognose"));
    assert.ok(cand.meteoswiss_url.endsWith(".html"));
  }
  assert.ok(sh.best.itinerary.legs.length > 0);
  for (const leg of sh.best.itinerary.legs) {
    assert.ok(!["START", "END"].includes(leg.from.toUpperCase()));
    assert.ok(!["START", "END"].includes(leg.to.toUpperCase()));
  }
});

test("getSolarStatus and getNextDayDepartureInfo handle evening, pre-sunset, pre-dawn, and DST", () => {
  // Evening 20:00 CET -> tomorrow 09:00 CET (08:00Z)
  const evening = new Date("2026-12-11T19:00:00Z");
  const stEvening = getSolarStatus(47.38, 8.54, evening);
  assert.equal(stEvening.is_night, true);
  assert.equal(stEvening.next_day_is_today, false);
  const depEvening = getNextDayDepartureInfo(47.38, 8.54, 9, evening);
  assert.equal(depEvening.ymd, "2026-12-12");
  assert.equal(depEvening.is_today, false);
  assert.equal(depEvening.departure_local, "09:00");
  assert.equal(depEvening.date.toISOString(), "2026-12-12T08:00:00.000Z");

  // Pre-sunset 16:20 CET -> too_close_to_sunset, tomorrow 09:00 CET
  const preSunset = new Date("2026-12-11T15:20:00Z");
  const stPreSunset = getSolarStatus(47.38, 8.54, preSunset);
  assert.equal(stPreSunset.is_night, false);
  assert.equal(stPreSunset.too_close_to_sunset, true);
  assert.equal(stPreSunset.next_day_is_today, false);
  const depPreSunset = getNextDayDepartureInfo(47.38, 8.54, 9, preSunset);
  assert.equal(depPreSunset.ymd, "2026-12-12");
  assert.equal(depPreSunset.is_today, false);

  // Pre-dawn 05:00 CET -> same calendar day 09:00 CET
  const preDawn = new Date("2026-12-12T04:00:00Z");
  const stPreDawn = getSolarStatus(47.38, 8.54, preDawn);
  assert.equal(stPreDawn.is_night, true);
  assert.equal(stPreDawn.next_day_is_today, true);
  const depPreDawn = getNextDayDepartureInfo(47.38, 8.54, 9, preDawn);
  assert.equal(depPreDawn.ymd, "2026-12-12");
  assert.equal(depPreDawn.is_today, true);
  assert.equal(depPreDawn.date.toISOString(), "2026-12-12T08:00:00.000Z");

  // Spring DST transition: Sat 2026-03-28 22:00 CET -> Sun 2026-03-29 09:00 CEST (07:00Z)
  const dstEve = new Date("2026-03-28T21:00:00Z");
  const depDst = getNextDayDepartureInfo(47.38, 8.54, 9, dstEve);
  assert.equal(depDst.ymd, "2026-03-29");
  assert.equal(depDst.is_today, false);
  assert.equal(depDst.date.toISOString(), "2026-03-29T07:00:00.000Z");
});

test("applyArrivalForecastAdjustment scores and filters is_forecast_only candidates", () => {
  const baseCand = {
    id: "uetliberg",
    is_forecast_only: true,
    minutes_from_now: 35,
    temp_c: 1.0,
    itinerary: { transfers: 0 },
  };
  const sunnyFc = {
    sun_min_h: 54,
    sun_pct: 90,
    cloud_pct: 10,
    precip_mm: 0.0,
    temp_c: 3.5,
    trend: "sunny",
    label: "Blibt sunnig",
  };
  const fadingFc = {
    sun_min_h: 10,
    sun_pct: 17,
    cloud_pct: 90,
    precip_mm: 0.0,
    temp_c: 0.5,
    trend: "fading",
    label: "Zieht bis Akunft zue",
  };

  const adjSunny = applyArrivalForecastAdjustment(baseCand, sunnyFc);
  assert.equal(adjSunny.sun_min, 9);
  assert.equal(adjSunny.effective_sun, 9);
  assert.equal(adjSunny.temp_c, 3.5);
  assert.equal(adjSunny.drop_clearing, false);
  assert.equal(adjSunny.arrival_forecast.label, "Sunnig prognostiziert");
  // 35 - 9 * 1.2 + 0 - 5 = 19.2
  assert.equal(adjSunny.rank_score, 19.2);

  const adjFading = applyArrivalForecastAdjustment(baseCand, fadingFc);
  assert.equal(adjFading.drop_clearing, true);
  assert.equal(adjFading.arrival_forecast.label, "Eher bewölkt bi Akunft");
  assert.ok(adjFading.rank_score > adjSunny.rank_score);
});

test("live next-day findSunEscape evaluates tomorrow ICON-CH forecast and ÖV connections", async () => {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Zurich",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = {};
  for (const p of fmt.formatToParts(new Date())) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  // 23:00 Europe/Zurich today is always night year-round and targets tomorrow morning within 48h
  const eveningNow = zurichDateTimeToUtc(parts.year, parts.month, parts.day, 23, 0);
  const expectedDep = getNextDayDepartureInfo(47.37785, 8.54035, 9, eveningNow);

  const nightRes = await findSunEscape({
    lat: 47.37785,
    lon: 8.54035,
    label: "Zürich HB",
    nextDay: false,
    nowDate: eveningNow,
  });
  assert.equal(nightRes.status, "night");
  assert.equal(nightRes.solar.next_day_is_today, false);
  assert.equal(nightRes.obs_time_local, "");
  assert.equal(nightRes.stations.length, 0);

  const nextDayRes = await findSunEscape({
    lat: 47.37785,
    lon: 8.54035,
    label: "Zürich HB",
    nextDay: true,
    departureHour: 9,
    forceSearch: true,
    nowDate: eveningNow,
  });
  assert.ok(["found", "no_sun_anywhere"].includes(nextDayRes.status));
  assert.ok(nextDayRes.forecast_day);
  assert.equal(nextDayRes.forecast_day.date, expectedDep.ymd);
  assert.equal(nextDayRes.forecast_day.departure_hour, 9);
  assert.ok(nextDayRes.stations.length > 0);
  assert.ok(nextDayRes.stations.every((s) => s.is_forecast === true));

  if (nextDayRes.status === "found") {
    assert.ok(nextDayRes.best);
    assert.equal(nextDayRes.best.is_forecast_only, true);
    assert.equal(nextDayRes.best.itinerary.dep_date, expectedDep.ymd);
    assert.ok(nextDayRes.best.sbb_url.includes(`datum=${expectedDep.ymd}`));
    assert.ok(nextDayRes.best.sbb_app_url.includes(`date=${expectedDep.ymd}`));
    assert.ok(nextDayRes.best.arrival_forecast);
    for (const cand of [nextDayRes.best, ...(nextDayRes.alternatives || [])]) {
      assert.ok(cand.meteoswiss_url.startsWith("https://www.meteoschweiz.admin.ch/lokalprognose"));
      assert.ok(cand.meteoswiss_url.endsWith(".html"));
    }
  }
});

test("buildMeteoSwissLink, slugifyMeteoPlace, and CURATED_SPOTS meteoswiss_path", () => {
  assert.equal(
    buildMeteoSwissLink(),
    "https://www.meteoschweiz.admin.ch/lokalprognose.html"
  );
  assert.equal(
    buildMeteoSwissLink("/seewis-dorf/7212.html"),
    "https://www.meteoschweiz.admin.ch/lokalprognose/seewis-dorf/7212.html"
  );
  assert.equal(
    buildMeteoSwissLink("rigi-kulm"),
    "https://www.meteoschweiz.admin.ch/lokalprognose/rigi-kulm.html"
  );

  assert.equal(slugifyMeteoPlace("Zürich"), "zuerich");
  assert.equal(slugifyMeteoPlace("Neuchâtel"), "neuenburg");
  assert.equal(slugifyMeteoPlace("Genève"), "genf");
  assert.equal(slugifyMeteoPlace("Biel/Bienne"), "biel-bienne");
  assert.equal(slugifyMeteoPlace("Blatten (Lötschen)"), "blatten-loetschen-");

  assert.equal(CURATED_SPOTS.length, 49);
  for (const spot of CURATED_SPOTS) {
    assert.ok(spot.meteoswiss_path && typeof spot.meteoswiss_path === "string");
    const url = buildMeteoSwissLink(spot.meteoswiss_path);
    assert.ok(url.startsWith("https://www.meteoschweiz.admin.ch/lokalprognose/"));
    assert.ok(url.endsWith(".html"));
  }
});

test("live lookupMeteoSwissLinkForCoords resolves Swiss locality URLs", async () => {
  assert.equal(
    await lookupMeteoSwissLinkForCoords(46.4207, 7.8219),
    "https://www.meteoschweiz.admin.ch/lokalprognose/blatten-loetschen-/3919.html"
  );
  assert.equal(
    await lookupMeteoSwissLinkForCoords(47.0001, 6.9533),
    "https://www.meteoschweiz.admin.ch/lokalprognose/neuenburg/2000.html"
  );
});

test("findOriginClearingTime & isOriginClearingFaster handle morning clearing, Hochnebel guard, rain spikes, and sunset cutoff", () => {
  const zEpoch = (h, m = 0) =>
    Math.round(zurichDateTimeToUtc(2026, 12, 13, h, m).getTime() / 1000);

  // 1. Seewis 08:14 post-sunrise scenario vs Davos arrival at 10:06
  const refMorning = zEpoch(8, 14);
  const fcMorningClear = {
    times_epoch: [zEpoch(8, 0), zEpoch(9, 0), zEpoch(10, 0), zEpoch(11, 0)],
    sun_min_h: [0, 48, 58, 55],
    cloud_pct: [90, 20, 10, 10],
    precip_mm: [0, 0, 0, 0],
    temp_c: [-0.5, 1.0, 2.5, 3.5],
  };
  const seewisClearing = findOriginClearingTime(fcMorningClear, refMorning, {
    maxEpochSec: zEpoch(16, 10),
    liveSunMin: 0,
    fogDetected: false,
    solarElevationDegVal: 3.0,
  });
  assert.ok(seewisClearing);
  assert.equal(seewisClearing.local_time, "09:00");
  assert.equal(seewisClearing.sun_min_h, 48);
  assert.equal(seewisClearing.sun_pct, 80);
  assert.equal(
    isOriginClearingFaster(seewisClearing, { itinerary: { end_epoch: zEpoch(10, 6) } }),
    true
  );

  // 2. Fast escape arriving at 09:40 beats 13:00 local clearing
  const fcAfternoonClear = {
    times_epoch: [zEpoch(9, 0), zEpoch(10, 0), zEpoch(13, 0), zEpoch(14, 0)],
    sun_min_h: [0, 5, 45, 50],
    cloud_pct: [100, 95, 25, 15],
    precip_mm: [0, 0, 0, 0],
    temp_c: [1, 1.5, 4, 4.5],
  };
  const lateClearing = findOriginClearingTime(fcAfternoonClear, zEpoch(9, 0));
  assert.ok(lateClearing);
  assert.equal(lateClearing.local_time, "13:00");
  assert.equal(
    isOriginClearingFaster(lateClearing, { itinerary: { end_epoch: zEpoch(9, 40) } }),
    false
  );

  // 3. Stubborn Hochnebel model-contradiction guard:
  // high solar elevation + live fog + 0/10 live, while ICON-CH past bucket already claims 50 Min/h
  const fcWrongSunny = {
    times_epoch: [zEpoch(10, 0), zEpoch(11, 0), zEpoch(12, 0)],
    sun_min_h: [50, 55, 55],
    cloud_pct: [10, 10, 10],
    precip_mm: [0, 0, 0],
  };
  assert.equal(
    findOriginClearingTime(fcWrongSunny, zEpoch(10, 25), {
      liveSunMin: 0,
      fogDetected: true,
      solarElevationDegVal: 18,
    }),
    null
  );

  // 4. Genuine midday fog lift: past hour was 0/10, 11:00 and 12:00 both sunny
  const fcRealLift = {
    times_epoch: [zEpoch(10, 0), zEpoch(11, 0), zEpoch(12, 0)],
    sun_min_h: [0, 45, 55],
    cloud_pct: [95, 20, 10],
    precip_mm: [0, 0, 0],
  };
  const middayLift = findOriginClearingTime(fcRealLift, zEpoch(10, 25), {
    liveSunMin: 0,
    fogDetected: true,
    solarElevationDegVal: 18,
  });
  assert.ok(middayLift);
  assert.equal(middayLift.local_time, "11:00");

  // 5. Reject brief 1-hour sunbreak followed immediately by rain
  const fcBriefBreak = {
    times_epoch: [zEpoch(10, 0), zEpoch(11, 0), zEpoch(12, 0)],
    sun_min_h: [0, 40, 5],
    cloud_pct: [90, 40, 95],
    precip_mm: [0, 0, 1.2],
  };
  assert.equal(findOriginClearingTime(fcBriefBreak, zEpoch(10, 15)), null);

  // 6. Respect maxEpochSec sunset cutoff
  const fcLateAfterSunset = {
    times_epoch: [zEpoch(11, 0), zEpoch(17, 0), zEpoch(18, 0)],
    sun_min_h: [0, 50, 50],
    cloud_pct: [100, 10, 10],
    precip_mm: [0, 0, 0],
  };
  assert.equal(
    findOriginClearingTime(fcLateAfterSunset, zEpoch(11, 15), {
      maxEpochSec: zEpoch(16, 10),
    }),
    null
  );

  // 7. Gray destination arriving at 08:49 but clearing at 09:00 is tied/beaten by 09:00 home clearing;
  //    whereas a live-sunny destination arriving at 08:49 still beats 09:00 home clearing.
  assert.equal(
    isOriginClearingFaster(seewisClearing, {
      is_forecast_clearing: true,
      clearing_epoch: zEpoch(9, 0),
      itinerary: { end_epoch: zEpoch(8, 49) },
    }),
    true
  );
  assert.equal(
    isOriginClearingFaster(seewisClearing, {
      is_forecast_clearing: false,
      itinerary: { end_epoch: zEpoch(8, 49) },
    }),
    false
  );
});

test("filterAndSortByArrivalForecast drops fading spots when sunny or clearing options exist", () => {
  const adjValbella = applyArrivalForecastAdjustment(
    {
      id: "smn_vab",
      rank_score: 117.6,
      minutes_from_now: 123,
      is_forecast_clearing: false,
    },
    {
      sun_min_h: 0,
      sun_pct: 0,
      cloud_pct: 100,
      precip_mm: 0.4,
      trend: "fading",
      label: "Zieht bis Akunft zue",
    }
  );
  const adjBellinzona = applyArrivalForecastAdjustment(
    {
      id: "bellinzona",
      rank_score: 173,
      minutes_from_now: 167,
      is_forecast_clearing: true,
    },
    {
      sun_min_h: 43,
      sun_pct: 72,
      cloud_pct: 30,
      precip_mm: 0,
      trend: "sunny",
      label: "Blibt sunnig",
    }
  );
  const adjLugano = applyArrivalForecastAdjustment(
    {
      id: "lugano",
      rank_score: 192,
      minutes_from_now: 186,
      is_forecast_clearing: true,
    },
    {
      sun_min_h: 48,
      sun_pct: 80,
      cloud_pct: 20,
      precip_mm: 0,
      trend: "sunny",
      label: "Blibt sunnig",
    }
  );

  // Even with non-fading merged alongside fading, fading Valbella is removed and Bellinzona wins #1
  const filtered = filterAndSortByArrivalForecast([adjValbella, adjLugano, adjBellinzona]);
  assert.deepEqual(
    filtered.map((c) => c.id),
    ["bellinzona", "lugano"]
  );

  // If every candidate is fading, keep fallback sorted by rank_score rather than returning empty
  const adjFading2 = applyArrivalForecastAdjustment(
    {
      id: "smn_sio",
      rank_score: 210,
      minutes_from_now: 200,
      is_forecast_clearing: false,
    },
    {
      sun_min_h: 5,
      sun_pct: 8,
      cloud_pct: 95,
      precip_mm: 0,
      trend: "fading",
      label: "Zieht bis Akunft zue",
    }
  );
  const allFadingFallback = filterAndSortByArrivalForecast([adjFading2, adjValbella]);
  assert.deepEqual(
    allFadingFallback.map((c) => c.id),
    ["smn_vab", "smn_sio"]
  );
});

test("CacheStore prunes stale keys on startup and evicts oldest on QuotaExceededError", () => {
  const nowSec = Date.now() / 1000;
  const backing = new Map([
    [
      "mis:v1:icon_ch:v2:47.37,8.54@2026-12-01T10:h10",
      JSON.stringify({ updatedAt: nowSec - 14400, value: { old: true } }),
    ],
    [
      "mis:v1:transit_now:v3:old",
      JSON.stringify({ updatedAt: nowSec - 600, expiresAt: nowSec - 60, value: { old: 2 } }),
    ],
    [
      "mis:v1:geocode:g1",
      JSON.stringify({ updatedAt: nowSec - 500, expiresAt: nowSec + 3600, value: "oldest" }),
    ],
    [
      "mis:v1:geocode:g2",
      JSON.stringify({ updatedAt: nowSec - 400, expiresAt: nowSec + 3600, value: "second" }),
    ],
    [
      "mis:v1:geocode:g3",
      JSON.stringify({ updatedAt: nowSec - 200, expiresAt: nowSec + 3600, value: "third" }),
    ],
    [
      "mis:v1:geocode:g4",
      JSON.stringify({ updatedAt: nowSec - 100, expiresAt: nowSec + 3600, value: "newest" }),
    ],
  ]);

  let maxItems = 10;
  const mockStorage = {
    get length() {
      return backing.size;
    },
    key(i) {
      return Array.from(backing.keys())[i] ?? null;
    },
    getItem(k) {
      return backing.has(k) ? backing.get(k) : null;
    },
    setItem(k, v) {
      if (!backing.has(k) && backing.size >= maxItems) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      backing.set(k, v);
    },
    removeItem(k) {
      backing.delete(k);
    },
  };

  const store = new CacheStore({ storage: mockStorage });
  // Startup prune should remove the two expired/stale entries immediately
  assert.equal(backing.size, 4);
  assert.equal(store.get("icon_ch", "v2:47.37,8.54@2026-12-01T10:h10"), null);
  assert.equal(store.get("transit_now", "v3:old"), null);
  assert.equal(store.get("geocode", "g1"), "oldest");

  // Trigger QuotaExceededError and verify oldest entries are evicted so the write persists
  maxItems = 4;
  store.set("elevation", "47.371,8.523", 413, 86400);
  assert.equal(store.get("elevation", "47.371,8.523"), 413);
  assert.equal(backing.has("mis:v1:geocode:g1"), false);
  assert.equal(backing.get("mis:v1:geocode:g4") !== undefined, true);
  assert.equal(JSON.parse(backing.get("mis:v1:elevation:47.371,8.523")).value, 413);
});

test("evaluateArrivalForecast filters night hours and normalizes partial sunset hour", () => {
  const zEpoch = (h, m = 0) =>
    Math.round(zurichDateTimeToUtc(2026, 12, 13, h, m).getTime() / 1000);
  const sunsetEpoch = zEpoch(16, 35); // 35 min into the trailing [16:00, 17:00] hour

  // Clear late afternoon: 28 min sun recorded during 35 min before sunset, then 0 after sunset
  const clearLateFc = {
    times_epoch: [zEpoch(16, 0), zEpoch(17, 0), zEpoch(18, 0)],
    sun_min_h: [55, 28, 0],
    cloud_pct: [10, 10, 10],
    precip_mm: [0, 0, 0],
    temp_c: [4, 3, 1],
  };

  const arrCloseToSunset = evaluateArrivalForecast(clearLateFc, zEpoch(16, 5), {
    sunsetEpochSec: sunsetEpoch,
  });
  assert.equal(arrCloseToSunset.trend, "sunny");
  assert.equal(arrCloseToSunset.sun_min_h, 48);

  const cloudyLateFc = {
    times_epoch: [zEpoch(16, 0), zEpoch(17, 0), zEpoch(18, 0)],
    sun_min_h: [0, 0, 0],
    cloud_pct: [95, 95, 95],
    precip_mm: [0, 0, 0],
    temp_c: [1, 0.5, 0],
  };
  const arrCloudy = evaluateArrivalForecast(cloudyLateFc, zEpoch(16, 5), {
    sunsetEpochSec: sunsetEpoch,
  });
  assert.equal(arrCloudy.trend, "fading");
  assert.equal(arrCloudy.sun_min_h, 0);
});

test("estimateOriginWeather separates foggy valley origin from sunny nearby peak", () => {
  const stations = [
    { abbr: "KLO", name: "Zürich Flughafen", lat: 47.48, lon: 8.536, elevation_m: 426, sun_min: 0, temp_c: 1.5, humidity_pct: 95, precip_mm: 0 },
    { abbr: "REH", name: "Zürich Affoltern", lat: 47.428, lon: 8.518, elevation_m: 444, sun_min: 0, temp_c: 1.2, humidity_pct: 96, precip_mm: 0 },
    { abbr: "UEB", name: "Uetliberg", lat: 47.3502, lon: 8.4914, elevation_m: 854, sun_min: 10, temp_c: 7.0, humidity_pct: 42, precip_mm: 0 },
  ];

  const valley = estimateOriginWeather(47.37, 8.51, stations, 415);
  assert.ok(valley.sun_min <= 0.5, `Expected foggy valley sun_min <= 0.5, got ${valley.sun_min}`);

  const peak = estimateOriginWeather(47.351, 8.492, stations, 860);
  assert.ok(peak.sun_min >= 9.5, `Expected sunny peak sun_min >= 9.5, got ${peak.sun_min}`);
});

test("CURATED_SPOTS Tier 1 fixes and seasonal winter closure filter", () => {
  const byId = Object.fromEntries(CURATED_SPOTS.map((s) => [s.id, s]));

  assert.equal(byId.saentis.sbb_station, "Säntis");
  assert.ok(Math.abs(byId.saentis.lat - 47.2493) < 0.005);
  assert.ok(Math.abs(byId.saentis.lon - 9.3421) < 0.005);
  assert.equal(byId.ebenalp.sbb_station, "Ebenalp");
  assert.equal(byId.kronberg.sbb_station, "Kronberg");
  assert.equal(byId.sattel_hochstuckli.sbb_station, "Sattel Mostelberg (Bergstat.)");
  assert.equal(byId.monte_generoso.sbb_station, "Monte Generoso Vetta");
  assert.equal(byId.bachtel.sbb_station, "Wernetshausen, Dorf");
  assert.ok(byId.bachtel.hike_min > 0 && byId.bachtel.hike_ascent_m > 0);
  assert.ok(byId.hoernli.hike_min > 0 && byId.napf.hike_ascent_m > 400);
  assert.ok(!byId.flumserberg.ticket_label.includes("GA inkl. (SeeJet"));

  const decDate = new Date("2026-12-13T10:00:00Z");
  const julDate = new Date("2026-07-15T10:00:00Z");
  assert.equal(isSpotSeasonallyClosed(byId.stanserhorn, decDate), true);
  assert.equal(isSpotSeasonallyClosed(byId.stanserhorn, julDate), false);
  assert.equal(isSpotSeasonallyClosed(byId.monte_generoso, decDate), true);
  assert.equal(isSpotSeasonallyClosed(byId.monte_generoso, julDate), false);
  assert.equal(isSpotSeasonallyClosed(byId.uetliberg, decDate), false);
});

test("classifyProductKind, Swiss stop acronym allowlist, and MOTIS circuit breaker", () => {
  assert.equal(classifyProductKind("AREAL_LIFT", "2730"), "cable");
  assert.equal(classifyProductKind("AERIAL_LIFT", "2730"), "cable");
  assert.equal(isForeignOrAllCapsStop("EPFL"), false);
  assert.equal(isForeignOrAllCapsStop("CERN"), false);
  assert.equal(isForeignOrAllCapsStop("ETH"), false);
  assert.equal(isForeignOrAllCapsStop("ZUERICH HB", "ch_8503000"), true);

  resetMotisCircuitBreaker();
  try {
    const reqUrl = "https://api.transitous.org/api/v1/plan?fromPlace=47,8";
    const t0 = 1_000_000;
    assert.deepEqual(
      _getMotisMirrorOrder(reqUrl, t0).map((x) => x.mirror),
      ["https://api.transitous.org", "https://europe.motis-project.de"]
    );

    // 1 failure keeps mirror healthy
    _recordMotisMirrorOutcome("https://api.transitous.org", false, t0);
    assert.equal(_getMotisMirrorOrder(reqUrl, t0 + 1000).length, 2);

    // 2nd failure trips circuit breaker -> skips first mirror for 60s
    _recordMotisMirrorOutcome("https://api.transitous.org", false, t0 + 2000);
    assert.deepEqual(
      _getMotisMirrorOrder(reqUrl, t0 + 5000).map((x) => x.mirror),
      ["https://europe.motis-project.de"]
    );

    // Cooldown expiry re-enables first mirror
    assert.deepEqual(
      _getMotisMirrorOrder(reqUrl, t0 + 70000).map((x) => x.mirror),
      ["https://api.transitous.org", "https://europe.motis-project.de"]
    );

    // Tripping both mirrors falls back to a single half-open probe
    _recordMotisMirrorOutcome("https://europe.motis-project.de", false, t0 + 3000);
    _recordMotisMirrorOutcome("https://europe.motis-project.de", false, t0 + 4000);
    assert.equal(_getMotisMirrorOrder(reqUrl, t0 + 5000).length, 1);
  } finally {
    resetMotisCircuitBreaker();
  }
});



