from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from threading import Barrier
import subprocess
import sys
import tempfile
import unittest
from xml.etree import ElementTree as ET

from archive_jma import ATOM, BASE, FEEDS, capture, open_archive


TITLE = "気象警報・注意報（Ｈ２７）"
R1 = BASE + "/data/20260101_A.xml"
R2 = BASE + "/data/20260102_B.xml"
REPORT = b"""<?xml version="1.0" encoding="UTF-8"?>\r\n<Report xmlns="http://xml.kishou.go.jp/jmaxml1/">
<Control><Title>Fixture</Title></Control><Head xmlns="http://xml.kishou.go.jp/jmaxml1/informationBasis1/"/>
</Report>"""


def atom(entries):
    feed = ET.Element(ATOM + "feed")
    for title, url in entries:
        entry = ET.SubElement(feed, ATOM + "entry")
        ET.SubElement(entry, ATOM + "title").text = title
        ET.SubElement(entry, ATOM + "link", href=url, type="application/xml")
    return ET.tostring(feed)


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "reports.db"
        self.db = open_archive(self.path)
        self.addCleanup(self.db.close)
        self.feed = atom([(TITLE, R1), (TITLE, R1), ("other", R1), (TITLE, R2)])
        self.downloads = []
        self.validators = []

    def request(self, url, modified=None):
        if url in FEEDS.values():
            self.validators.append(modified)
            return self.feed, "fixture-mtime"
        self.downloads.append(url)
        return REPORT, None

    def test_repeat_poll_drains_queue_without_refetching_saved_reports(self):
        first = capture(self.db, "weather", TITLE, request=self.request)
        self.assertEqual((first["saved"], first["pending"]), ([R1], 1))
        self.feed = None  # 304 response
        self.assertEqual(
            capture(self.db, "weather", TITLE, request=self.request)["saved"], [R2]
        )
        self.feed = atom([(TITLE, R2), (TITLE, R1)])
        self.assertEqual(
            capture(self.db, "weather", TITLE, request=self.request)["pending"], 0
        )
        self.assertEqual(self.downloads, [R1, R2])
        self.assertEqual(self.validators, [None, "fixture-mtime", "fixture-mtime"])
        script = Path(__file__).with_name("archive_jma.py")
        self.assertEqual(
            subprocess.check_output([sys.executable, script, "read", self.path, R1]),
            REPORT,
        )
        self.assertEqual(
            subprocess.check_output(
                [sys.executable, script, "list", self.path, "weather", TITLE], text=True
            ).splitlines(),
            [R1, R2],
        )

    def test_two_collectors_share_one_download(self):
        self.feed = atom([(TITLE, R1)])
        started = Barrier(2)

        def run():
            with closing(open_archive(self.path)) as db:
                started.wait(timeout=5)
                return capture(db, "weather", TITLE, request=self.request)

        with ThreadPoolExecutor(2) as pool:
            results = [pool.submit(run) for _ in range(2)]
            saved = [url for job in results for url in job.result()["saved"]]
        self.assertEqual(saved, [R1])
        self.assertEqual(self.downloads, [R1])

    def test_failed_report_can_retry_after_it_leaves_the_feed(self):
        def broken(url, modified=None):
            if url == R1:
                return b"<incomplete", None
            return self.request(url, modified)

        first = capture(self.db, "weather", TITLE, limit=2, request=broken)
        self.assertEqual(first["saved"], [R2])
        self.assertEqual(first["errors"][0]["url"], R1)
        self.feed = atom([])
        self.assertEqual(
            capture(self.db, "weather", TITLE, request=self.request),
            {"saved": [R1], "pending": 0, "errors": []},
        )

    def test_accepts_only_official_xml_and_keeps_other_titles_isolated(self):
        self.feed = atom(
            [
                (TITLE, "https://example.invalid/report.xml"),
                (TITLE, BASE + "/data/../other.xml"),
                ("other", R1),
                (TITLE, R2),
            ]
        )
        result = capture(self.db, "weather", TITLE, limit=10, request=self.request)
        self.assertEqual(self.downloads, [R2])
        self.assertEqual(len(result["errors"]), 2)
        self.assertEqual(
            capture(self.db, "weather", "other", request=self.request)["saved"], [R1]
        )
        self.assertIsNone(self.validators[-1])

    def test_broken_feed_does_not_replace_validator_or_discard_pending_work(self):
        capture(self.db, "weather", TITLE, request=self.request)
        self.feed = b"<wrong/>"
        retry = capture(self.db, "weather", TITLE, request=self.request)
        self.assertEqual(retry["saved"], [R2])
        self.assertEqual(retry["errors"][0]["url"], FEEDS["weather"])
        self.assertEqual(
            self.db.execute("SELECT modified FROM feeds").fetchone()[0], "fixture-mtime"
        )
