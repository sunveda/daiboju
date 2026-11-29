import json
import re
import unittest
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

import build_jma_landslide_drill as landslide
import build_jma_rain_drill as rain

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "test/fixtures/jma"


def level(warning):
    # Exercise warning names explicitly state their level in Japanese.
    return int(re.match(r"レベル(\d)", warning)[1]) if warning else None


class MunicipalExerciseTests(unittest.TestCase):
    def test_every_area_and_transition_matches_its_official_xml_item(self):
        for builder, archive, bundle, count in [
            (landslide, "yokohama-landslide-vpww56.zip", "jma-landslide-sample.json", 245),
            (rain, "kanagawa-rain-vpww55.zip", "jma-rain-timelines.json", 280),
        ]:
            with self.subTest(archive=archive):
                path = FIXTURES / archive
                catalog = builder.build_timelines(path.read_bytes())
                self.assertEqual(catalog, json.loads((ROOT / "api/_lib" / bundle).read_text()))
                self.check_xml_items(catalog, path, count)

    def test_prefectural_rain_sample_matches_its_bundled_record(self):
        with zipfile.ZipFile(FIXTURES / "kanagawa-rain-vpww55.zip") as archive:
            record = rain.build_sample(archive.read(rain.PREFECTURAL_SAMPLE))
        self.assertEqual(record, json.loads((ROOT / "api/_lib/jma-rain-sample.json").read_text()))

    def check_xml_items(self, catalog, archive_path, expected_count):
        actual = {(a["code"], b["id"]): (a["name"], b["code"], b["warning"], b["status"],
                                          b["issuedAt"], b["level"], b["previousLevel"])
                  for group in catalog for a in group["areas"] for b in group["bulletins"]}
        expected = {}
        with zipfile.ZipFile(archive_path) as archive:
            for path in archive.namelist():
                root = ET.fromstring(archive.read(path))
                for item in root.findall('.//{*}Warning[@type="気象警報・注意報（市町村等）"]/{*}Item'):
                    area = item.find("{*}Area")
                    kind = item.find("{*}Kind")
                    status = kind.findtext("{*}Status")
                    code = kind.findtext("{*}Code")
                    expected[area.findtext("{*}Code"), Path(path).name] = (
                        area.findtext("{*}Name"), code, kind.findtext("{*}Name"), status,
                        root.findtext("{*}Head/{*}ReportDateTime"),
                        None if status == "解除" else level(kind.findtext("{*}Name")),
                        level(kind.findtext("{*}LastKind/{*}Name")))
        self.assertEqual(len(expected), expected_count)
        self.assertEqual(actual, expected)
