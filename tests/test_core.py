"""Unit and live-API integration tests for Muess id Sunne."""

from __future__ import annotations

import datetime
import unittest
from zoneinfo import ZoneInfo

from meteoswiss import apply_fog_simulation, estimate_fog_ceiling, get_solar_status
from sun_finder import _sanitize_itinerary_labels, find_sun_escape
from transit_router import _parse_motis_itinerary, decode_polyline, fmt_duration, geocode_suggestions

UTC_TZ = ZoneInfo("UTC")


class UnitTests(unittest.TestCase):
    def test_solar_elevation_midday_vs_midnight(self) -> None:
        # June 21 midday UTC in Zurich -> high sun; midnight UTC -> night
        midday = datetime.datetime(2026, 6, 21, 11, 30, tzinfo=UTC_TZ)
        midnight = datetime.datetime(2026, 6, 21, 23, 30, tzinfo=UTC_TZ)
        st_day = get_solar_status(47.38, 8.54, dt_utc=midday)
        st_night = get_solar_status(47.38, 8.54, dt_utc=midnight)
        self.assertFalse(st_day["is_night"])
        self.assertGreater(st_day["elevation_deg"], 50.0)
        self.assertTrue(st_night["is_night"])
        self.assertLess(st_night["elevation_deg"], -10.0)

    def test_fog_ceiling_estimator_inversion_vs_overcast(self) -> None:
        inversion_stations = [
            {"abbr": "KLO", "lat": 47.48, "elevation_m": 426, "sun_min": 0.0, "humidity_pct": 94.0, "precip_mm": 0.0},
            {"abbr": "SHA", "lat": 47.69, "elevation_m": 438, "sun_min": 0.0, "humidity_pct": 92.0, "precip_mm": 0.0},
            {"abbr": "REH", "lat": 47.43, "elevation_m": 444, "sun_min": 0.0, "humidity_pct": 95.0, "precip_mm": 0.0},
            {"abbr": "UEB", "lat": 47.35, "elevation_m": 854, "sun_min": 10.0, "humidity_pct": 45.0, "precip_mm": 0.0},
            {"abbr": "HOE", "lat": 47.37, "elevation_m": 1133, "sun_min": 10.0, "humidity_pct": 40.0, "precip_mm": 0.0},
        ]
        res = estimate_fog_ceiling(inversion_stations)
        self.assertTrue(res["detected"])
        self.assertIsNotNone(res["ceiling_m"])
        self.assertGreaterEqual(res["ceiling_m"], 550)
        self.assertLessEqual(res["ceiling_m"], 800)

        overcast_stations = [
            {"abbr": "KLO", "lat": 47.48, "elevation_m": 426, "sun_min": 0.0, "humidity_pct": 94.0, "precip_mm": 0.0},
            {"abbr": "SHA", "lat": 47.69, "elevation_m": 438, "sun_min": 0.0, "humidity_pct": 92.0, "precip_mm": 0.0},
            {"abbr": "REH", "lat": 47.43, "elevation_m": 444, "sun_min": 0.0, "humidity_pct": 95.0, "precip_mm": 0.0},
            {"abbr": "UEB", "lat": 47.35, "elevation_m": 854, "sun_min": 0.0, "humidity_pct": 98.0, "precip_mm": 0.0},
            {"abbr": "SAE", "lat": 47.25, "elevation_m": 2501, "sun_min": 0.0, "humidity_pct": 99.0, "precip_mm": 0.0},
        ]
        res_overcast = estimate_fog_ceiling(overcast_stations)
        self.assertFalse(res_overcast["detected"])
        self.assertIsNone(res_overcast["ceiling_m"])

    def test_apply_fog_simulation_threshold(self) -> None:
        sample = [
            {"abbr": "KLO", "lat": 47.48, "elevation_m": 426.0, "sun_min": 8.0, "humidity_pct": 50.0, "temp_c": 10.0},
            {"abbr": "UEB", "lat": 47.35, "elevation_m": 854.0, "sun_min": 0.0, "humidity_pct": 95.0, "temp_c": 2.0},
            {"abbr": "OTL", "lat": 46.17, "elevation_m": 367.0, "sun_min": 0.0, "humidity_pct": 90.0, "temp_c": 5.0},
        ]
        sim = apply_fog_simulation(sample, ceiling_m=820.0)
        self.assertEqual(sim[0]["sun_min"], 0.0)
        self.assertGreaterEqual(sim[1]["sun_min"], 9.0)
        self.assertEqual(sim[2]["sun_min"], 10.0)
        # Ensure input was not mutated
        self.assertEqual(sample[0]["sun_min"], 8.0)

    def test_polyline_and_duration_formatting(self) -> None:
        self.assertEqual(fmt_duration(600), "10 Min")
        self.assertEqual(fmt_duration(3600), "1h")
        self.assertEqual(fmt_duration(5400), "1h 30m")
        pts = decode_polyline("", precision=7)
        self.assertEqual(pts, [])
        # Standard precision-5 polyline "_p~iF~ps|U_ulLnnqC" -> [38.5, -120.2], [40.7, -120.95]
        pts5 = decode_polyline("_p~iF~ps|U_ulLnnqC", precision=5)
        self.assertEqual(len(pts5), 2)
        self.assertAlmostEqual(pts5[0][0], 38.5, places=3)
        self.assertAlmostEqual(pts5[0][1], -120.2, places=3)

    def test_parse_motis_itinerary_sbb_metadata(self) -> None:
        raw_itin = {
            "startTime": "2026-12-11T09:07:00Z",
            "endTime": "2026-12-11T12:02:00Z",
            "duration": 10500,
            "legs": [
                {
                    "mode": "WALK",
                    "from": {"name": "START", "lat": 47.69, "lon": 8.63},
                    "to": {"name": "Schaffhausen", "track": "3", "lat": 47.698, "lon": 8.633},
                    "startTime": "2026-12-11T09:07:00Z",
                    "endTime": "2026-12-11T09:17:00Z",
                    "duration": 600,
                    "distance": 750.4,
                },
                {
                    "mode": "REGIONAL_RAIL",
                    "routeShortName": "RE48",
                    "headsign": "Zürich HB",
                    "from": {"name": "Schaffhausen", "track": "3", "lat": 47.698, "lon": 8.633},
                    "to": {"name": "Zürich HB", "track": "6", "lat": 47.378, "lon": 8.540},
                    "startTime": "2026-12-11T09:17:00Z",
                    "endTime": "2026-12-11T09:55:00Z",
                    "duration": 2280,
                },
                {
                    "mode": "WALK",
                    "from": {"name": "Zürich HB", "track": "6", "lat": 47.378, "lon": 8.540},
                    "to": {"name": "Zürich HB", "track": "13", "lat": 47.378, "lon": 8.541},
                    "startTime": "2026-12-11T09:55:00Z",
                    "endTime": "2026-12-11T10:02:00Z",
                    "duration": 420,
                    "distance": 340.0,
                },
                {
                    "mode": "LONG_DISTANCE",
                    "routeShortName": "IC2",
                    "headsign": "Lugano",
                    "from": {"name": "Zürich HB", "track": "13", "lat": 47.378, "lon": 8.541},
                    "to": {"name": "Lugano", "track": "2", "lat": 46.005, "lon": 8.947},
                    "startTime": "2026-12-11T10:05:00Z",
                    "endTime": "2026-12-11T11:58:00Z",
                    "duration": 6780,
                },
                {
                    "mode": "WALK",
                    "from": {"name": "Lugano", "track": "2", "lat": 46.005, "lon": 8.947},
                    "to": {"name": "END", "lat": 46.006, "lon": 8.948},
                    "startTime": "2026-12-11T11:58:00Z",
                    "endTime": "2026-12-11T12:02:00Z",
                    "duration": 240,
                    "distance": 276.0,
                },
            ],
        }
        parsed = _parse_motis_itinerary(raw_itin)
        self.assertEqual(parsed["pre_walk_min"], 10)
        self.assertEqual(parsed["post_walk_min"], 4)
        self.assertEqual(parsed["transfers"], 1)
        self.assertEqual(parsed["first_transit"]["route"], "RE48")
        self.assertEqual(parsed["first_transit"]["from_track"], "3")
        self.assertEqual(parsed["first_transit"]["headsign"], "Zürich HB")

        legs = parsed["legs"]
        self.assertFalse(legs[0]["is_transfer"])
        self.assertEqual(legs[0]["distance_m"], 750)
        self.assertEqual(legs[1]["product_kind"], "long_distance")
        self.assertEqual(legs[1]["from_track"], "3")
        self.assertEqual(legs[1]["to_track"], "6")
        self.assertTrue(legs[2]["is_transfer"])
        self.assertEqual(legs[3]["product_kind"], "long_distance")
        self.assertFalse(legs[4]["is_transfer"])

        self.assertEqual(len(parsed["pearl_segments"]), 5)
        self.assertAlmostEqual(sum(s["ratio"] for s in parsed["pearl_segments"]), 1.0, places=2)

        cleaned = _sanitize_itinerary_labels(parsed, "Stahlgiesserei 3", "Lugano")
        self.assertEqual(cleaned["legs"][0]["from"], "Stahlgiesserei 3")
        self.assertEqual(cleaned["legs"][-1]["to"], "Lugano")


