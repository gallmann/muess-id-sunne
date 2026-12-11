"""MeteoSwiss Open Data client, solar position calculator, fog ceiling estimator, and fog simulator."""

from __future__ import annotations

import copy
import csv
import datetime
import io
import json
import math
import threading
import urllib.error
import urllib.request
from typing import Any
from zoneinfo import ZoneInfo

from cache import GLOBAL_CACHE

ZURICH_TZ = ZoneInfo("Europe/Zurich")
UTC_TZ = ZoneInfo("UTC")

USER_AGENT = "muess-id-sunne/1.0"
SMN_META_URL = "https://data.geo.admin.ch/ch.meteoschweiz.ogd-smn/ogd-smn_meta_stations.csv"
VQHA80_URL = "https://data.geo.admin.ch/ch.meteoschweiz.messwerte-aktuell/VQHA80.csv"
FORECAST_META_POINT_URL = (
    "https://data.geo.admin.ch/ch.meteoschweiz.ogd-local-forecasting/ogd-local-forecasting_meta_point.csv"
)
FORECAST_ITEM_URL_TMPL = (
    "https://data.geo.admin.ch/api/stac/v1/collections/ch.meteoschweiz.ogd-local-forecasting/items/{ymd}-ch"
)


def _http_get_bytes(url: str, timeout: int = 12) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def _parse_float(val: str | None) -> float | None:
    if val is None:
        return None
    s = val.strip()
    if not s or s == "-":
        return None
    try:
        return float(s)
    except ValueError:
        return None


def _dist_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    mean_lat = math.radians((lat1 + lat2) * 0.5)
    dlat = (lat2 - lat1) * 111.32
    dlon = (lon2 - lon1) * 111.32 * math.cos(mean_lat)
    return math.hypot(dlat, dlon)


def fetch_station_metadata() -> dict[str, dict[str, Any]]:
    """Fetch and cache SwissMetNet station metadata (decoded as latin-1)."""
    cached = GLOBAL_CACHE.get("meteoswiss", "smn_meta_v1", ttl_seconds=86400 * 7)
    if cached is not None:
        return cached

    raw = _http_get_bytes(SMN_META_URL, timeout=15).decode("latin-1")
    meta: dict[str, dict[str, Any]] = {}
    reader = csv.DictReader(io.StringIO(raw), delimiter=";")
    for row in reader:
        abbr = (row.get("station_abbr") or "").strip()
        lat = _parse_float(row.get("station_coordinates_wgs84_lat"))
        lon = _parse_float(row.get("station_coordinates_wgs84_lon"))
        elev = _parse_float(row.get("station_height_masl"))
        if not abbr or lat is None or lon is None or elev is None:
            continue
        meta[abbr] = {
            "abbr": abbr,
            "name": (row.get("station_name") or abbr).strip(),
            "canton": (row.get("station_canton") or "").strip(),
            "elevation_m": elev,
            "lat": lat,
            "lon": lon,
        }

    if meta:
        GLOBAL_CACHE.set("meteoswiss", "smn_meta_v1", meta)
    return meta


def _parse_obs_timestamp(ts_str: str) -> tuple[str, str]:
    """Convert VQHA80 UTC timestamp YYYYMMDDHHMM to (utc_iso, zurich_hhmm)."""
    s = (ts_str or "").strip()
    if len(s) != 12 or not s.isdigit():
        return "", ""
    dt_utc = datetime.datetime(
        int(s[0:4]),
        int(s[4:6]),
        int(s[6:8]),
        int(s[8:10]),
        int(s[10:12]),
        tzinfo=UTC_TZ,
    )
    dt_local = dt_utc.astimezone(ZURICH_TZ)
    return dt_utc.strftime("%Y-%m-%dT%H:%M:%SZ"), dt_local.strftime("%H:%M")


