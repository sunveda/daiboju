import hashlib
import json
import unittest
from datetime import date
from pathlib import Path

from archive_jma import open_archive, product_snapshot
from build_jma_volcano_drill import build_sample, project_bulletin, volcano_history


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


class VolcanoArchiveTests(unittest.TestCase):
    def test_issue_date_scope_pending_and_source_only_revisions(self):
        raw = XML.read_bytes().replace(b"2020-05-22T13:26:00+09:00", b"2020-05-21T15:00:00Z")
        cancel = raw.replace("<InfoType>発表".encode(), "<InfoType>取消".encode())
        correction = raw.replace("<InfoType>発表".encode(), "<InfoType>訂正".encode())
        older = raw.replace(b"T15:00:00Z", b"T14:59:59Z")
        other = XML.with_name("45_03_01_200731_VFVO50.xml").read_bytes().replace(
            b"2020-07-31T11:03:00+09:00", b"2020-05-22T11:03:00+09:00")
        inputs = [("a", raw), ("b", correction), ("c", cancel), ("old", older),
                  ("other", other), ("training", raw.replace("通常".encode(), "訓練".encode())), ("pending", None)]
        with open_archive(":memory:") as db:
            for url, body in inputs:
                db.execute("INSERT INTO entries(feed,title,url) VALUES ('volcano','噴火警報・予報',?)", (url,))
                if body:
                    db.execute("INSERT INTO reports VALUES (?,?)", (url, body))
            db.execute("INSERT INTO entries(feed,title,url) VALUES ('weather','噴火警報・予報','unused')")
            docs, pending = product_snapshot(db, "volcano", "噴火警報・予報")
            day = date(2020, 5, 22)
            rows = volcano_history(docs, "315", day, day)
        self.assertEqual(pending, 1)
        self.assertEqual([(r["source"], r["infoType"]) for r in rows], [("a", "発表"), ("b", "訂正"), ("c", "取消")])
        self.assertEqual(rows[0]["municipalities"][0]["code"], "1438200")
        for row, (_, body) in zip(rows, inputs):
            self.assertEqual(row["sourceSha256"], hashlib.sha256(body).hexdigest())
        for notice in rows[1:]:
            self.assertEqual(notice["municipalities"], [])
            self.assertNotIn("volcano", notice)
            self.assertTrue(notice["projectionNote"])

    def test_unsupported_layout_retains_source_and_invalid_identity_fails_with_source(self):
        day = date(2020, 5, 22)
        raw = XML.read_bytes()
        unknown = raw.replace("対象市町村等".encode(), "別グループ".encode())
        row, = volcano_history([("original.xml", unknown)], "315", day, day)
        self.assertEqual(row["municipalities"], [])
        self.assertIn("Municipal details unavailable", row["projectionNote"])
        with self.assertRaisesRegex(ValueError, "broken.xml"):
            volcano_history([("broken.xml", raw.replace(b"<EventID>315", b"<EventID>"))], "315", day, day)
        with self.assertRaisesRegex(ValueError, "three-digit"):
            volcano_history([], "15", day, day)
        with self.assertRaisesRegex(ValueError, "precedes"):
            volcano_history([], "315", day, date(2020, 5, 21))
