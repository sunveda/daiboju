import io
import json
import unittest
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path

from build_jma_landslide_drill import build_sample, build_timelines


ROOT = Path(__file__).resolve().parents[1]
EXERCISE = ROOT / "test/fixtures/jma/yokohama-landslide-vpww56.zip"


class YokohamaSourceTests(unittest.TestCase):
    def test_published_reports_reproduce_the_bundled_drill(self):
        rows = build_sample(EXERCISE.read_bytes())
        bundled = json.loads((ROOT / "api/_lib/jma-landslide-sample.json").read_text())
        self.assertEqual(build_timelines(EXERCISE.read_bytes()), bundled)
        self.assertEqual(len([area for group in bundled for area in group["areas"]]), 35)
        self.assertEqual([r["level"] for r in rows], [2, 3, 4, 5, 4, 2, None])
        self.assertEqual(rows[-1]["status"], "解除")
        self.assertEqual({r["municipality"]["code"] for r in rows}, {"1410011"})

    def test_each_area_and_transition_matches_the_official_xml_item(self):
        catalog = build_timelines(EXERCISE.read_bytes())
        actual = {(a["code"], b["id"]): (a["name"], b["code"], b["warning"], b["status"],
                                          b["issuedAt"], b["level"], b["previousLevel"])
                  for group in catalog for a in group["areas"] for b in group["bulletins"]}
        expected = {}
        levels = {"29": 2, "09": 3, "49": 4, "39": 5}
        with zipfile.ZipFile(EXERCISE) as archive:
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
                        None if status == "解除" else levels[code],
                        levels.get(kind.findtext("{*}LastKind/{*}Code")))
        self.assertEqual(len(expected), 245)
        self.assertEqual(actual, expected)

    def test_missing_or_altered_bulletins_cannot_be_replayed_as_the_exercise(self):
        for omit, message in [(True, "seven"), (False, "contents")]:
            with self.subTest(omit=omit):
                buf = io.BytesIO()
                with zipfile.ZipFile(EXERCISE) as original, zipfile.ZipFile(buf, "w") as target:
                    for i, name in enumerate(original.namelist()):
                        if i or not omit:
                            target.writestr(name, original.read(name) if i else b"changed")
                with self.assertRaisesRegex(ValueError, message):
                    build_sample(buf.getvalue())