def fetch_live_stations() -> list[dict[str, Any]]:
    """Fetch live 10-minute SwissMetNet measurements joined with station metadata."""
    cached = GLOBAL_CACHE.get("meteoswiss", "live_stations_v1", ttl_seconds=300)
    if cached is not None:
        return cached

    meta = fetch_station_metadata()
    raw = _http_get_bytes(VQHA80_URL, timeout=15).decode("utf-8", errors="replace")
    stations: list[dict[str, Any]] = []
    reader = csv.DictReader(io.StringIO(raw), delimiter=";")

    for row in reader:
        abbr = (row.get("Station/Location") or "").strip()
        m = meta.get(abbr)
        if not m:
            continue

        sun_min = _parse_float(row.get("sre000z0"))
        radiation_wm2 = _parse_float(row.get("gre000z0"))
        temp_c = _parse_float(row.get("tre200s0"))
        if temp_c is None:
            temp_c = _parse_float(row.get("ta1tows0"))
        humidity_pct = _parse_float(row.get("ure200s0"))
        if humidity_pct is None:
            humidity_pct = _parse_float(row.get("uretows0"))
        precip_mm = _parse_float(row.get("rre150z0"))
        wind_kmh = _parse_float(row.get("fu3010z0"))
        if wind_kmh is None:
            wind_kmh = _parse_float(row.get("fu3towz0"))

        obs_utc, obs_local = _parse_obs_timestamp(row.get("Date") or "")
        stations.append(
            {
                "abbr": abbr,
                "name": m["name"],
                "canton": m["canton"],
                "elevation_m": m["elevation_m"],
                "lat": m["lat"],
                "lon": m["lon"],
                "sun_min": sun_min,
                "radiation_wm2": radiation_wm2,
                "temp_c": temp_c,
                "humidity_pct": humidity_pct,
                "precip_mm": precip_mm,
                "wind_kmh": wind_kmh,
                "obs_ts_utc": obs_utc,
                "obs_local": obs_local,
            }
        )

    if stations:
        GLOBAL_CACHE.set("meteoswiss", "live_stations_v1", stations)
    return stations


def _solar_elevation_deg(lat_deg: float, lon_deg: float, dt_utc: datetime.datetime) -> float:
    """Compute approximate solar elevation angle in degrees for a UTC datetime."""
    if dt_utc.tzinfo is None:
        dt_utc = dt_utc.replace(tzinfo=UTC_TZ)
    else:
        dt_utc = dt_utc.astimezone(UTC_TZ)

    day_of_year = dt_utc.timetuple().tm_yday
    hour_utc = dt_utc.hour + dt_utc.minute / 60.0 + dt_utc.second / 3600.0

    # Fractional year (radians)
    gamma = 2.0 * math.pi / 365.0 * (day_of_year - 1 + (hour_utc - 12.0) / 24.0)

    # Equation of time (minutes) and solar declination (radians)
    eqtime = 229.18 * (
        0.000075
        + 0.001868 * math.cos(gamma)
        - 0.032077 * math.sin(gamma)
        - 0.014615 * math.cos(2 * gamma)
        - 0.040849 * math.sin(2 * gamma)
    )
    decl = (
        0.006918
        - 0.399912 * math.cos(gamma)
        + 0.070257 * math.sin(gamma)
        - 0.006758 * math.cos(2 * gamma)
        + 0.000907 * math.sin(2 * gamma)
        - 0.002697 * math.cos(3 * gamma)
        + 0.00148 * math.sin(3 * gamma)
    )

    time_offset = eqtime + 4.0 * lon_deg
    tst = hour_utc * 60.0 + time_offset
    ha_rad = math.radians((tst / 4.0) - 180.0)
    lat_rad = math.radians(lat_deg)

    cos_zenith = math.sin(lat_rad) * math.sin(decl) + math.cos(lat_rad) * math.cos(decl) * math.cos(ha_rad)
    cos_zenith = max(-1.0, min(1.0, cos_zenith))
    zenith_deg = math.degrees(math.acos(cos_zenith))
    return 90.0 - zenith_deg


