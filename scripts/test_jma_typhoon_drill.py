from contextlib import closing
import json
import unittest
import zipfile
from datetime import date
from pathlib import Path
from xml.etree import ElementTree as ET

from archive_jma import open_archive, weather_snapshot
from build_jma_typhoon_drill import MEMBER, TITLE, W, build_sample, decode_report, forecast_history, render

ROOT = Path(__file__).resolve().parents[1]
FIXTURE = ROOT / "test/fixtures/jma/typhoon-vpta50.zip"


class TyphoonForecastTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with zipfile.ZipFile(FIXTURE) as archive:
            cls.raw = archive.read(MEMBER)

    def test_bundled_replay_matches_entire_official_sample(self):
        sample = build_sample(FIXTURE)
        self.assertEqual(render(sample), (ROOT / "api/_lib/jma-typhoon-sample.json").read_text())
        self.assertEqual(len(sample["areas"]), 375)
        self.assertEqual(sample["issuedAt"], "2021-03-19T16:55:00+09:00")
        self.assertEqual(sample["forecastStart"], "2020-09-30T15:00:00+09:00")
        self.assertEqual(len({area["code"] for area in sample["areas"]}), 375)
        for area in sample["areas"]:
            self.assertEqual((len(area["cumulative"]), len(area["threeHourly"])), (5, 40))

    def test_periods_join_by_time_reference_and_areas_by_code(self):
        root = ET.fromstring(self.raw)
        series = root.find(f".//{W}TimeSeriesInfo")
        times = series.find(W + "TimeDefines")
        times[:] = list(reversed(times))
        for item in series.findall(W + "Item"):
            part = item.find(f".//{W}FiftyKtWindProbabilityPart")
            part[:] = list(reversed(part))
        series[:] = list(reversed(series))
        result = decode_report(ET.tostring(root), "archived.xml")
        source = json.loads((ROOT / "api/_lib/jma-typhoon-sample.json").read_text())
        self.assertEqual({a["code"]: a for a in result["areas"]}, {a["code"]: a for a in source["areas"]})

    def test_archive_history_uses_jst_issue_date_and_keeps_other_report_types(self):
        root = ET.fromstring(self.raw)
        head = root.find("{*}Head")
        head.find("{*}ReportDateTime").text = "2020-09-29T15:05:00Z"
        source = ET.tostring(root)
        head.find("{*}InfoType").text = "取消"
        cancellation = ET.tostring(root)
        head.find("{*}ReportDateTime").text = "2020-09-29T14:59:59Z"
        previous_day = ET.tostring(root)
        day = date(2020, 9, 30)
        with closing(open_archive(":memory:")) as db, db:
            for url, raw in (("a.xml", source), ("b.xml", cancellation), ("c.xml", previous_day), ("d.xml", None)):
                db.execute("INSERT INTO entries(feed,title,url) VALUES ('weather',?,?)", (TITLE, url))
                if raw:
                    db.execute("INSERT INTO reports VALUES (?,?)", (url, raw))
            documents, pending = weather_snapshot(db, TITLE)
            rows = forecast_history(documents, "460031", day, day)
        self.assertEqual(pending, 1)
        self.assertEqual([r["source"] for r in rows], ["a.xml", "b.xml"])
        self.assertEqual(rows[0]["area"]["cumulative"], [0, 93, 99, 99, 99])
        self.assertEqual(len(rows[0]["area"]["threeHourly"]), 40)
        self.assertEqual(rows[1]["infoType"], "取消")
        self.assertIn("notice", rows[1])
        self.assertNotIn("area", rows[1])

    def test_archive_never_substitutes_a_different_area_or_an_invalid_table(self):
        docs = [("sample", self.raw)]
        row, = forecast_history(docs, "999999", date.min, date.max)
        self.assertIn("absent", row["notice"])
        damaged = self.raw.replace(b'refID="1"', b'refID="2"', 1)
        row, = forecast_history([("bad-values", damaged)], "460031", date.min, date.max)
        self.assertIn("No validated forecast table", row["notice"])
        self.assertNotIn("area", row)
        with self.assertRaisesRegex(ValueError, "six-digit"):
            forecast_history(docs, "46", date.min, date.max)
        with self.assertRaisesRegex(ValueError, "End date"):
            forecast_history(docs, "460031", date.max, date.min)

    def test_equivalent_offsets_and_invalid_local_times(self):
        root = ET.fromstring(self.raw)
        cumulative = root.find(f".//{W}MeteorologicalInfo[@type='台風の暴風域に入る確率（1日積算）']/{W}DateTime")
        cumulative.text = "2020-09-30T06:00:00+00:00"
        result = decode_report(ET.tostring(root), "archived.xml")
        self.assertEqual(result["areas"], build_sample(FIXTURE)["areas"])
        first = root.find(f".//{W}TimeDefine/{W}DateTime")
        first.text = "2020-09-30T15:00:00"
        with self.assertRaisesRegex(ValueError, "timezone offset"):
            decode_report(ET.tostring(root), "invalid.xml")

    def test_rejects_cancellations_unknown_formats_and_incomplete_periods(self):
        for original, replacement in [
            (b"1.4_0", b"2.0_0"), ("<InfoType>発表", "<InfoType>取消"),
            (b'refID="1"', b'refID="2"'), (b'unit="%"', b'unit="m/s"'),
            (b"PT24H", b"PT48H"), (b"PT3H", b"PT6H"),
            (b"<Code>011011", b"<Code>999999"),
        ]:
            with self.subTest(original=original):
                if isinstance(original, str):
                    original, replacement = original.encode(), replacement.encode()
                changed = self.raw.replace(original, replacement, 1)
                self.assertNotEqual(changed, self.raw)
                with self.assertRaises(ValueError):
                    decode_report(changed, "invalid.xml")
