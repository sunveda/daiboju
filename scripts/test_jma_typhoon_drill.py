import json
import unittest
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

from build_jma_typhoon_drill import MEMBER, W, build_sample, decode_report, render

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
