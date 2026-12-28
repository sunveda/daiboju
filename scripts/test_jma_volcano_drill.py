import hashlib
import subprocess
import sys
import tempfile
from contextlib import closing
import json
import unittest
from datetime import date
from pathlib import Path

from archive_jma import open_archive, product_queue_snapshot
from build_jma_volcano_drill import build_sample, municipal_volcano_history, project_bulletin, volcano_codes, volcano_history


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
    def test_original_jma_sample_matches_the_expected_municipal_changes(self):
        report = project_bulletin(KUSATSU.read_bytes())
        self.assertEqual(report, json.loads((ROOT / "test/fixtures/jma/kusatsu-shirane.json").read_text()))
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

    def test_incompatible_and_ambiguous_bulletins_cannot_be_projected(self):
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
    def test_previous_codes_use_only_adjacent_same_volcano_records_and_preserve_missing_groups(self):
        day = date(2020, 7, 31)
        raw = KUSATSU.read_bytes()
        later = raw.replace(b"T11:03:00+09:00", b"T03:03:00Z").replace(b"<Code>02</Code>", b"<Code>04</Code>")
        unrelated = XML.read_bytes().replace(b"1438200", b"1042500").replace(
            b"2020-05-22T13:26:00+09:00", b"2020-07-31T11:30:00+09:00")
        docs = [("later", later), ("other", unrelated), ("first", raw)]
        plain = municipal_volcano_history(docs, "1042500", day, day)
        self.assertNotIn("previousCheck", plain["reports"][0])
        result = municipal_volcano_history(iter(docs), "1042500", day, day, compare_previous=True)
        first, other, last = result["reports"]
        self.assertEqual(first["previousCheck"], {"state": "first_in_window"})
        self.assertEqual(other["previousCheck"], {"state": "first_in_window"})
        check = last["previousCheck"]
        self.assertEqual(check["state"], "compared")
        self.assertEqual(check["precedingReport"], {k: first[k] for k in ("source", "issuedAt", "sourceSha256")})
        self.assertEqual(check["warning"], {"savedCode": "04", "reportedPreviousCode": "04", "matches": True})
        self.assertEqual(check["response"], {"savedCode": "45", "reportedPreviousCode": "43", "matches": False})
        self.assertFalse(check["volcano"]["matches"])
        town = municipal_volcano_history(docs, "1042100", day, day, compare_previous=True)
        check = town["reports"][-1]["previousCheck"]
        self.assertEqual(check["warning"], {"savedCode": None, "reportedPreviousCode": None, "matches": None})
        self.assertTrue(check["response"]["matches"])

    def test_previous_codes_do_not_skip_over_omissions_source_only_records_or_ties(self):
        day = date(2020, 7, 31)
        raw = KUSATSU.read_bytes()
        later = raw.replace(b"T11:03:00+09:00", b"T13:03:00+09:00")
        middle = raw.replace(b"T11:03:00+09:00", b"T12:03:00+09:00")
        for state, body in (
            ("town_omitted", middle.replace(b"1042100", b"1042101")),
            ("unverified_scope", middle.replace("<InfoType>発表".encode(), "<InfoType>訂正".encode())),
            ("ambiguous_time", raw.replace(b"T11:03:00+09:00", b"T02:03:00Z")),
        ):
            with self.subTest(state=state):
                docs = [("first", raw), ("middle", body), ("later", later)]
                rows = municipal_volcano_history(docs, "1042100", day, day, compare_previous=True)["reports"]
                self.assertEqual(rows[-1]["previousCheck"]["state"], state)
                self.assertNotIn("response", rows[-1]["previousCheck"])
                if state == "ambiguous_time":
                    self.assertTrue(all(r["previousCheck"] == {"state": state} for r in rows))
                else:
                    self.assertEqual(rows[-1]["previousCheck"]["precedingReport"]["source"], "middle")

    def test_town_history_combines_exact_matches_and_separates_source_only_scope(self):
        raw = XML.read_bytes()
        # Simulate a second volcano reporting the same code. Keep source labels as recorded.
        shared = raw.replace(b"1438200", b"1042100")
        cancel = raw.replace("<InfoType>発表".encode(), "<InfoType>取消".encode())
        mismatch = raw.replace(b"<EventID>315", b"<EventID>007")
        training = shared.replace("通常".encode(), "訓練".encode())
        docs = [("last", KUSATSU.read_bytes()), ("original", raw), ("z", mismatch),
                ("first", shared), ("a", cancel), ("exercise", training)]
        start, end = date(2020, 5, 22), date(2020, 7, 31)
        result = municipal_volcano_history(iter(docs), "1042100", start, end)
        self.assertEqual(result["otherReports"], 1)
        first, last = result["reports"]
        self.assertEqual([first["volcanoCode"], last["volcanoCode"]], ["315", "350"])
        self.assertEqual(first["sourceSha256"], hashlib.sha256(shared).hexdigest())
        self.assertEqual(last["municipality"]["code"], "1042100")
        self.assertIsNone(last["municipality"]["warning"])
        self.assertEqual(last["municipality"]["response"]["condition"], "継続")
        self.assertNotIn("1042500", json.dumps(result))
        self.assertEqual([r["source"] for r in result["unverifiedScope"]], ["a", "z"])
        for row in result["unverifiedScope"]:
            self.assertIn("projectionNote", row)
            self.assertNotIn("municipality", row)
        daily = municipal_volcano_history(docs, "1042100", end, end)
        self.assertEqual(daily["reports"], [last])
        self.assertEqual(daily["unverifiedScope"], [])
        self.assertEqual(daily["otherReports"], 0)

    def test_town_lookup_does_not_treat_unknown_scope_as_an_empty_window(self):
        day = date(2020, 5, 22)
        raw = XML.read_bytes()
        cancel = raw.replace("<InfoType>発表".encode(), "<InfoType>取消".encode())
        result = municipal_volcano_history([("cancel", cancel), ("supported", raw)], "1438201", day, day)
        self.assertEqual(result["reports"], [])
        self.assertEqual(result["otherReports"], 1)
        self.assertEqual(result["unverifiedScope"][0]["infoType"], "取消")
        for invalid in ("14382", "14382000", "１４３８２００", "1438200 "):
            with self.assertRaisesRegex(ValueError, "seven-digit"):
                municipal_volcano_history([], invalid, day, day)
        with self.assertRaisesRegex(ValueError, "bad.xml"):
            municipal_volcano_history([("good", raw), ("bad.xml", b"<bad")], "1438200", day, day)
        with self.assertRaisesRegex(ValueError, "precedes"):
            municipal_volcano_history([], "1438200", day, date(2020, 5, 21))

    def test_discovery_groups_by_event_id_across_offsets_and_reuses_history_selection(self):
        raw = XML.read_bytes()
        midnight = raw.replace(b"2020-05-22T13:26:00+09:00", b"2020-05-21T15:00:00Z")
        revision = raw.replace("<InfoType>発表".encode(), "<InfoType>訂正".encode())
        docs = [("later", KUSATSU.read_bytes()), ("a", raw), ("early", midnight),
                ("b", revision), ("old", midnight.replace(b"T15:00:", b"T14:59:")),
                ("test", raw.replace("通常".encode(), "訓練".encode()))]
        start, end = date(2020, 5, 22), date(2020, 7, 31)
        rows = volcano_codes(iter(docs), start, end)
        self.assertEqual([row["volcanoCode"] for row in rows], ["315", "350"])
        self.assertEqual(rows[0], {
            "volcanoCode": "315", "names": ["箱根山"], "reports": 3, "sourceOnly": 1,
            "firstIssuedAt": "2020-05-21T15:00:00Z", "lastIssuedAt": "2020-05-22T13:26:00+09:00",
            "distinctMunicipalities": 1,
        })
        self.assertEqual(rows[1]["distinctMunicipalities"], 3)
        for row in rows:
            history = volcano_history(docs, row["volcanoCode"], start, end)
            self.assertEqual(row["reports"], len(history))
            self.assertEqual(row["lastIssuedAt"], history[-1]["issuedAt"])
        self.assertEqual(volcano_codes(docs, start, start), rows[:1])
        self.assertEqual(volcano_codes(docs, date(2020, 6, 1), date(2020, 6, 1)), [])

    def test_discovery_keeps_source_only_codes_and_rejects_ambiguous_identity(self):
        day = date(2020, 5, 22)
        raw = XML.read_bytes()
        cancel = raw.replace("<InfoType>発表".encode(), "<InfoType>取消".encode())
        other = raw.replace(b"<EventID>315", b"<EventID>007")
        rows = volcano_codes([("cancel", cancel), ("mismatch", other)], day, day)
        self.assertEqual([r["volcanoCode"] for r in rows], ["007", "315"])
        for row in rows:
            self.assertEqual((row["names"], row["sourceOnly"], row["distinctMunicipalities"]), ([], 1, 0))
        with self.assertRaisesRegex(ValueError, "bad.xml"):
            volcano_codes([("ok", raw), ("bad.xml", raw.replace(b"<EventID>315", b"<EventID>"))], day, day)
        with self.assertRaisesRegex(ValueError, "precedes"):
            volcano_codes([], day, date(2020, 5, 21))

    def test_issue_date_scope_pending_and_source_only_revisions(self):
        raw = XML.read_bytes().replace(b"2020-05-22T13:26:00+09:00", b"2020-05-21T15:00:00Z")
        cancel = raw.replace("<InfoType>発表".encode(), "<InfoType>取消".encode())
        correction = raw.replace("<InfoType>発表".encode(), "<InfoType>訂正".encode())
        older = raw.replace(b"T15:00:00Z", b"T14:59:59Z")
        other = XML.with_name("45_03_01_200731_VFVO50.xml").read_bytes().replace(
            b"2020-07-31T11:03:00+09:00", b"2020-05-22T11:03:00+09:00")
        inputs = [("a", raw), ("b", correction), ("c", cancel), ("old", older),
                  ("other", other), ("training", raw.replace("通常".encode(), "訓練".encode())), ("pending", None)]
        with closing(open_archive(":memory:")) as db:
            for url, body in inputs:
                db.execute("INSERT INTO entries(feed,title,url) VALUES ('volcano','噴火警報・予報',?)", (url,))
                if body:
                    db.execute("INSERT INTO reports VALUES (?,?)", (url, body))
            db.execute("INSERT INTO entries(feed,title,url) VALUES ('weather','噴火警報・予報','unused')")
            docs, pending, _, _ = product_queue_snapshot(db, "volcano", "噴火警報・予報")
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

    def test_rejects_ambiguous_identity_status_and_issue_time(self):
        day = date(2020, 5, 22)
        for field in ("EventID", "Status", "InfoType", "InfoKindVersion", "ReportDateTime"):
            with self.subTest(field=field):
                tag = f"</{field}>"
                raw = XML.read_text().replace(tag, f"{tag}<{field}>other{tag}").encode()
                with self.assertRaisesRegex(ValueError, "ambiguous.xml"):
                    volcano_history([("ambiguous.xml", raw)], "315", day, day)
                with self.assertRaises(ValueError):
                    project_bulletin(raw)

    def test_history_cli_is_read_only_and_reports_product_wide_retries(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "collector.db"
            with closing(open_archive(path)) as db, db:
                for url, attempted in [("first", 0), ("retry", 60), ("waiting", 0)]:
                    db.execute("INSERT INTO entries VALUES ('volcano','噴火警報・予報',?,?)", (url, attempted))
                db.execute("INSERT INTO entries VALUES ('weather','噴火警報・予報','wrong',1)")
                db.execute("INSERT INTO reports VALUES (?,?)", ("first", XML.read_bytes()))
            before = path.read_bytes()
            args = [sys.executable, str(ROOT / "scripts/archive_jma.py"), "volcano-history",
                    str(path), "315", "2020-05-22"]
            result = json.loads(subprocess.check_output(args))
            self.assertEqual(result["start"], result["end"])
            self.assertEqual(result["volcanoCode"], "315")
            index = json.loads(subprocess.check_output(
                [*args[:2], "volcano-codes", str(path), "2020-05-22"]))
            self.assertEqual([item["volcanoCode"] for item in index["volcanoes"]], ["315"])
            town = json.loads(subprocess.check_output(
                [*args[:2], "volcano-town", str(path), "1438200", "2020-05-22"]))
            self.assertEqual(town["municipalityCode"], "1438200")
            checked = json.loads(subprocess.check_output(
                [*args[:2], "volcano-town", str(path), "1438200", "2020-05-22", "--compare-previous"]))
            self.assertEqual(checked["reports"][0].pop("previousCheck"), {"state": "first_in_window"})
            self.assertEqual(checked, town)
            self.assertEqual(town["reports"][0]["municipality"], result["reports"][0]["municipalities"][0])
            self.assertEqual(town["reports"][0]["sourceSha256"], result["reports"][0]["sourceSha256"])
            self.assertEqual(town["reports"][0]["volcanoCode"], "315")
            for field in ("start", "end", "pendingDownloads", "retryPending", "oldestRetryAttemptJst"):
                self.assertEqual(index[field], result[field])
                self.assertEqual(town[field], result[field])
            self.assertEqual([r["source"] for r in result["reports"]], ["first"])
            self.assertEqual((result["pendingDownloads"], result["retryPending"]), (2, 1))
            self.assertEqual(result["oldestRetryAttemptJst"], "1970-01-01T09:01:00.000+09:00")
            self.assertEqual(path.read_bytes(), before)
            with closing(open_archive(path)) as db, db:
                db.execute("UPDATE entries SET attempted=1e30 WHERE url='retry'")
            before = path.read_bytes()
            recovered = json.loads(subprocess.check_output(args))
            self.assertEqual(recovered, {**result, "oldestRetryAttemptJst": None})
            self.assertEqual(path.read_bytes(), before)
