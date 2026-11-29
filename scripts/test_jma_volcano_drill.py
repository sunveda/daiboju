import json
import unittest
from pathlib import Path

from build_jma_volcano_drill import build_sample


ROOT = Path(__file__).resolve().parents[1]
XML = ROOT / "test/fixtures/jma/45_02_01_200522_VFVO50.xml"


class HakoneSourceTests(unittest.TestCase):
    def test_bundled_event_is_derived_from_original_jma_bytes(self):
        result = build_sample(XML.read_bytes())
        self.assertEqual(result, json.loads((ROOT / "api/_lib/jma-hakone-sample.json").read_text()))
        self.assertEqual(result["issuedAt"], "2020-05-22T13:26:00+09:00")
        self.assertEqual(result["areas"][0]["municipality"], {"name": "神奈川県箱根町", "code": "1438200"})
        facts = result["facts"]
        self.assertEqual([facts[key]["code"] for key in ("volcano", "municipalWarning", "municipalResponse")],
                         ["15", "01", "41"])
        self.assertEqual(facts["volcano"]["previousCode"], "11")
        self.assertEqual(facts["volcano"]["condition"], "引上げ")

    def test_modified_or_unrelated_report_cannot_replace_the_exercise(self):
        with self.assertRaisesRegex(ValueError, "45_02_01"):
            build_sample(XML.read_bytes().replace(b"1438200", b"1400000"))
