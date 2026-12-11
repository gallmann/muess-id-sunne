"""Hybrid live MeteoSwiss + ÖV sun-escape scoring & routing algorithm."""

from __future__ import annotations

import concurrent.futures
import math
import time
from typing import Any

from meteoswiss import (
    FORECAST_STORE,
    apply_fog_simulation,
    estimate_fog_ceiling,
    fetch_live_stations,
    get_solar_status,
)
from spots import CURATED_SPOTS
from transit_router import build_sbb_link, dist_km, plan_transit_now, reverse_geocode


def _compact_stations(stations: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out = []
    for s in stations:
        if s.get("sun_min") is None and s.get("temp_c") is None:
            continue
        out.append(
            {
                "abbr": s["abbr"],
                "name": s["name"],
                "canton": s["canton"],
                "elevation_m": int(round(s["elevation_m"])),
                "lat": round(s["lat"], 5),
                "lon": round(s["lon"], 5),
                "sun_min": s["sun_min"],
                "temp_c": s["temp_c"],
                "humidity_pct": s["humidity_pct"],
                "precip_mm": s["precip_mm"],
                "obs_local": s.get("obs_local", ""),
            }
        )
    return out


def _estimate_origin_weather(lat: float, lon: float, stations: list[dict[str, Any]]) -> dict[str, Any]:
    """Estimate current sunshine, temp, humidity near origin via inverse-distance weighting."""
    valid = [s for s in stations if s.get("sun_min") is not None]
    if not valid:
        return {"sun_min": None, "temp_c": None, "humidity_pct": None, "precip_mm": 0.0, "nearest_station": None}

    scored = []
    for s in valid:
        d = dist_km([lat, lon], [s["lat"], s["lon"]])
        # Prefer valley/low stations near origin over high mountain towers like UEB
        elev_penalty = max(0.0, s["elevation_m"] - 650.0) / 120.0
        scored.append((d + elev_penalty, d, s))

    scored.sort(key=lambda x: x[0])
    nearby = [item for item in scored if item[1] <= 30.0][:3]
    if not nearby:
        nearby = scored[:2]

    def wavg(field: str) -> float | None:
        num = 0.0
        den = 0.0
        for _, d, s in nearby:
            val = s.get(field)
            if val is None:
                continue
            w = 1.0 / max(1.0, d**1.5)
            num += w * float(val)
            den += w
        return round(num / den, 1) if den > 0 else None

    nearest = nearby[0][2]
    return {
        "sun_min": wavg("sun_min"),
        "temp_c": wavg("temp_c"),
        "humidity_pct": wavg("humidity_pct"),
        "precip_mm": wavg("precip_mm") or 0.0,
        "nearest_station": f"{nearest['name']} ({int(round(nearest['elevation_m']))}m)",
        "nearest_dist_km": round(nearby[0][1], 1),
    }


def _score_curated_spot(
    spot: dict[str, Any],
    stations_by_abbr: dict[str, dict[str, Any]],
    valid_stations: list[dict[str, Any]],
    fog_ceiling: dict[str, Any],
    simulate_fog: bool,
) -> dict[str, Any] | None:
    smn_code = spot.get("smn_station")
    direct = stations_by_abbr.get(smn_code) if smn_code else None
    if direct and direct.get("sun_min") is not None:
        sun_min = float(direct["sun_min"])
        temp_c = direct.get("temp_c")
        humidity_pct = direct.get("humidity_pct")
        precip_mm = direct.get("precip_mm") or 0.0
        source = "live_station"
        source_label = f"Live-Mässig {direct['name']}"
    else:
        elev = float(spot["elevation_m"])
        ceiling = fog_ceiling.get("ceiling_m") if fog_ceiling.get("detected") else None
        above_fog = ceiling is not None and elev >= ceiling + 60.0

        pool = valid_stations
        if above_fog and ceiling is not None:
            elevated = [
                s
                for s in valid_stations
                if s["elevation_m"] >= ceiling - 30.0
                and dist_km([spot["lat"], spot["lon"]], [s["lat"], s["lon"]]) <= 75.0
            ]
            if elevated:
                pool = elevated

        weights: list[tuple[float, dict[str, Any]]] = []
        max_radius = 75.0 if above_fog else 45.0
        for s in pool:
            d = dist_km([spot["lat"], spot["lon"]], [s["lat"], s["lon"]])
            if d > max_radius:
                continue
            dz = abs(s["elevation_m"] - elev)
            w = math.exp(-d / 28.0) * math.exp(-dz / 220.0)
            if w > 1e-4:
                weights.append((w, s))

        if not weights:
            # Fallback to 2 closest stations overall
            closest = sorted(
                valid_stations,
                key=lambda s: dist_km([spot["lat"], spot["lon"]], [s["lat"], s["lon"]]),
            )[:2]
            weights = [(1.0, s) for s in closest]

        def interp(field: str) -> float | None:
            num = sum(w * float(s[field]) for w, s in weights if s.get(field) is not None)
            den = sum(w for w, s in weights if s.get(field) is not None)
            return round(num / den, 1) if den > 0 else None

        sun_val = interp("sun_min")
        if sun_val is None:
            return None
        sun_min = sun_val
        temp_c = interp("temp_c")
        humidity_pct = interp("humidity_pct")
        precip_mm = interp("precip_mm") or 0.0
        source = "interpolated_above_fog" if above_fog else "interpolated"
        source_label = "Über em Näbel (MeteoSchweiz)" if above_fog else "MeteoSchweiz-Umfeld"

    forecast_2h = None if simulate_fog else FORECAST_STORE.get_forecast_sun_next_2h(
        spot["lat"], spot["lon"], float(spot["elevation_m"])
    )
    effective_sun = sun_min
    if forecast_2h is not None and forecast_2h < 15.0 and sun_min < 7.0:
        effective_sun = max(0.0, sun_min - 1.5)

    return {
        "id": spot["id"],
        "name": spot["name"],
        "canton": spot["canton"],
        "region": spot["region"],
        "elevation_m": int(round(spot["elevation_m"])),
        "lat": spot["lat"],
        "lon": spot["lon"],
        "sbb_station": spot["sbb_station"],
        "ticket_type": spot["ticket_type"],
        "ticket_label": spot["ticket_label"],
        "vibe": spot["vibe"],
        "sun_min": round(sun_min, 1),
        "effective_sun": round(effective_sun, 1),
        "forecast_2h_min": forecast_2h,
        "temp_c": round(temp_c, 1) if temp_c is not None else None,
        "humidity_pct": int(round(humidity_pct)) if humidity_pct is not None else None,
        "precip_mm": round(precip_mm, 1),
        "weather_source": source,
        "weather_source_label": source_label,
        "is_dynamic_smn": False,
    }


def _build_candidates(
    origin_lat: float,
    origin_lon: float,
    stations: list[dict[str, Any]],
    fog_ceiling: dict[str, Any],
    simulate_fog: bool,
) -> list[dict[str, Any]]:
    stations_by_abbr = {s["abbr"]: s for s in stations}
    valid_stations = [s for s in stations if s.get("sun_min") is not None]

    candidates: list[dict[str, Any]] = []
    for spot in CURATED_SPOTS:
        scored = _score_curated_spot(spot, stations_by_abbr, valid_stations, fog_ceiling, simulate_fog)
        if scored:
            scored["straight_km"] = round(dist_km([origin_lat, origin_lon], [scored["lat"], scored["lon"]]), 1)
            candidates.append(scored)

    # Add dynamic sunny SMN stations not already covered by a curated spot within 4 km
    for s in valid_stations:
        if s["sun_min"] < 5.0 or (s.get("precip_mm") or 0.0) >= 0.2 or s["elevation_m"] > 2550:
            continue
        if any(dist_km([s["lat"], s["lon"]], [c["lat"], c["lon"]]) < 4.0 for c in candidates):
            continue
        candidates.append(
            {
                "id": f"smn_{s['abbr'].lower()}",
                "name": s["name"],
                "canton": s["canton"],
                "region": "north" if s["lat"] >= 46.75 else "national",
                "elevation_m": int(round(s["elevation_m"])),
                "lat": s["lat"],
                "lon": s["lon"],
                "sbb_station": s["name"],
                "ticket_type": "ga",
                "ticket_label": "Standard ÖV / GA",
                "vibe": f"Live-Sunne gmässe bi de Station {s['name']} ({s['abbr']}).",
                "sun_min": round(float(s["sun_min"]), 1),
                "effective_sun": round(float(s["sun_min"]), 1),
                "forecast_2h_min": None if simulate_fog else FORECAST_STORE.get_forecast_sun_next_2h(
                    s["lat"], s["lon"], s["elevation_m"]
                ),
                "temp_c": round(float(s["temp_c"]), 1) if s.get("temp_c") is not None else None,
                "humidity_pct": int(round(float(s["humidity_pct"]))) if s.get("humidity_pct") is not None else None,
                "precip_mm": round(float(s.get("precip_mm") or 0.0), 1),
                "weather_source": "live_station",
                "weather_source_label": f"Live-Mässig {s['name']}",
                "is_dynamic_smn": True,
                "straight_km": round(dist_km([origin_lat, origin_lon], [s["lat"], s["lon"]]), 1),
            }
        )

    return candidates


def _sanitize_itinerary_labels(itin: dict[str, Any], origin_label: str, dest_label: str) -> dict[str, Any]:
    """Replace MOTIS generic START/END placeholders with human-readable origin and destination names."""
    out = dict(itin)
    clean_legs: list[dict[str, Any]] = []
    for leg in itin.get("legs") or []:
        l = dict(leg)
        fr = str(l.get("from") or "")
        to = str(l.get("to") or "")
        if fr.upper() in ("START", "ORIGIN"):
            l["from"] = origin_label
        if to.upper() in ("END", "DESTINATION"):
            l["to"] = dest_label
        clean_legs.append(l)
    out["legs"] = clean_legs
    if out.get("first_transit"):
        ft = dict(out["first_transit"])
        if str(ft.get("from") or "").upper() in ("START", "ORIGIN"):
            ft["from"] = origin_label
        out["first_transit"] = ft
    return out


def _route_candidate(
    cand: dict[str, Any],
    origin_lat: float,
    origin_lon: float,
    origin_station: str,
    origin_label: str,
    now_epoch: float,
) -> dict[str, Any] | None:
    target_lat = cand["lat"]
    target_lon = cand["lon"]
    sbb_dest = cand["sbb_station"]

    if cand.get("is_dynamic_smn"):
        nearest = reverse_geocode(target_lat, target_lon)
        dist_m = nearest.get("distance_m")
        if dist_m is None or dist_m > 3500:
            return None
        sbb_dest = nearest["station_name"]
        target_lat = nearest["lat"]
        target_lon = nearest["lon"]

    itin = plan_transit_now(
        origin_lat,
        origin_lon,
        target_lat,
        target_lon,
        sbb_dest_name=sbb_dest,
        fr_station_name=origin_station,
        max_walk_s=2400,
    )
    if not itin:
        return None

    itin = _sanitize_itinerary_labels(itin, origin_label, cand["name"])

    end_ep = itin.get("end_epoch") or (now_epoch + itin["duration_s"])
    minutes_from_now = max(1, int(round((end_ep - now_epoch) / 60.0)))
    wait_min = max(0, int(round(((itin.get("start_epoch") or now_epoch) - now_epoch) / 60.0)))

    rank_score = minutes_from_now - (cand["effective_sun"] * 1.2) + (itin["transfers"] * 3.0)

    enriched = dict(cand)
    enriched["sbb_station"] = sbb_dest
    enriched["sbb_url"] = build_sbb_link(origin_station, sbb_dest)
    enriched["minutes_from_now"] = minutes_from_now
    enriched["wait_min"] = wait_min
    enriched["rank_score"] = round(rank_score, 2)
    enriched["itinerary"] = itin
    return enriched


def _route_batch(
    pool: list[dict[str, Any]],
    origin_lat: float,
    origin_lon: float,
    origin_station: str,
    origin_label: str,
    now_epoch: float,
    max_minutes_from_now: int | None = None,
) -> list[dict[str, Any]]:
    if not pool:
        return []
    results: list[dict[str, Any]] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as ex:
        futs = [
            ex.submit(
                _route_candidate,
                cand,
                origin_lat,
                origin_lon,
                origin_station,
                origin_label,
                now_epoch,
            )
            for cand in pool
        ]
        for fut in concurrent.futures.as_completed(futs):
            try:
                res = fut.result()
            except Exception:
                res = None
            if not res:
                continue
            if max_minutes_from_now is not None and res["minutes_from_now"] > max_minutes_from_now:
                continue
            results.append(res)
    results.sort(key=lambda r: (r["rank_score"], r["minutes_from_now"]))
    return results


def find_sun_escape(
    lat: float,
    lon: float,
    label: str | None = None,
    force_search: bool = False,
    simulate_fog: bool = False,
) -> dict[str, Any]:
    """Find the fastest live ÖV route out of the fog from (lat, lon)."""
    rev = reverse_geocode(lat, lon)
    origin_station = rev.get("station_name") or f"{lat:.4f},{lon:.4f}"
    origin_label = (label or "").strip() or rev.get("name") or origin_station

    origin = {
        "label": origin_label,
        "station_name": origin_station,
        "lat": round(lat, 5),
        "lon": round(lon, 5),
    }

    stations = fetch_live_stations()
    if simulate_fog:
        stations = apply_fog_simulation(stations, ceiling_m=820.0)

    obs_times = [s["obs_local"] for s in stations if s.get("obs_local")]
    obs_time_local = max(obs_times) if obs_times else ""
    compact_stations = _compact_stations(stations)

    solar = get_solar_status(lat, lon)
    if not simulate_fog and (solar["is_night"] or solar["too_close_to_sunset"]):
        if solar["is_night"]:
            msg = (
                f"Es isch Nacht, du Held! D'Sunne isch scho lang im Bett "
                f"(Sunneufgang morn am {solar['sunrise_local'] or 'Morge'}). "
                f"Mach der lieber es Fondue oder schalt unde de Test-Modus ii."
            )
        else:
            msg = (
                f"Bis du dört bisch, isch d'Sunne scho wäg — sie gaht hüt scho am "
                f"{solar['sunset_local']} under (no {max(0, solar['minutes_to_sunset'])} Min). "
                f"Morn wieder, oder probier de Test-Modus unde!"
            )
        return {
            "status": "night",
            "simulate_fog": simulate_fog,
            "obs_time_local": obs_time_local,
            "origin": origin,
            "solar": solar,
            "message": msg,
            "stations": compact_stations,
        }

    origin_weather = _estimate_origin_weather(lat, lon, stations)
    fog_ceiling = estimate_fog_ceiling(stations)

    if (
        not force_search
        and not simulate_fog
        and origin_weather.get("sun_min") is not None
        and origin_weather["sun_min"] >= 6.0
        and (origin_weather.get("precip_mm") or 0.0) < 0.1
    ):
        return {
            "status": "already_sunny",
            "simulate_fog": simulate_fog,
            "obs_time_local": obs_time_local,
            "origin": origin,
            "origin_weather": origin_weather,
            "fog_ceiling": fog_ceiling,
            "solar": solar,
            "message": (
                f"Lueg mol usem Fänschter — bi dir ({origin_label}) schiint d'Sunne grad scho "
                f"({int(round(origin_weather['sun_min']))}/10 Min)! Oder willsch glich no wiiter ufe?"
            ),
            "stations": compact_stations,
        }

    candidates = _build_candidates(lat, lon, stations, fog_ceiling, simulate_fog)
    now_epoch = time.time()

    # Tier 1: genuinely sunny (>= 5/10 min), Tier 2 fallback: partly sunny (>= 3/10 min)
    sunny_pool = [c for c in candidates if c["effective_sun"] >= 5.0 and c["precip_mm"] < 0.2]
    if not sunny_pool:
        sunny_pool = [c for c in candidates if c["effective_sun"] >= 3.0 and c["precip_mm"] < 0.2]

    north_pool = [c for c in sunny_pool if c["region"] == "north" or c["straight_km"] <= 95.0]
    north_pool.sort(key=lambda c: (c["straight_km"] - c["effective_sun"] * 2.5))

    routed = _route_batch(
        north_pool[:10],
        lat,
        lon,
        origin_station,
        origin_label,
        now_epoch,
        max_minutes_from_now=165,
    )

    expanded_national = False
    if not routed and sunny_pool:
        expanded_national = True
        national_pool = [c for c in sunny_pool if c not in north_pool[:10]]
        national_pool.sort(key=lambda c: (c["straight_km"] - c["effective_sun"] * 4.0))
        routed = _route_batch(
            national_pool[:8],
            lat,
            lon,
            origin_station,
            origin_label,
            now_epoch,
            max_minutes_from_now=None,
        )

    if not routed:
        return {
            "status": "no_sun_anywhere",
            "simulate_fog": simulate_fog,
            "obs_time_local": obs_time_local,
            "origin": origin,
            "origin_weather": origin_weather,
            "fog_ceiling": fog_ceiling,
            "solar": solar,
            "message": (
                "Katastrophe: I de ganze Schwiiz isch grad alles grau i grau — vo Schaffhuuse bis is Tessin. "
                "Blieb dihei, koch en Tee oder mach es Fondue!"
            ),
            "stations": compact_stations,
        }

    return {
        "status": "found",
        "expanded_national": expanded_national,
        "simulate_fog": simulate_fog,
        "obs_time_local": obs_time_local,
        "origin": origin,
        "origin_weather": origin_weather,
        "fog_ceiling": fog_ceiling,
        "solar": solar,
        "best": routed[0],
        "alternatives": routed[1:5],
        "stations": compact_stations,
    }
