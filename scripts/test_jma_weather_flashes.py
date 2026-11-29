import json
import subprocess
import sys
import tempfile
import unittest
import zipfile
from contextlib import closing
from datetime import date
from pathlib import Path

from archive_jma import open_archive
from jma_weather_flashes import PRODUCTS, weather_flash_history

ROOT = Path(__file__).resolve().parents[1]
DATE = date.fromisoformat
BIHORO = "82_01_02_250630_VPBS50.xml"
LEGACY = "18_03_01_190412_VPOA50.xml"
SNOW = "82_01_03_241031_VPBS50.xml"
FORECAST = "20261126184841_0_VPBS50_471000.xml"
OBSERVED = "20261126190843_0_VPBS50_471000.xml"


class WeatherFlashTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with zipfile.ZipFile(ROOT / "test/fixtures/jma/weather-flashes.zip") as archive:
            cls.docs = {name: archive.read(name) for name in archive.namelist()}

    def reports(self, *names):
        documents = [(n, PRODUCTS[1] if n == LEGACY else PRODUCTS[0], self.docs[n]) for n in names]
        return weather_flash_history(documents, DATE("2010-01-01"), DATE("2030-12-31"))

    def test_record_rain_area_estimate_and_station_measurement(self):
        report, = self.reports(BIHORO)
        self.assertEqual(report["headlineAreas"][0]["kinds"][0]["condition"], "記録雨")
        estimate, station = report["observations"]
        self.assertEqual((estimate["type"], estimate["condition"], estimate["value"], estimate["unit"]),
                         ("前１時間解析雨量", "約", "100", "mm"))
        self.assertEqual((estimate["places"][0]["code"], estimate["places"][0]["status"]), ("0154300", "付近"))
        self.assertEqual((station["places"][0]["kind"], station["places"][0]["codeType"],
                          station["places"][0]["code"], station["value"]), ("Station", "アメダス地点番号", "17631", "93"))
        self.assertEqual(station["time"], "2023-07-13T13:10:00+09:00")

    def test_legacy_free_text_and_other_weather_products(self):
        legacy, snow = self.reports(SNOW, LEGACY)
        self.assertEqual([area["code"] for group in legacy["headlineAreas"] for area in group["areas"]],
                         ["016010", "016030"])
        self.assertIn("小樽市付近で約９０ミリ", legacy["headline"])
        self.assertEqual(legacy["observations"], [])
        self.assertEqual(snow["headlineAreas"][0]["kinds"][0]["condition"], "短時間大雪")
        depth, = snow["observations"]
        self.assertEqual((depth["value"], depth["unit"], depth["type"]), ("37", "cm", "６時間の降雪深さ"))

    def test_cli_archive_in_jst_with_one_pending_legacy_product(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "archive.sqlite"
            with closing(open_archive(path)) as db, db:
                for name, title in ((OBSERVED, PRODUCTS[0]), (FORECAST, PRODUCTS[0]), (BIHORO, PRODUCTS[0]),
                                    ("pending", PRODUCTS[1])):
                    db.execute("INSERT INTO entries(feed,title,url) VALUES('weather',?,?)", (title, name))
                    if name in self.docs:
                        db.execute("INSERT INTO reports VALUES(?,?)", (name, self.docs[name]))
            command = [sys.executable, str(ROOT / "scripts/archive_jma.py"), "weather-flashes", str(path)]
            r = json.loads(subprocess.check_output([*command, "2026-11-27"]))
            self.assertEqual(r["pendingDownloadsByProduct"], {PRODUCTS[0]: 0, PRODUCTS[1]: 1})
            self.assertEqual([row["source"] for row in r["reports"]], [FORECAST, OBSERVED])
            self.assertEqual([row["observations"][0]["name"] for row in r["reports"]], ["線状降水帯予想", "線状降水帯発生"])
            self.assertEqual(r["reports"][0]["observations"][0]["places"][0]["code"], "471020")
            self.assertEqual(json.loads(subprocess.check_output([*command, "2026-11-26"]))["reports"], [])

    def test_same_instant_updates_keep_separate_sources_and_publication_type(self):
        xml = self.docs[FORECAST].replace(b"2026-11-27T03:48:00+09:00", b"2026-11-26T18:48:00Z")
        corrected = xml.replace("<InfoType>発表</InfoType>".encode(), "<InfoType>訂正</InfoType>".encode())
        reports = weather_flash_history([("b", PRODUCTS[0], corrected), ("a", PRODUCTS[0], xml)],
                                        DATE("2026-11-27"), DATE("2026-11-27"))
        self.assertEqual([(r["source"], r["infoType"]) for r in reports], [("a", "発表"), ("b", "訂正")])

    def test_invalid_date_or_mismatched_title_reports_an_error(self):
        with self.assertRaisesRegex(ValueError, "End date precedes"):
            weather_flash_history([], DATE("2026-11-27"), DATE("2026-11-26"))
        with self.assertRaisesRegex(ValueError, "bad.xml: Archive title"):
            weather_flash_history([("bad.xml", PRODUCTS[1], self.docs[BIHORO])], date.min, date.max)