def get_solar_status(
    lat: float = 47.38,
    lon: float = 8.54,
    dt_utc: datetime.datetime | None = None,
) -> dict[str, Any]:
    """Return solar elevation, daylight window, and sunset/sunrise estimates in Europe/Zurich."""
    now_utc = dt_utc.astimezone(UTC_TZ) if dt_utc else datetime.datetime.now(UTC_TZ)
    elev_now = _solar_elevation_deg(lat, lon, now_utc)
    elev_45 = _solar_elevation_deg(lat, lon, now_utc + datetime.timedelta(minutes=45))

    local_now = now_utc.astimezone(ZURICH_TZ)
    local_midnight = local_now.replace(hour=0, minute=0, second=0, microsecond=0)

    # Scan today's solar curve at 5-min resolution to find sunrise & sunset crossings (0 deg)
    sunrise_dt: datetime.datetime | None = None
    sunset_dt: datetime.datetime | None = None
    prev_elev = None
    for m in range(0, 24 * 60 + 5, 5):
        cand_local = local_midnight + datetime.timedelta(minutes=m)
        cand_elev = _solar_elevation_deg(lat, lon, cand_local.astimezone(UTC_TZ))
        if prev_elev is not None:
            if prev_elev < -0.5 <= cand_elev and sunrise_dt is None:
                sunrise_dt = cand_local
            if prev_elev >= -0.5 > cand_elev:
                sunset_dt = cand_local
        prev_elev = cand_elev

    if sunset_dt is not None:
        minutes_to_sunset = int(round((sunset_dt - local_now).total_seconds() / 60.0))
    else:
        minutes_to_sunset = 0

    # If sunset already passed today, find tomorrow's sunrise
    next_sunrise = sunrise_dt
    if sunrise_dt is not None and local_now > sunrise_dt and elev_now < -1.0:
        tomorrow_mid = local_midnight + datetime.timedelta(days=1)
        prev_e = None
        for m in range(4 * 60, 11 * 60, 5):
            cand_local = tomorrow_mid + datetime.timedelta(minutes=m)
            cand_e = _solar_elevation_deg(lat, lon, cand_local.astimezone(UTC_TZ))
            if prev_e is not None and prev_e < -0.5 <= cand_e:
                next_sunrise = cand_local
                break
            prev_e = cand_e

    is_night = elev_now < -1.0
    too_close_to_sunset = (not is_night) and (minutes_to_sunset < 25)

    return {
        "elevation_deg": round(elev_now, 1),
        "elevation_45m_deg": round(elev_45, 1),
        "is_night": is_night,
        "too_close_to_sunset": too_close_to_sunset,
        "minutes_to_sunset": minutes_to_sunset,
        "sunset_local": sunset_dt.strftime("%H:%M") if sunset_dt else "",
        "sunrise_local": next_sunrise.strftime("%H:%M") if next_sunrise else "",
    }


def estimate_fog_ceiling(stations: list[dict[str, Any]]) -> dict[str, Any]:
    """Estimate Hochnebel ceiling in Northern Switzerland / Mittelland."""
    north = [s for s in stations if s["lat"] >= 46.85 and s.get("sun_min") is not None]
    foggy_low = [
        s
        for s in north
        if s["sun_min"] <= 1.0
        and (s.get("humidity_pct") is None or s["humidity_pct"] >= 80.0)
        and (s.get("precip_mm") is None or s["precip_mm"] < 0.2)
    ]
    sunny_high = [s for s in north if s["sun_min"] >= 5.0]

    if len(foggy_low) < 3 or len(sunny_high) < 2:
        return {
            "detected": False,
            "ceiling_m": None,
            "foggy_count": len(foggy_low),
            "sunny_high_count": len(sunny_high),
        }

    # Find highest foggy station that still sits clearly below the lowest sunny stations
    sunny_elevs = sorted(s["elevation_m"] for s in sunny_high)
    min_sunny_elev = sunny_elevs[0]
    foggy_below_sunny = [s["elevation_m"] for s in foggy_low if s["elevation_m"] < min_sunny_elev + 100]

    if not foggy_below_sunny or min_sunny_elev < 550:
        return {
            "detected": False,
            "ceiling_m": None,
            "foggy_count": len(foggy_low),
            "sunny_high_count": len(sunny_high),
        }

    max_foggy_elev = max(foggy_below_sunny)
    # Require genuine altitude separation or inversion signature
    if min_sunny_elev <= max_foggy_elev - 150:
        return {
            "detected": False,
            "ceiling_m": None,
            "foggy_count": len(foggy_low),
            "sunny_high_count": len(sunny_high),
        }

    raw_ceiling = (max_foggy_elev + min_sunny_elev) * 0.5
    ceiling_m = int(round(raw_ceiling / 50.0) * 50)
    return {
        "detected": True,
        "ceiling_m": ceiling_m,
        "foggy_count": len(foggy_low),
        "sunny_high_count": len(sunny_high),
    }