class LiveIntegrationTests(unittest.TestCase):
    def test_geocode_address_and_station(self) -> None:
        addr_res = geocode_suggestions("Bahnhofstrasse 1 Zürich")
        self.assertTrue(len(addr_res) > 0)
        self.assertTrue(any(r.get("kind") == "address" for r in addr_res))
        self.assertAlmostEqual(addr_res[0]["lat"], 47.37, delta=0.05)

        st_res = geocode_suggestions("Schaffhausen")
        self.assertTrue(len(st_res) > 0)
        self.assertEqual(st_res[0]["name"], "Schaffhausen")

    def test_escape_from_zurich_hb_simulated_fog(self) -> None:
        res = find_sun_escape(47.37785, 8.54035, label="Zürich HB", simulate_fog=True)
        self.assertEqual(res["status"], "found")
        self.assertIsNotNone(res.get("best"))
        best = res["best"]
        self.assertGreaterEqual(best["sun_min"], 5.0)
        self.assertGreater(len(best["itinerary"]["legs"]), 0)
        self.assertLess(best["minutes_from_now"], 165)
        for leg in best["itinerary"]["legs"]:
            self.assertNotIn(leg["from"].upper(), ("START", "END"))
            self.assertNotIn(leg["to"].upper(), ("START", "END"))

    def test_escape_from_schaffhausen_simulated_fog(self) -> None:
        res = find_sun_escape(47.69835, 8.63275, label="Schaffhausen", simulate_fog=True)
        self.assertEqual(res["status"], "found")
        self.assertIsNotNone(res.get("best"))
        best = res["best"]
        self.assertGreaterEqual(best["sun_min"], 5.0)
        self.assertGreater(len(best["itinerary"]["legs"]), 0)
        for leg in best["itinerary"]["legs"]:
            self.assertNotIn(leg["from"].upper(), ("START", "END"))
            self.assertNotIn(leg["to"].upper(), ("START", "END"))


if __name__ == "__main__":
    unittest.main()
