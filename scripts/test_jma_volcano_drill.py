import json
import unittest
from pathlib import Path

from build_jma_volcano_drill import build_sample, project_bulletin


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


KUSATSU = ROOT / "test/fixtures/jma/45_03_01_200731_VFVO50.xml"


class MunicipalVolcanoTests(unittest.TestCase):
    def test_original_jma_sample_matches_the_bundled_preview(self):
        report = project_bulletin(KUSATSU.read_bytes())
        self.assertEqual(report, json.loads((ROOT / "api/_lib/jma-kusatsu-shirane.json").read_text()))
        self.assertEqual(report["sourceSha256"], "e9e0155092281f664eb52a6f8ae61087ee6938a601ce1d2661c82d805a71f982")
        self.assertEqual(report["volcano"]["condition"], "引下げ")
        self.assertEqual([(a["code"], a["warning"] and a["warning"]["condition"], a["response"]["condition"])
                          for a in report["municipalities"]], [
            ("1042100", None, "継続"), ("1042500", "解除", "解除"), ("1042600", "解除", "解除")])

    def test_different_volcano_and_municipal_issuance(self):
        report = project_bulletin(XML.read_bytes())
        area, = report["municipalities"]
        self.assertEqual((report["volcano"]["areaCode"], area["code"], area["warning"]["condition"]),
                         ("315", "1438200", "発表"))

    def test_incompatible_and_ambiguous_bulletins_cannot_enter_the_console(self):
        xml = KUSATSU.read_text()
        for old, new in [
            ("1.0_0", "2.0_0"), ("<Status>通常", "<Status>訓練"), ("<InfoType>発表", "<InfoType>取消"),
            ("<EventID>350", "<EventID>315"), ("1042600", "1042500"), ("+09:00", ""),
            ('codeType="気象・地震・火山情報／市町村等"', 'codeType="火山名"'),
            ("<Code>1042100", "<Code>10421"), ("<LastKind>", "<Unknown>"),
        ]:
            modified = xml.replace(old, new)
            if old == "<LastKind>":
                modified = modified.replace("</LastKind>", "</Unknown>")
            with self.subTest(old=old), self.assertRaises(ValueError):
                project_bulletin(modified.encode())