def apply_fog_simulation(stations: list[dict[str, Any]], ceiling_m: float = 820.0) -> list[dict[str, Any]]:
    """Simulate a classic Swiss Hochnebel day with fog ceiling at ~820 m in Northern CH."""
    sim = copy.deepcopy(stations)
    for stn in sim:
        elev = stn["elevation_m"]
        if stn["lat"] >= 46.75:
            if elev < ceiling_m:
                stn["sun_min"] = 0.0
                stn["radiation_wm2"] = 18.0
                stn["humidity_pct"] = 96.0
                stn["temp_c"] = 2.1
                stn["precip_mm"] = 0.0
            else:
                stn["sun_min"] = 10.0 if elev >= 1000 else 9.0
                stn["radiation_wm2"] = 245.0
                stn["humidity_pct"] = 46.0
                stn["temp_c"] = round(7.5 - max(0.0, elev - 900.0) * 0.004, 1)
                stn["precip_mm"] = 0.0
        else:
            stn["sun_min"] = 10.0
            stn["radiation_wm2"] = 260.0
            stn["humidity_pct"] = 42.0
            stn["temp_c"] = 10.5
            stn["precip_mm"] = 0.0
    return sim


class ForecastStore:
    """Non-blocking background loader for MeteoSwiss hourly local sunshine forecasts."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._points: list[dict[str, Any]] = []
        self._sun_by_point: dict[str, dict[str, float]] = {}
        self._loaded = False
        self._started = False

    def start_background_loader(self, target_coords: list[tuple[float, float]]) -> None:
        with self._lock:
            if self._started:
                return
            self._started = True
        t = threading.Thread(target=self._run_loader, args=(target_coords,), daemon=True)
        t.start()

    def _load_forecast_points(self) -> list[dict[str, Any]]:
        cached = GLOBAL_CACHE.get("meteoswiss", "fc_points_v1", ttl_seconds=86400 * 30)
        if cached is not None:
            return cached

        raw = _http_get_bytes(FORECAST_META_POINT_URL, timeout=15).decode("latin-1")
        points: list[dict[str, Any]] = []
        for row in csv.DictReader(io.StringIO(raw), delimiter=";"):
            pid = (row.get("point_id") or "").strip()
            lat = _parse_float(row.get("point_coordinates_wgs84_lat"))
            lon = _parse_float(row.get("point_coordinates_wgs84_lon"))
            elev = _parse_float(row.get("point_height_masl"))
            if not pid or lat is None or lon is None or elev is None:
                continue
            points.append(
                {
                    "id": pid,
                    "abbr": (row.get("station_abbr") or "").strip(),
                    "lat": lat,
                    "lon": lon,
                    "elev": elev,
                }
            )
        if points:
            GLOBAL_CACHE.set("meteoswiss", "fc_points_v1", points)
        return points

    def _find_latest_sre_url(self) -> str | None:
        now_utc = datetime.datetime.now(UTC_TZ)
        for delta_days in (0, 1):
            ymd = (now_utc - datetime.timedelta(days=delta_days)).strftime("%Y%m%d")
            url = FORECAST_ITEM_URL_TMPL.format(ymd=ymd)
            try:
                data = json.loads(_http_get_bytes(url, timeout=12).decode("utf-8"))
                assets = data.get("assets") or {}
                sre_keys = sorted(k for k in assets.keys() if k.endswith(".sre000h0.csv"))
                if sre_keys:
                    return assets[sre_keys[-1]].get("href")
            except Exception:
                continue
        return None

    def _run_loader(self, target_coords: list[tuple[float, float]]) -> None:
        try:
            points = self._load_forecast_points()
            if not points:
                return

            # Keep only forecast points that are SMN stations or within 7 km of a curated spot
            relevant_ids: set[str] = set()
            relevant_points: list[dict[str, Any]] = []
            for p in points:
                if p["abbr"]:
                    relevant_ids.add(p["id"])
                    relevant_points.append(p)
                    continue
                for tlat, tlon in target_coords:
                    if abs(p["lat"] - tlat) < 0.08 and abs(p["lon"] - tlon) < 0.11:
                        if _dist_km(p["lat"], p["lon"], tlat, tlon) <= 7.0:
                            relevant_ids.add(p["id"])
                            relevant_points.append(p)
                            break

            now_utc = datetime.datetime.now(UTC_TZ)
            hour_bucket = now_utc.strftime("%Y%m%d%H")
            cache_key = f"fc_sun_{hour_bucket}"
            cached_sun = GLOBAL_CACHE.get("meteoswiss", cache_key, ttl_seconds=3300)
            if cached_sun is not None:
                with self._lock:
                    self._points = relevant_points
                    self._sun_by_point = cached_sun
                    self._loaded = True
                return

            sre_url = self._find_latest_sre_url()
            if not sre_url:
                return

            # Only retain forecast hours from current hour through +4h
            wanted_hours = {
                (now_utc + datetime.timedelta(hours=h)).strftime("%Y%m%d%H00") for h in range(0, 5)
            }

            sun_map: dict[str, dict[str, float]] = {}
            req = urllib.request.Request(sre_url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=25) as resp:
                # Stream line by line so the ~30MB CSV never inflates memory
                for raw_line in resp:
                    line = raw_line.decode("ascii", errors="ignore").strip()
                    if not line or line.startswith("point_id"):
                        continue
                    parts = line.split(";")
                    if len(parts) < 4:
                        continue
                    pid, _, date_str, val_str = parts[0], parts[1], parts[2], parts[3]
                    if pid not in relevant_ids or date_str not in wanted_hours:
                        continue
                    val = _parse_float(val_str)
                    if val is not None:
                        sun_map.setdefault(pid, {})[date_str] = val

            if sun_map:
                GLOBAL_CACHE.set("meteoswiss", cache_key, sun_map)
                with self._lock:
                    self._points = relevant_points
                    self._sun_by_point = sun_map
                    self._loaded = True
        except Exception:
            # Degrade gracefully; live 10-min observations remain authoritative
            return

    def get_forecast_sun_next_2h(self, lat: float, lon: float, elev_m: float) -> float | None:
        """Return average forecast sunshine (0-60 min/h) over the next 2 hours, or None if not loaded."""
        with self._lock:
            if not self._loaded or not self._points:
                return None
            points = self._points
            sun_by_point = self._sun_by_point

        now_utc = datetime.datetime.now(UTC_TZ)
        next_hours = [
            (now_utc + datetime.timedelta(hours=1)).strftime("%Y%m%d%H00"),
            (now_utc + datetime.timedelta(hours=2)).strftime("%Y%m%d%H00"),
        ]

        best_pid: str | None = None
        best_score = float("inf")
        for p in points:
            if p["id"] not in sun_by_point:
                continue
            d_km = _dist_km(lat, lon, p["lat"], p["lon"])
            if d_km > 12.0:
                continue
            dz = abs(p["elev"] - elev_m)
            score = d_km + dz / 120.0
            if score < best_score:
                best_score = score
                best_pid = p["id"]

        if best_pid is None:
            return None

        vals = [sun_by_point[best_pid][h] for h in next_hours if h in sun_by_point[best_pid]]
        if not vals:
            return None
        return round(sum(vals) / len(vals), 1)


FORECAST_STORE = ForecastStore()


def start_background_forecast_loader(target_coords: list[tuple[float, float]]) -> None:
    FORECAST_STORE.start_background_loader(target_coords)
