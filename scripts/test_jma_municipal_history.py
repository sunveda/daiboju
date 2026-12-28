import json
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from datetime import date
from pathlib import Path
from unittest.mock import patch

from archive_jma import archived_municipal_history, open_archive
from inspect_jma import MUNICIPAL_GROUP, municipal_history


SCRIPTS = Path(__file__).parent
CODE = "0123456"


def bulletin(time, scope=MUNICIPAL_GROUP, codes=(CODE,), status="発表", info_type="発表"):
    areas = "".join(f"<Area><Code>{code}</Code></Area>" for code in codes)
    return f"""<Report xmlns="http://xml.kishou.go.jp/jmaxml1/">
    <Control><Title>Weather</Title><Status>通常</Status></Control>
    <Head xmlns="http://xml.kishou.go.jp/jmaxml1/informationBasis1/">
    <ReportDateTime>{time}</ReportDateTime><InfoType>{info_type}</InfoType></Head>
    <Body xmlns="http://xml.kishou.go.jp/jmaxml1/body/meteorology1/">
    <Warning type="{scope}"><Item>{areas}<Kind><Code>09</Code><Status>{status}</Status>
    <LastKind><Code>29</Code></LastKind></Kind></Item></Warning></Body></Report>""".encode()


class MunicipalHistoryTests(unittest.TestCase):
    def test_orders_instants_and_preserves_distinct_same_time_reports(self):
        early = bulletin("2026-02-17T09:25:00+09:00", codes=(CODE, "0123457"))
        later = bulletin("2026-02-17T00:32:00Z", status="解除")
        unknown = bulletin("2026-02-17T00:32:00Z", codes=("0123457",))
        other_scope = bulletin("2026-02-17T00:38:00Z", scope="prefectural", info_type="取消")
        result = municipal_history([("d", other_scope), ("c", unknown), ("b", later), ("a", early)], CODE)
        self.assertEqual(result["areaCode"], CODE)
        rows = result["reports"]
        self.assertEqual([row["source"] for row in rows], ["a", "b", "c", "d"])
        self.assertEqual([row["coverage"] for row in rows],
                         ["listed", "listed", "area-unlisted", "municipal-group-absent"])
        first, second = [row["items"][0] for row in rows[:2]]
        self.assertEqual(first["areas"], [{"name": None, "code": CODE}])
        self.assertEqual(first["kinds"][0]["lastKinds"][0]["code"], "29")
        self.assertEqual(second["kinds"][0]["status"], "解除")
        self.assertEqual((rows[3]["infoType"], rows[3]["items"]), ("取消", []))

    def test_filter_uses_jst_midnight_and_preserves_unlisted_and_missing_groups(self):
        day = date(2026, 2, 17)
        docs = [
            ("after", bulletin("2026-02-17T15:00:00Z")),
            ("before", bulletin("2026-02-16T14:59:59Z")),
            ("last", bulletin("2026-02-17T23:59:59+09:00", scope="prefectural")),
            ("first", bulletin("2026-02-16T15:00:00Z", codes=("0123457",))),
        ]
        result = municipal_history(iter(docs), CODE, issued_from=day, issued_through=day)
        self.assertEqual(result["issueWindowJst"], {"from": str(day), "through": str(day),
                                                    "reportsBefore": 1, "reportsAfter": 1})
        self.assertEqual([(r["source"], r["coverage"]) for r in result["reports"]],
                         [("first", "area-unlisted"), ("last", "municipal-group-absent")])
        self.assertEqual(result["reports"][0]["reportedAt"], "2026-02-16T15:00:00Z")
        self.assertEqual(len(municipal_history(docs, CODE, issued_from=day)["reports"]), 3)
        self.assertEqual(len(municipal_history(docs, CODE, issued_through=day)["reports"]), 3)
        self.assertNotIn("issueWindowJst", municipal_history(docs, CODE))
        with self.assertRaisesRegex(ValueError, "First municipal"):
            municipal_history([], CODE, issued_from=day, issued_through=date(2026, 2, 16))
        with self.assertRaisesRegex(ValueError, "bad.xml"):
            municipal_history([("bad.xml", bulletin("2024-01-01T00:00:00"))], CODE, issued_from=day)

    def test_history_rejects_ambiguous_times_and_invalid_codes(self):
        for date in ("", "invalid", "2026-02-17T09:25:00"):
            with self.subTest(date=date), self.assertRaisesRegex(ValueError, "sample.xml"):
                municipal_history([("sample.xml", bulletin(date))], CODE)
        for code in ("", "123456", "０１２３４５６", "123456A"):
            with self.subTest(code=code), self.assertRaises(ValueError):
                municipal_history([], code)

    def test_archive_replay_and_local_files_use_the_same_observations(self):
        report = bulletin("2026-02-17T09:25:00+09:00")
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "archive.db"
            xml = Path(folder) / "sample.xml"
            xml.write_bytes(report)
            with closing(open_archive(path)) as db, db:
                for category, title, url in (("weather", "selected", "saved"),
                                             ("weather", "other", "another"), ("volcano", "selected", "volcano")):
                    db.execute("INSERT INTO entries(feed,title,url) VALUES(?,?,?)", (category, title, url))
                    db.execute("INSERT INTO reports VALUES(?,?)", (url, report))
                db.execute("INSERT INTO entries(feed,title,url) VALUES('weather','selected','pending')")
            def cli(script, *args):
                return json.loads(subprocess.check_output([sys.executable, SCRIPTS / script, *args]))
            archived = cli("archive_jma.py", "municipal-history", path, "selected", CODE)
            local = cli("inspect_jma.py", "--municipal-history", CODE, xml)
            self.assertEqual(archived.pop("pendingDownloads"), 1)
            self.assertEqual(len(archived["reports"]), 1)
            self.assertEqual(archived["reports"][0].pop("source"), "saved")
            self.assertEqual(local["reports"][0].pop("source"), str(xml))
            self.assertEqual(local, archived)
            before = path.read_bytes()
            window = ("--issued-through", "2026-02-16")
            filtered = cli("archive_jma.py", "municipal-history", path, "selected", CODE, *window)
            self.assertEqual(filtered.pop("pendingDownloads"), 1)
            self.assertEqual(filtered, cli("inspect_jma.py", "--municipal-history", CODE, *window, xml))
            self.assertEqual(filtered["reports"], [])
            self.assertEqual(filtered["issueWindowJst"]["reportsAfter"], 1)
            self.assertEqual(path.read_bytes(), before)

    def test_capture_can_commit_pending_report_while_history_is_replayed(self):
        body = bulletin("2026-02-17T00:32:00Z")
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "archive.db"
            with closing(open_archive(path)) as reader, closing(open_archive(path)) as writer:
                writer.execute("PRAGMA busy_timeout=0")
                with writer:
                    for url in ("saved", "pending"):
                        writer.execute("INSERT INTO entries(feed,title,url) VALUES('weather','W',?)", (url,))
                    writer.execute("INSERT INTO reports VALUES('saved',?)", (body,))

                def read_while_capturing(documents, code, **bounds):
                    first = next(documents)
                    with writer:
                        writer.execute("INSERT INTO reports VALUES('pending',?)", (body,))
                    return municipal_history([first, *documents], code, **bounds)

                with patch("archive_jma.municipal_history", side_effect=read_while_capturing):
                    result = archived_municipal_history(reader, "W", CODE)
                self.assertEqual(result["pendingDownloads"], 1)
                self.assertEqual([r["source"] for r in result["reports"]], ["saved"])
                after = archived_municipal_history(reader, "W", CODE)
                self.assertEqual((after["pendingDownloads"], len(after["reports"])), (0, 2))
