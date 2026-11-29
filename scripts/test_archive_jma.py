import io
import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, redirect_stdout
from pathlib import Path
from threading import Barrier
from unittest.mock import patch
from xml.etree import ElementTree as ET

from archive_jma import (
    ATOM, BASE, FEEDS, HAZARD_TITLES, LONG_FEEDS, capture, main,
    open_archive, run_capture, run_captures,
)

TITLE = "気象警報・注意報（Ｈ２７）"
LANDSLIDE = "気象警報・注意報（Ｒ０６）（土砂）"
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

    def test_capture_hazards_cli_selects_four_products_and_resumes_each_feed(self):
        rain = "気象警報・注意報（Ｒ０６）（大雨）"
        typhoon = "台風の暴風域に入る確率"
        volcano = "噴火警報・予報"
        r3, r4 = BASE + "/data/C.xml", BASE + "/data/D.xml"
        feeds = {
            FEEDS["weather"]: atom([(rain, R1), (LANDSLIDE, R2), (volcano, r4)]),
            LONG_FEEDS["weather"]: atom([(rain, R1), (typhoon, r3)]),
            FEEDS["volcano"]: atom([(volcano, r4), (rain, R1)]),
            LONG_FEEDS["volcano"]: atom([(volcano, r4)]),
        }
        requests = []

        def request(url, validator=None):
            requests.append((url, validator))
            if url in feeds:
                return (None if validator else feeds[url]), url
            return REPORT, None

        output = io.StringIO()
        with (
            patch("sys.argv", ["archive_jma.py", "capture-hazards", str(self.path), "--limit", "2", "--backfill"]),
            patch("archive_jma.capture", side_effect=lambda *a, **kw: capture(*a, **kw, request=request)),
            redirect_stdout(output),
        ):
            self.assertEqual(main(), 0)
            self.assertEqual(main(), 0)
        weather, volcanic, resumed_weather, resumed_volcanic = map(json.loads, output.getvalue().splitlines())
        self.assertEqual((weather["feed"], weather["saved"], weather["pending"]), ("weather", [R1, R2], 1))
        self.assertEqual((volcanic["feed"], volcanic["saved"], volcanic["pending"]), ("volcano", [r4], 0))
        self.assertEqual((resumed_weather["saved"], resumed_volcanic["saved"]), ([r3], []))
        for url in feeds:
            self.assertEqual([v for u, v in requests if u == url], [None, url])
        self.assertCountEqual([u for u, _ in requests if u not in feeds], [R1, R2, r3, r4])
        entries = self.db.execute("SELECT feed,title,url FROM entries").fetchall()
        self.assertCountEqual(entries, [("weather", rain, R1), ("weather", LANDSLIDE, R2),
                                       ("weather", typhoon, r3), ("volcano", volcano, r4)])

    def test_combined_capture_finishes_volcanic_work_after_weather_outage(self):
        def request(url, modified=None):
            if url == FEEDS["weather"]:
                raise OSError("weather feed unavailable")
            if url == FEEDS["volcano"]:
                return atom([("噴火警報・予報", R1)]), "v"
            return REPORT, None

        output = io.StringIO()
        with (
            patch("archive_jma.capture", side_effect=lambda *a, **kw: capture(*a, **kw, request=request)),
            redirect_stdout(output),
        ):
            self.assertEqual(run_captures(self.db, HAZARD_TITLES, 1, watch=False), 1)
        weather, volcanic = map(json.loads, output.getvalue().splitlines())
        self.assertEqual(weather["errors"][0]["url"], FEEDS["weather"])
        self.assertEqual(volcanic["saved"], [R1])

    def test_combined_once_tries_volcanic_feed_after_busy_weather_archive(self):
        output = io.StringIO()
        with (
            patch("archive_jma.capture", side_effect=[
                sqlite3.OperationalError("database is locked"),
                {"saved": [], "pending": 0, "errors": []},
            ]),
            redirect_stdout(output),
        ):
            self.assertEqual(run_captures(self.db, HAZARD_TITLES, 1, watch=False), 1)
        weather, volcanic = map(json.loads, output.getvalue().splitlines())
        self.assertIsNone(weather["saved"])
        self.assertIsNone(weather["pending"])
        self.assertEqual(volcanic, {"feed": "volcano", "saved": [], "pending": 0, "errors": []})

    def test_combined_watch_spaces_each_feed_independently_after_slow_download(self):
        now = 0
        calls = []

        def wait(seconds):
            nonlocal now
            now += seconds

        def poll(db, feed, titles, limit, *, backfill):
            if len(calls) == 10:
                raise KeyboardInterrupt
            calls.append((feed, now, backfill))
            if len(calls) == 1:
                wait(75)
            if len(calls) == 6:
                wait(3455)
            return {"saved": [], "pending": 0, "errors": []}

        with (
            patch("archive_jma.capture", side_effect=poll),
            patch("archive_jma.time.monotonic", side_effect=lambda: now),
            patch("archive_jma.time.sleep", side_effect=wait),
            redirect_stdout(io.StringIO()),
            self.assertRaises(KeyboardInterrupt),
        ):
            run_captures(self.db, HAZARD_TITLES, 1, watch=True, backfill=True)
        self.assertEqual(calls[::2], [("weather", 0, True), ("weather", 75, False),
                                     ("weather", 135, False), ("weather", 3650, True),
                                     ("weather", 3710, False)])
        self.assertEqual(calls[1::2], [("volcano", 75, True), ("volcano", 135, False),
                                      ("volcano", 195, False), ("volcano", 3650, False),
                                      ("volcano", 3710, True)])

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

    def test_backfill_uses_independent_validators_and_the_same_durable_queue(self):
        # Populate an archive exactly as the original collector did.
        self.feed = atom([(TITLE, R1)])
        capture(self.db, "weather", TITLE, request=self.request)
        calls = []

        def request(url, modified=None):
            calls.append((url, modified))
            if url == FEEDS["weather"]:
                return None, modified
            if url == LONG_FEEDS["weather"]:
                if modified:
                    return None, modified
                return atom([(TITLE, R1), (TITLE, R2), ("other", BASE + "/data/C.xml")]), "history"
            return self.request(url, modified)

        # The existing fast validator must never be sent to the historical endpoint.
        first = capture(self.db, "weather", TITLE, request=request, backfill=True)
        self.assertEqual(first, {"saved": [R2], "pending": 0, "errors": []})
        self.assertEqual(calls, [(FEEDS["weather"], "fixture-mtime"), (LONG_FEEDS["weather"], None), (R2, None)])
        with closing(open_archive(self.path)) as reopened:
            calls.clear()
            self.assertEqual(capture(reopened, "weather", TITLE, request=request, backfill=True)["saved"], [])
            self.assertEqual(calls, [(FEEDS["weather"], "fixture-mtime"), (LONG_FEEDS["weather"], "history")])
            self.assertEqual(self.downloads, [R1, R2])

    def test_current_reports_precede_backfill_after_restart_and_304(self):
        third, fourth = BASE + "/data/C.xml", BASE + "/data/D.xml"
        fast, long_feed = FEEDS["weather"], LONG_FEEDS["weather"]
        snapshot = []
        version = "fast-1"

        def request(url, modified=None):
            if url == fast:
                return (None if modified == version else atom(snapshot)), version
            if url == long_feed:
                return atom([(TITLE, R1), (TITLE, R2), (TITLE, third)]), "long-1"
            return self.request(url, modified)

        capture(self.db, "weather", TITLE, request=request, backfill=True)
        # A newer report and a URL already queued from backfill both enter the fast feed.
        snapshot.extend([(TITLE, fourth), (TITLE, third)])
        version = "fast-2"
        result = capture(self.db, "weather", TITLE, request=request)
        self.assertIn(result["saved"][0], (third, fourth))
        with closing(open_archive(self.path)) as reopened:
            capture(reopened, "weather", TITLE, request=request)
            capture(reopened, "weather", TITLE, request=request)
        self.assertEqual(self.downloads[0], R1)
        self.assertCountEqual(self.downloads[1:3], [third, fourth])
        self.assertEqual(self.downloads[3:], [R2])

    def test_rotated_and_failed_fast_reports_leave_room_for_other_work(self):
        third = BASE + "/data/C.xml"
        capture(self.db, "weather", TITLE, request=self.request)
        self.feed = atom([(TITLE, third)])
        attempts = []

        def interrupted(url, modified=None):
            if url == third:
                attempts.append(url)
                raise OSError("interrupted")
            return self.request(url, modified)

        # R2 has left the fast feed but is still queued. C receives the next slot.
        result = capture(self.db, "weather", TITLE, request=interrupted)
        self.assertEqual(result["errors"], [{"url": third, "message": "interrupted"}])
        self.assertEqual(result["pending"], 2)
        self.feed = None
        self.assertEqual(capture(self.db, "weather", TITLE, request=interrupted)["saved"], [R2])
        self.assertEqual(attempts, [third])
        self.assertEqual(capture(self.db, "weather", TITLE, request=self.request)["saved"], [third])

    def test_refreshing_one_title_preserves_other_titles_fast_snapshots(self):
        third, fourth = BASE + "/data/C.xml", BASE + "/data/D.xml"
        self.feed = atom([(TITLE, R1), (LANDSLIDE, third)])
        # Backfill was queued before either live URL.
        with self.db:
            self.db.executemany("INSERT INTO entries(feed,title,url) VALUES(?,?,?)",
                                [("weather", TITLE, R2), ("weather", TITLE, fourth)])
        both = [TITLE, LANDSLIDE]
        self.assertEqual(capture(self.db, "weather", both, request=self.request)["saved"], [R1])
        self.assertEqual(capture(self.db, "weather", TITLE, request=self.request)["saved"], [R2])
        # Both titles have the same validator. A 304 must retain LANDSLIDE's fast URL.
        self.feed = None
        self.assertEqual(capture(self.db, "weather", both, request=self.request)["saved"], [third])

    def test_pre_snapshot_archive_refreshes_fast_feed_once_and_keeps_backlog(self):
        third = BASE + "/data/C.xml"
        with self.db:
            self.db.execute("DROP TABLE fast_entries")
            self.db.executemany("INSERT INTO feeds VALUES(?,?,?)",
                                [("weather", TITLE, "old-fast"), ("weather", LANDSLIDE, "untouched"),
                                 (LONG_FEEDS["weather"], TITLE, "old-long")])
            self.db.executemany("INSERT INTO entries(feed,title,url) VALUES(?,?,?)",
                                [("weather", TITLE, R1), ("weather", TITLE, R2)])
            self.db.execute("INSERT INTO reports VALUES(?,?)", (R1, REPORT))
        seen = []

        def request(url, modified=None):
            if url in (FEEDS["weather"], LONG_FEEDS["weather"]):
                seen.append((url, modified))
                if modified:
                    return None, modified
                return atom([(TITLE, third)]), "fast-with-snapshot"
            return self.request(url, modified)

        with closing(open_archive(self.path)) as reopened:
            self.assertEqual(capture(reopened, "weather", TITLE, request=request, backfill=True)["saved"], [third])
            self.assertEqual(capture(reopened, "weather", TITLE, request=request)["saved"], [R2])
            self.assertEqual(reopened.execute("SELECT title,modified FROM feeds WHERE feed='weather'").fetchall(),
                             [(LANDSLIDE, "untouched")])
        self.assertEqual(seen, [(FEEDS["weather"], None), (LONG_FEEDS["weather"], "old-long"),
                                (FEEDS["weather"], "fast-with-snapshot")])
        self.assertEqual(self.downloads, [third, R2])

    def test_tied_retries_keep_queue_order_even_if_only_the_second_is_current(self):
        self.feed = atom([(TITLE, R2)])
        with self.db:
            self.db.executemany("INSERT INTO entries(feed,title,url,attempted) VALUES(?,?,?,?)",
                                [("weather", TITLE, R1, 42), ("weather", TITLE, R2, 42)])
        self.assertEqual(capture(self.db, "weather", TITLE, request=self.request)["saved"], [R1])

    def test_multiple_titles_share_one_refresh_limit_and_report_queue(self):
        third = BASE + "/data/landslide.xml"
        self.feed = atom([(TITLE, R1), (LANDSLIDE, R1), (LANDSLIDE, third),
                          ("ignored", BASE + "/data/ignored.xml"), (TITLE, R2)])
        titles = [TITLE, LANDSLIDE, TITLE]
        first = capture(self.db, "weather", titles, limit=1, request=self.request)
        self.assertEqual(first, {"saved": [R1], "pending": 2, "errors": []})
        self.assertEqual(self.validators, [None])
        self.feed = None
        with closing(open_archive(self.path)) as reopened:
            second = capture(reopened, "weather", list(reversed(titles)), limit=2, request=self.request)
        self.assertEqual(second, {"saved": [third, R2], "pending": 0, "errors": []})
        self.assertEqual(self.validators, [None, "fixture-mtime"])
        self.assertEqual(self.downloads, [R1, third, R2])
        for title, expected in ((TITLE, [R1, R2]), (LANDSLIDE, [R1, third])):
            urls = subprocess.check_output([sys.executable, Path(__file__).with_name("archive_jma.py"),
                                            "list", self.path, "weather", title], text=True).splitlines()
            self.assertEqual(urls, expected)

    def test_changing_selection_refreshes_unseen_or_stale_titles_in_each_feed(self):
        calls = []
        def request(url, modified=None):
            if url in (FEEDS["weather"], LONG_FEEDS["weather"]):
                calls.append((url, modified))
                version = versions[url]
                if modified == version:
                    return None, modified
                return atom([(TITLE, R1), (LANDSLIDE, R2)]), version
            return self.request(url, modified)

        fast, slow = FEEDS["weather"], LONG_FEEDS["weather"]
        versions = {fast: "fast-v1", slow: "slow-v1"}
        capture(self.db, "weather", TITLE, request=request, backfill=True)
        calls.clear()
        both = [TITLE, LANDSLIDE]
        self.assertEqual(capture(self.db, "weather", both, request=request, backfill=True)["saved"], [R2])
        self.assertEqual(calls, [(fast, None), (slow, None)])
        versions[fast] = "fast-v2"
        calls.clear()
        capture(self.db, "weather", LANDSLIDE, request=request)
        self.assertEqual(calls, [(fast, "fast-v1")])
        calls.clear()
        capture(self.db, "weather", both, request=request, backfill=True)
        self.assertEqual(calls, [(fast, None), (slow, "slow-v1")])
        calls.clear()
        capture(self.db, "weather", both, request=request, backfill=True)
        self.assertEqual(calls, [(fast, "fast-v2"), (slow, "slow-v1")])
        self.assertEqual(self.downloads, [R1, R2])

    def test_failed_shared_url_is_tried_once_and_retries_after_other_work(self):
        self.feed = atom([(TITLE, R1), (LANDSLIDE, R1), (LANDSLIDE, R2)])
        def broken(url, modified=None):
            if url == R1:
                self.downloads.append(url)
                raise OSError("interrupted")
            return self.request(url, modified)
        both = [TITLE, LANDSLIDE]
        result = capture(self.db, "weather", both, limit=2, request=broken)
        self.assertEqual(result, {"saved": [R2], "pending": 1,
                                  "errors": [{"url": R1, "message": "interrupted"}]})
        self.feed = atom([])
        self.assertEqual(capture(self.db, "weather", LANDSLIDE, request=self.request)["saved"], [R1])
        self.assertEqual(self.downloads, [R1, R2, R1])
        self.assertEqual(capture(self.db, "weather", both, request=self.request)["pending"], 0)

    def test_overlapping_collectors_save_one_copy_and_keep_both_title_indexes(self):
        self.feed = atom([(TITLE, R1), (LANDSLIDE, R1)])
        ready = Barrier(2)
        def collect(titles):
            with closing(open_archive(self.path)) as db:
                ready.wait(timeout=5)
                return capture(db, "weather", titles, request=self.request)
        with ThreadPoolExecutor(2) as pool:
            jobs = [pool.submit(collect, selection) for selection in (TITLE, [LANDSLIDE, TITLE])]
            self.assertEqual([url for job in jobs for url in job.result()["saved"]], [R1])
        self.assertEqual(self.downloads, [R1])
        self.assertEqual(
            set(self.db.execute("SELECT title, url FROM entries")), {(TITLE, R1), (LANDSLIDE, R1)}
        )

    def test_volcano_backfill_recovers_while_fast_feed_is_offline(self):
        def request(url, modified=None):
            if url == FEEDS["volcano"]:
                raise OSError("offline")
            if url == LONG_FEEDS["volcano"]:
                return atom([(TITLE, R1), (TITLE, R2)]), "history"
            return self.request(url, modified)

        first = capture(self.db, "volcano", TITLE, request=request, backfill=True)
        self.assertEqual(first["errors"], [{"url": FEEDS["volcano"], "message": "offline"}])
        self.assertEqual((first["saved"], first["pending"]), ([R1], 1))
        # A regular capture still drains history discovered on the earlier run.
        second = capture(self.db, "volcano", TITLE, request=request)
        self.assertEqual((second["saved"], second["pending"]), ([R2], 0))
        self.assertEqual(self.downloads, [R1, R2])

    def test_invalid_long_feed_leaves_fast_queue_intact(self):
        def request(url, modified=None):
            if url == LONG_FEEDS["weather"]:
                return b"<broken/>", None
            return self.request(url, modified)

        result = capture(self.db, "weather", TITLE, limit=2, request=request, backfill=True)
        self.assertEqual(result["saved"], [R1, R2])
        self.assertEqual(result["errors"][0]["url"], LONG_FEEDS["weather"])

    def test_watch_backfill_runs_at_start_and_after_an_hour(self):
        times = [0, 60, 3599, 3600, 10810]
        history = []

        def poll(*args, backfill):
            history.append(backfill)
            return {"saved": [], "pending": 0, "errors": []}

        with (
            patch("archive_jma.capture", side_effect=poll),
            patch("archive_jma.time.monotonic", side_effect=[t for t in times for _ in range(2)]),
            patch("archive_jma.time.sleep", side_effect=[None] * 4 + [KeyboardInterrupt]),
            redirect_stdout(io.StringIO()),
            self.assertRaises(KeyboardInterrupt),
        ):
            run_capture(self.db, "weather", TITLE, 1, watch=True, backfill=True)
        self.assertEqual(history, [True, False, False, True, True])

    def test_watch_recovers_and_processes_rotating_feed_at_minute_intervals(self):
        now = 0
        sleeps = []
        polls = []

        def wait(seconds):
            nonlocal now
            sleeps.append(seconds)
            now += seconds

        def request(url, modified=None):
            if url == FEEDS["weather"]:
                if len(polls) == 3:
                    raise KeyboardInterrupt
                polls.append((now, modified))
                if len(polls) == 1:
                    raise OSError("offline")
                if len(polls) == 3:
                    return None, modified
            return self.request(url, modified)

        def run(*args, **kwargs):
            nonlocal now
            result = capture(*args, request=request, **kwargs)
            # The second capture takes longer than one interval.
            now += 75 if len(polls) == 2 else 4
            return result

        output = io.StringIO()
        with (
            patch("archive_jma.capture", side_effect=run),
            patch("archive_jma.time.monotonic", side_effect=lambda: now),
            patch("archive_jma.time.sleep", side_effect=wait),
            redirect_stdout(output),
            self.assertRaises(KeyboardInterrupt),
        ):
            run_capture(self.db, "weather", TITLE, 1, watch=True)
        results = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual(polls, [(0, None), (60, None), (135, "fixture-mtime")])
        self.assertEqual(sleeps, [56, 56])
        self.assertEqual(results[0]["errors"][0]["message"], "offline")
        self.assertEqual([result["saved"] for result in results], [[], [R1], [R2]])
        self.assertEqual(self.downloads, [R1, R2])

    def test_watch_resumes_after_another_writer_releases_the_archive(self):
        self.db.execute("PRAGMA busy_timeout=0")
        output = io.StringIO()
        with closing(sqlite3.connect(self.path)) as writer:
            writer.execute("BEGIN IMMEDIATE")

            def wait(_seconds):
                if writer.in_transaction:
                    writer.rollback()
                else:
                    raise KeyboardInterrupt

            with (
                patch("archive_jma.time.sleep", side_effect=wait),
                patch("archive_jma.capture", side_effect=lambda *args, **kwargs: capture(*args, request=self.request, **kwargs)),
                redirect_stdout(output),
                self.assertRaises(KeyboardInterrupt),
            ):
                run_capture(self.db, "weather", TITLE, 1, watch=True)
        blocked, resumed = map(json.loads, output.getvalue().splitlines())
        self.assertEqual(blocked["errors"][0]["message"], "database is locked")
        self.assertIsNone(blocked["pending"])
        self.assertIsNone(blocked["saved"])
        self.assertEqual(resumed["saved"], [R1])
        self.assertEqual(resumed["pending"], 1)

    def test_busy_startup_retries_historical_discovery_on_the_next_poll(self):
        checks = []

        def poll(*args, backfill):
            checks.append(backfill)
            if len(checks) == 1:
                raise sqlite3.OperationalError("database is locked")
            return {"saved": [], "pending": 0, "errors": []}

        with (
            patch("archive_jma.capture", side_effect=poll),
            patch("archive_jma.time.sleep", side_effect=[None, KeyboardInterrupt]),
            redirect_stdout(io.StringIO()),
            self.assertRaises(KeyboardInterrupt),
        ):
            run_capture(self.db, "weather", TITLE, 1, watch=True, backfill=True)
        self.assertEqual(checks, [True, True])

    def test_watch_surfaces_unrecoverable_storage_errors(self):
        self.db.execute("DROP TABLE feeds")
        with self.assertRaisesRegex(sqlite3.OperationalError, "no such table"):
            run_capture(self.db, "weather", TITLE, 1, watch=True)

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
