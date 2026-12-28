import hashlib
import io
import archive_jma
import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, redirect_stdout
from pathlib import Path
from threading import Barrier, Event
from unittest.mock import patch
from xml.etree import ElementTree as ET

from archive_jma import main, ATOM, BASE, FEEDS, LONG_FEEDS, capture, download_pending, next_downloads, open_archive, run_capture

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

    def test_capture_backlog_counts_failed_shared_download_and_clears_on_retry(self):
        rain, landslide, wind = archive_jma.HAZARD_TITLES["weather"]
        volcano, = archive_jma.HAZARD_TITLES["volcano"]
        requests = []

        def request(url, modified=None):
            requests.append(url)
            if url == FEEDS["weather"]:
                return atom([(rain, R1), (landslide, R1), (wind, R2)]), "w"
            if url == FEEDS["volcano"]:
                return atom([(volcano, R2)]), "v"
            if url == R1 and requests.count(R1) == 1:
                raise OSError("fixture outage")
            return REPORT, None

        output = io.StringIO()
        with (
            patch("sys.argv", ["archive_jma.py", "capture-hazards", str(self.path),
                               "--show-backlog", "--limit", "1"]),
            patch("archive_jma.capture", side_effect=lambda *a, **kw: capture(*a, **kw, request=request)),
            patch("archive_jma.time.time", return_value=1),
            redirect_stdout(output),
        ):
            self.assertEqual(main(), 1)
            self.assertEqual(main(), 0)
        weather, volcanic, resumed, final = map(json.loads, output.getvalue().splitlines())
        self.assertEqual(weather["saved"], [])
        self.assertEqual(weather["pending"], 2)
        retry = {"pending": 1, "retryPending": 1, "oldestRetryAttemptJst": "1970-01-01T09:00:01.000+09:00"}
        empty = {"pending": 0, "retryPending": 0, "oldestRetryAttemptJst": None}
        self.assertEqual(weather["backlog"], {
            **retry, "pending": 2,
            "products": [{"title": rain, **retry}, {"title": landslide, **retry},
                         {"title": wind, **empty, "pending": 1}],
        })
        self.assertEqual(volcanic["saved"], [R2])
        self.assertEqual(resumed["saved"], [R1])
        for batch in (volcanic, resumed, final):
            self.assertEqual(batch["pending"], 0)
            self.assertEqual(batch["backlog"], {
                **empty, "products": [{"title": title, **empty}
                                      for title in archive_jma.HAZARD_TITLES[batch["feed"]]],
            })
        self.assertEqual(requests.count(R1), 2)
        self.assertEqual(requests.count(R2), 1)

    def test_selected_backlog_tracks_capture_download_and_retry_cooldown(self):
        def run(command, *options, exit_code=0):
            output = io.StringIO()
            with (
                patch("sys.argv", ["archive_jma.py", command, str(self.path), "weather",
                                   TITLE, "other", TITLE, "missing", "--show-backlog", *options]),
                redirect_stdout(output),
            ):
                self.assertEqual(main(), exit_code)
            return json.loads(output.getvalue())

        def fail(url, modified=None):
            if url == FEEDS["weather"]:
                return self.feed, "version"
            raise OSError("fixture error")

        with (
            patch("archive_jma.time.time", return_value=100),
            patch("archive_jma.capture", side_effect=lambda *a, **kw: capture(*a, **kw, request=fail)),
            patch("archive_jma.fetch", side_effect=self.request),
        ):
            batch = run("capture", exit_code=1)
            self.assertEqual(batch["pending"], 2)
            self.assertEqual(batch["backlog"]["retryPending"], 1)
            self.assertEqual([(p["title"], p["pending"], p["retryPending"]) for p in batch["backlog"]["products"]],
                             [(TITLE, 2, 1), ("other", 1, 1), ("missing", 0, 0)])
            waiting = run("retry", "--min-retry-age", "60")
            self.assertEqual(waiting["saved"], [])
            self.assertEqual(waiting["backlog"], batch["backlog"])
            downloaded = run("download")
            self.assertEqual(downloaded["saved"], [R2])
            self.assertEqual(downloaded["pending"], 1)
            self.assertEqual(downloaded["backlog"]["retryPending"], 1)
            retried = run("retry")
            self.assertEqual(retried["saved"], [R1])
            self.assertEqual(retried["backlog"]["pending"], 0)
            self.assertTrue(all(p["pending"] == 0 for p in retried["backlog"]["products"]))
        self.assertEqual(self.downloads, [R2, R1])

    def test_download_snapshot_busy_preserves_committed_batch(self):
        capture(self.db, "weather", TITLE, request=self.request)
        output = io.StringIO()
        with (
            patch("sys.argv", ["archive_jma.py", "download", str(self.path), "weather", TITLE, "--show-backlog"]),
            patch("archive_jma.fetch", side_effect=self.request),
            patch("archive_jma.captured_backlog", side_effect=sqlite3.OperationalError("database is locked")),
            redirect_stdout(output),
        ):
            self.assertEqual(main(), 1)
        self.assertEqual(json.loads(output.getvalue()), {
            "saved": [R2], "pending": 0, "backlog": None, "errors": [{"message": "database is locked"}],
        })
        self.assertEqual(self.downloads, [R1, R2])

    def test_capture_backlog_busy_read_preserves_saved_results_and_next_feed(self):
        output = io.StringIO()
        with (
            patch("archive_jma.capture", side_effect=[
                {"saved": [R1], "pending": 2, "errors": [{"message": "feed outage"}]},
                {"saved": [], "pending": 0, "errors": []},
            ]),
            patch("archive_jma.captured_backlog", side_effect=[
                sqlite3.OperationalError("database is locked"), {"pending": 0},
            ]),
            redirect_stdout(output),
        ):
            self.assertEqual(archive_jma.run_captures(
                self.db, archive_jma.HAZARD_TITLES, 1, watch=False, show_backlog=True,
            ), 1)
        weather, volcanic = map(json.loads, output.getvalue().splitlines())
        self.assertEqual(weather["saved"], [R1])
        self.assertEqual(weather["pending"], 2)
        self.assertIsNone(weather["backlog"])
        self.assertEqual([e["message"] for e in weather["errors"]], ["feed outage", "database is locked"])
        self.assertEqual(volcanic["backlog"]["pending"], 0)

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
            self.assertEqual(archive_jma.run_captures(self.db, archive_jma.HAZARD_TITLES, 1, watch=False), 1)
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
            self.assertEqual(archive_jma.run_captures(self.db, archive_jma.HAZARD_TITLES, 1, watch=False), 1)
        weather, volcanic = map(json.loads, output.getvalue().splitlines())
        self.assertIsNone(weather["saved"])
        self.assertIsNone(weather["pending"])
        self.assertEqual(volcanic, {"feed": "volcano", "saved": [], "pending": 0, "errors": []})

    def test_combined_watch_stops_before_starting_another_feed(self):
        stopped = Event()
        feeds = []

        def poll(db, feed, titles, limit, **options):
            feeds.append(feed)
            stopped.set()
            return {"saved": [], "pending": 0, "errors": []}

        with patch("archive_jma.capture", side_effect=poll), redirect_stdout(io.StringIO()):
            self.assertEqual(archive_jma.run_captures(
                self.db, archive_jma.HAZARD_TITLES, 1, watch=True, stop_event=stopped,
            ), 0)
        self.assertEqual(feeds, ["weather"])

    def test_combined_watch_spaces_each_feed_independently_after_slow_download(self):
        now = 0
        calls = []

        def wait(seconds):
            nonlocal now
            now += seconds

        def poll(db, feed, titles, limit, *, backfill, reserve_retry):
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
            archive_jma.run_captures(self.db, archive_jma.HAZARD_TITLES, 1, watch=True, backfill=True)
        self.assertEqual(calls[::2], [("weather", 0, True), ("weather", 75, False),
                                     ("weather", 135, False), ("weather", 3650, True),
                                     ("weather", 3710, False)])
        self.assertEqual(calls[1::2], [("volcano", 75, True), ("volcano", 135, False),
                                      ("volcano", 195, False), ("volcano", 3650, False),
                                      ("volcano", 3710, True)])

    def test_combined_reserves_a_retry_in_each_feed_without_duplicate_downloads(self):
        rain = "気象警報・注意報（Ｒ０６）（大雨）"
        volcano = "噴火警報・予報"
        fresh = [f"{BASE}/data/news_{i}.xml" for i in range(4)]
        with self.db:
            self.db.executemany("INSERT INTO entries VALUES(?,?,?,?)", [
                ("weather", rain, R1, 1), ("volcano", volcano, R2, 2),
            ])
        feeds = {
            FEEDS["weather"]: atom([(rain, fresh[0]), (LANDSLIDE, fresh[1])]),
            FEEDS["volcano"]: atom([(volcano, fresh[0]), (volcano, fresh[2]), (volcano, fresh[3])]),
        }
        downloaded = []

        def request(url, modified=None):
            if url in feeds:
                return feeds[url], None
            downloaded.append(url)
            return REPORT, None

        output = io.StringIO()
        with (
            patch("sys.argv", ["archive_jma.py", "capture-hazards", str(self.path),
                               "--limit", "2", "--reserve-retry"]),
            patch("archive_jma.capture", side_effect=lambda *a, **kw: capture(*a, **kw, request=request)),
            redirect_stdout(output),
        ):
            self.assertEqual(main(), 0)
        weather, volcanic = map(json.loads, output.getvalue().splitlines())
        self.assertEqual(weather["saved"], [fresh[0], R1])
        self.assertEqual(volcanic["saved"], [fresh[2], R2])
        self.assertEqual([weather["pending"], volcanic["pending"]], [1, 1])
        self.assertEqual(downloaded, [fresh[0], R1, fresh[2], R2])

    def test_previews_reject_invalid_pending_times_before_ranking_or_rendering(self):
        rain = archive_jma.HAZARD_TITLES["weather"][0]
        with self.db:
            self.db.execute("INSERT INTO entries VALUES(?,?,?,?)", ("weather", rain, R1, 0))
        for invalid in (-1, float("inf"), "private-clock", b"private-clock", 1e100):
            with self.db:
                self.db.execute("INSERT OR REPLACE INTO entries VALUES(?,?,?,?)", ("weather", rain, R2, invalid))
            before = self.path.read_bytes()
            for mode, flags in [
                ("pending", ["weather", rain, "--limit", "1"]),
                ("pending", ["weather", rain, "--retries-only", "--min-retry-age", "30"]),
                ("pending-hazards", ["--show-total", "--rounds", "2"]),
                ("pending-hazards", ["--html", "--limit", "2", "--compare-retries"]),
            ]:
                argv = ["archive_jma.py", mode, str(self.path), *flags]
                with self.subTest(invalid=invalid, mode=mode, flags=flags), patch.object(sys, "argv", argv), \
                        redirect_stdout(io.StringIO()) as out:
                    with self.assertRaisesRegex(ValueError, "^Invalid retry timestamp in the local archive$"):
                        main()
                    self.assertEqual(out.getvalue(), "")
            self.assertEqual(self.path.read_bytes(), before)

    def test_validate_each_selected_product_before_grouping_and_ignore_saved_or_unrelated_rows(self):
        rain = archive_jma.HAZARD_TITLES["weather"][0]
        with self.db:
            self.db.executemany("INSERT INTO entries VALUES(?,?,?,?)", [
                ("weather", rain, R1, 20.25), ("weather", LANDSLIDE, R1, -1),
                ("weather", TITLE, R2, "private-clock"), ("volcano", archive_jma.VOLCANO_TITLE, R2, 0),
            ])

        def run(command, *flags):
            args = ["archive_jma.py", command, str(self.path), *flags]
            with patch.object(sys, "argv", args), redirect_stdout(io.StringIO()) as out:
                self.assertEqual(main(), 0)
            return json.loads(out.getvalue())

        self.assertEqual(run("pending", "weather", rain), [{"url": R1, "lastAttemptUnix": 20.25}])
        # MAX would mask the negative attempt under the second product.
        with self.assertRaisesRegex(ValueError, "Invalid retry timestamp"):
            run("pending", "weather", rain, LANDSLIDE)
        with self.assertRaisesRegex(ValueError, "Invalid retry timestamp"):
            run("pending-hazards")
        with self.db:
            self.db.execute("INSERT INTO reports VALUES(?,?)", (R1, REPORT))
        self.assertEqual(run("pending-hazards")[1]["batch"], [{"url": R2, "lastAttemptUnix": None}])

    def test_pending_hazards_predicts_both_batches_and_refills_shared_slots(self):
        rain, soil, wind = archive_jma.HAZARD_TITLES["weather"]
        volcano, = archive_jma.HAZARD_TITLES["volcano"]
        shared, later, replacement, saved = [f"{BASE}/data/{n}.xml" for n in range(4)]
        with self.db:
            self.db.execute("INSERT INTO reports VALUES (?,?)", (saved, REPORT))
            self.db.executemany("INSERT INTO entries VALUES(?,?,?,?)", [
                ("weather", rain, saved, 0), ("weather", TITLE, replacement, 0),
                ("weather", rain, shared, 0), ("weather", soil, shared, 0),
                ("weather", wind, R1, 123), ("weather", wind, later, 0),
                ("volcano", volcano, shared, 0), ("volcano", volcano, replacement, 0),
                ("volcano", volcano, R1, 1), ("volcano", volcano, R2, 456),
            ])
        before = self.path.read_bytes()
        plain = ["archive_jma.py", "pending-hazards", str(self.path)]
        out = io.StringIO()
        with patch.object(sys, "argv", plain), redirect_stdout(out):
            self.assertEqual(main(), 0)
        self.assertEqual(json.loads(out.getvalue()), [
            {"feed": "weather", "batch": [{"url": shared, "lastAttemptUnix": None}]},
            {"feed": "volcano", "batch": [{"url": replacement, "lastAttemptUnix": None}]},
        ])
        args = ["archive_jma.py", "pending-hazards", str(self.path), "--limit", "2",
                "--reserve-retry", "--show-products", "--retry-times", "--show-backlog"]
        out = io.StringIO()
        with patch.object(sys, "argv", args), redirect_stdout(out), patch("archive_jma.fetch", side_effect=self.fail):
            self.assertEqual(main(), 0)
        self.assertEqual(self.path.read_bytes(), before)
        plans = json.loads(out.getvalue())
        self.assertEqual([p["feed"] for p in plans], ["weather", "volcano"])
        self.assertEqual([p["title"] for p in plans[0]["batch"][0]["products"]], [rain, soil])
        self.assertEqual(plans[1]["batch"][1]["lastAttemptJst"], "1970-01-01T09:07:36.000+09:00")
        self.assertEqual([[r["url"] for r in plan["batch"]] for plan in plans],
                         [[shared, R1], [replacement, R2]])
        self.assertEqual([(p["backlog"]["pending"], p["backlog"]["remainingIfSaved"]) for p in plans],
                         [(3, 1), (4, 0)])
        # Compare with the actual successful download path, using only fixture bytes.
        for plan in plans:
            feed = plan["feed"]
            result = download_pending(self.db, feed, archive_jma.HAZARD_TITLES[feed], 2,
                                      self.request, reserve_retry=True)
            self.assertEqual(result["saved"], [r["url"] for r in plan["batch"]])

    def test_hazard_backlog_accounts_for_both_batches_and_deduplicates_urls(self):
        rain, soil, wind = archive_jma.HAZARD_TITLES["weather"]
        volcano = archive_jma.VOLCANO_TITLE
        saved, waiting, unrelated = [f"{BASE}/data/{s}.xml" for s in ("saved", "waiting", "other")]
        with self.db:
            self.db.execute("INSERT INTO reports VALUES (?,?)", (saved, REPORT))
            self.db.executemany("INSERT INTO entries VALUES(?,?,?,?)", [
                ("weather", rain, saved, 0), ("weather", TITLE, unrelated, 0),
                ("weather", rain, R1, 0), ("weather", soil, R1, 0),
                ("weather", soil, R2, 0), ("weather", wind, waiting, 32),
                ("volcano", volcano, R1, 0), ("volcano", volcano, R2, 0),
            ])
        before = self.path.read_bytes()
        args = ["archive_jma.py", "pending-hazards", str(self.path), "--show-backlog"]
        out = io.StringIO()
        with patch.object(sys, "argv", args), redirect_stdout(out), patch("archive_jma.fetch", side_effect=self.fail):
            self.assertEqual(main(), 0)
        self.assertEqual(self.path.read_bytes(), before)
        weather, volcanic = json.loads(out.getvalue())
        self.assertEqual([item["batch"][0]["url"] for item in (weather, volcanic)], [R1, R2])
        self.assertEqual(weather["backlog"], {
            "pending": 3, "remainingIfSaved": 1, "products": [
                {"title": rain, "pending": 1, "remainingIfSaved": 0},
                {"title": soil, "pending": 2, "remainingIfSaved": 0},
                {"title": wind, "pending": 1, "remainingIfSaved": 1},
            ],
        })
        self.assertEqual(volcanic["backlog"], {
            "pending": 2, "remainingIfSaved": 0,
            "products": [{"title": volcano, "pending": 2, "remainingIfSaved": 0}],
        })
        # Saving the later feed can also shrink the earlier feed's backlog.
        for feed, titles in archive_jma.HAZARD_TITLES.items():
            download_pending(self.db, feed, titles, 1, self.request)
        for plan in (weather, volcanic):
            feed = plan["feed"]
            remaining = next_downloads(self.db, feed, archive_jma.HAZARD_TITLES[feed], 20)
            self.assertEqual(len(remaining), plan["backlog"]["remainingIfSaved"])

    def test_hazard_backlog_includes_all_products_when_no_work_is_queued(self):
        args = ["archive_jma.py", "pending-hazards", str(self.path), "--show-backlog"]
        out = io.StringIO()
        with patch.object(sys, "argv", args), redirect_stdout(out):
            self.assertEqual(main(), 0)
        plans = json.loads(out.getvalue())
        self.assertEqual(len(plans), len(archive_jma.HAZARD_TITLES))
        for plan, (feed, titles) in zip(plans, archive_jma.HAZARD_TITLES.items()):
            empty = {"pending": 0, "remainingIfSaved": 0}
            self.assertEqual(plan, {"feed": feed, "batch": [], "backlog": {
                **empty, "products": [{"title": title, **empty} for title in titles],
            }})

    def test_multiple_rounds_match_successful_downloads_with_fresh_retry_slots(self):
        rain, soil, wind = archive_jma.HAZARD_TITLES["weather"]
        volcano = archive_jma.VOLCANO_TITLE
        urls = [f"{BASE}/data/20260101_{i}.xml" for i in range(12)]
        with self.db:
            self.db.executemany("INSERT INTO entries VALUES(?,?,?,?)", [
                ("weather", rain, urls[0], 0), ("weather", soil, urls[0], 0),
                ("weather", soil, urls[1], 0), ("weather", wind, urls[2], 0),
                ("weather", rain, urls[3], 23), ("weather", rain, urls[4], 12),
                ("weather", wind, urls[5], 45), ("volcano", volcano, urls[0], 0),
                ("volcano", volcano, urls[5], 0), ("volcano", volcano, urls[6], 0),
                ("volcano", volcano, urls[7], 34), ("volcano", volcano, urls[8], 8),
                ("volcano", volcano, urls[9], 0), ("volcano", volcano, urls[10], 0),
                ("volcano", volcano, urls[11], 0),
            ])

        def preview(*flags):
            args = ["archive_jma.py", "pending-hazards", str(self.path), "--limit", "2",
                    "--reserve-retry", "--show-backlog", "--show-total", "--retry-times",
                    "--show-products", *flags]
            out = io.StringIO()
            with patch.object(sys, "argv", args), redirect_stdout(out), patch("archive_jma.fetch", side_effect=self.fail):
                self.assertEqual(main(), 0)
            return json.loads(out.getvalue())

        before = self.path.read_bytes()
        rounds = preview("--rounds", "10")["rounds"]
        self.assertEqual(preview("--rounds", "2")["rounds"], rounds[:2])
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual([r["total"]["pending"] for r in rounds], [12, 8, 4, 1])
        self.assertEqual([r["total"]["sharedAcrossFeeds"] for r in rounds], [2, 0, 0, 0])
        self.assertEqual([r["total"]["remainingIfSaved"] for r in rounds], [8, 4, 1, 0])
        for plan in rounds:
            self.assertEqual(plan, preview())
            for feed in plan["feeds"]:
                name = feed["feed"]
                saved = download_pending(self.db, name, archive_jma.HAZARD_TITLES[name], 2,
                                         self.request, reserve_retry=True)
                self.assertEqual(saved["saved"], [item["url"] for item in feed["batch"]])
        self.assertEqual(sorted(self.downloads), sorted(urls))
        self.assertEqual(preview("--rounds", "3"), {"rounds": [preview()]})

    def test_multiround_preview_keeps_its_snapshot_and_default_feed_shape(self):
        with self.db:
            self.db.executemany("INSERT INTO entries VALUES(?,?,?,0)", [
                ("weather", LANDSLIDE, R1), ("weather", LANDSLIDE, R2)])
        def concurrent_save(*args, **kwargs):
            batch = next_downloads(*args, **kwargs)
            if batch == [(R1, None)]:
                with self.db:
                    self.db.execute("INSERT INTO reports VALUES (?,?)", (R2, REPORT))
            return batch

        self.db.execute("PRAGMA journal_mode=WAL")
        args = ["archive_jma.py", "pending-hazards", str(self.path), "--rounds", "3"]
        out = io.StringIO()
        with patch.object(sys, "argv", args), redirect_stdout(out), \
                patch("archive_jma.next_downloads", side_effect=concurrent_save):
            self.assertEqual(main(), 0)
        rounds = json.loads(out.getvalue())["rounds"]
        self.assertEqual(rounds, [[{"feed": "weather", "batch": [{"url": url, "lastAttemptUnix": None}]},
                                   {"feed": "volcano", "batch": []}] for url in (R1, R2)])

    def test_distinct_hazard_total_includes_shared_urls_beyond_both_batches(self):
        rain, soil, wind = archive_jma.HAZARD_TITLES["weather"]
        volcano = archive_jma.VOLCANO_TITLE
        shared, saved, ignored = [f"{BASE}/data/{s}.xml" for s in ("later", "saved", "other")]
        with self.db:
            self.db.execute("INSERT INTO reports VALUES (?,?)", (saved, REPORT))
            self.db.executemany("INSERT INTO entries VALUES(?,?,?,?)", [
                ("weather", rain, R1, 0), ("weather", soil, R1, 0),
                ("volcano", volcano, R1, 0), ("volcano", volcano, R2, 0),
                ("weather", wind, shared, 32), ("volcano", volcano, shared, 42),
                ("weather", rain, saved, 0), ("volcano", volcano, saved, 0),
                ("weather", volcano, ignored, 0), ("volcano", rain, ignored, 0),
            ])
        before = self.path.read_bytes()
        args = ["archive_jma.py", "pending-hazards", str(self.path), "--show-backlog", "--show-products"]

        def preview(flags):
            out = io.StringIO()
            with patch.object(sys, "argv", args + flags), redirect_stdout(out):
                self.assertEqual(main(), 0)
            return json.loads(out.getvalue())

        with patch("archive_jma.fetch", side_effect=self.fail):
            full = preview(["--show-total"])
            self.assertEqual(full["feeds"], preview([]))
            self.assertEqual(full["total"], {"pending": 3, "selected": 2,
                                             "sharedAcrossFeeds": 2, "remainingIfSaved": 1})
            self.assertEqual(preview(["--limit", "2", "--reserve-retry", "--show-total"])["total"],
                             {"pending": 3, "selected": 3, "sharedAcrossFeeds": 2, "remainingIfSaved": 0})
        self.assertEqual(self.path.read_bytes(), before)
        for feed, titles in archive_jma.HAZARD_TITLES.items():
            download_pending(self.db, feed, titles, 1, self.request)
        self.assertEqual(self.downloads, [R1, R2])
        self.assertEqual(preview(["--show-total"])["total"],
                         {"pending": 1, "selected": 1, "sharedAcrossFeeds": 1, "remainingIfSaved": 0})

    def test_distinct_hazard_total_works_alone_with_an_empty_archive(self):
        args = ["archive_jma.py", "pending-hazards", str(self.path), "--show-total"]
        out = io.StringIO()
        with patch.object(sys, "argv", args), redirect_stdout(out):
            self.assertEqual(main(), 0)
        self.assertEqual(json.loads(out.getvalue()), {
            "total": {"pending": 0, "sharedAcrossFeeds": 0, "selected": 0, "remainingIfSaved": 0},
            "feeds": [{"feed": "weather", "batch": []}, {"feed": "volcano", "batch": []}],
        })

    def test_pending_hazards_shares_one_snapshot_across_feeds(self):
        self.db.execute("PRAGMA journal_mode=WAL")
        with self.db:
            self.db.execute("INSERT INTO entries VALUES (?,?,?,0)", ("volcano", archive_jma.VOLCANO_TITLE, R2))

        def concurrent_save(*args, **kwargs):
            batch = next_downloads(*args, **kwargs)
            if args[1] == "weather":
                with self.db:
                    self.db.execute("INSERT INTO reports VALUES (?,?)", (R2, REPORT))
            return batch

        args = ["archive_jma.py", "pending-hazards", str(self.path), "--show-backlog", "--show-total"]
        out = io.StringIO()
        with patch.object(sys, "argv", args), redirect_stdout(out), \
                patch("archive_jma.next_downloads", side_effect=concurrent_save):
            self.assertEqual(main(), 0)
        plan = json.loads(out.getvalue())
        self.assertEqual(plan["total"], {"pending": 1, "sharedAcrossFeeds": 0,
                                         "selected": 1, "remainingIfSaved": 0})
        weather, volcanic = plan["feeds"]
        self.assertEqual(weather["batch"], [])
        self.assertEqual(volcanic["batch"], [{"url": R2, "lastAttemptUnix": None}])
        self.assertEqual(volcanic["backlog"]["pending"], 1)
        self.assertEqual(volcanic["backlog"]["remainingIfSaved"], 0)
        self.assertEqual(volcanic["backlog"]["products"][0]["pending"], 1)
        self.assertEqual(next_downloads(self.db, "volcano", [archive_jma.VOLCANO_TITLE], 1), [])

    def test_combined_rejects_a_reserved_retry_with_only_one_slot(self):
        path = self.path.with_name("unused.db")
        with (
            patch("sys.argv", ["archive_jma.py", "capture-hazards", str(path), "--reserve-retry"]),
            patch("sys.stderr", new_callable=io.StringIO) as error,
            self.assertRaises(SystemExit) as raised,
        ):
            main()
        self.assertEqual(raised.exception.code, 2)
        self.assertIn("--reserve-retry requires --limit", error.getvalue())
        self.assertFalse(path.exists())

    def test_inventory_counts_unique_urls_and_keeps_empty_product_selections(self):
        script = Path(__file__).with_name("archive_jma.py")

        def inventory():
            return json.loads(subprocess.check_output([sys.executable, script, "inventory", self.path]))

        empty = {"saved": 0, "pending": 0, "retryPending": 0}
        self.assertEqual(inventory(), {"products": [], "totals": empty})
        with self.db:
            self.db.executemany("INSERT INTO feeds VALUES (?, ?, NULL)", [
                ("weather", TITLE), (LONG_FEEDS["weather"], TITLE), (LONG_FEEDS["volcano"], "火山"),
            ])
            self.db.executemany("INSERT INTO entries VALUES (?, ?, ?, ?)", [
                ("weather", TITLE, R1, 10), ("weather", TITLE, R2, 0),
                ("weather", TITLE, BASE + "/data/20260103_C.xml", 0),
                ("weather", "雨", R1, 0), ("weather", "雨", R2, 20),
            ])
            self.db.execute("INSERT INTO reports VALUES (?, ?)", (R1, REPORT))
        original = self.path.read_bytes()
        self.assertEqual(inventory(), {
            "products": [
                {"feed": "volcano", "title": "火山", **empty},
                {"feed": "weather", "title": TITLE, "saved": 1, "pending": 2, "retryPending": 0},
                {"feed": "weather", "title": "雨", "saved": 1, "pending": 1, "retryPending": 1},
            ],
            "totals": {"saved": 1, "pending": 2, "retryPending": 1},
        })
        self.assertEqual(self.path.read_bytes(), original)
        with self.db:
            self.db.execute("INSERT INTO reports VALUES (?, ?)", (R2, REPORT))
            self.assertEqual(inventory()["totals"], {"saved": 1, "pending": 2, "retryPending": 1})
        self.assertEqual(inventory()["totals"], {"saved": 2, "pending": 1, "retryPending": 0})

        missing = self.path.with_name("missing #1?.sqlite")
        result = subprocess.run([sys.executable, script, "inventory", missing], capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(missing.exists())

    def test_retry_times_are_local_read_only_and_use_the_latest_attempt_of_each_unsaved_url(self):
        command = [sys.executable, archive_jma.__file__, "inventory", self.path, "--retry-times"]
        def read():
            return json.loads(subprocess.check_output(command + ["--feed-versions"]))
        def times(row):
            return row["oldestRetryAttemptJst"], row["latestRetryAttemptJst"]

        self.assertEqual(times(read()["totals"]), (None, None))
        before_midnight = 1795791599.125
        midnight = 1795791600
        later = 1795792080
        with self.db:
            self.db.execute("INSERT INTO feeds VALUES ('weather', ?, 'seen')", (TITLE,))
            self.db.executemany("INSERT INTO entries VALUES (?, ?, ?, ?)", [
                ("weather", TITLE, R1, before_midnight),
                ("weather", LANDSLIDE, R1, later),
                ("weather", TITLE, R2, midnight),
                ("weather", TITLE, BASE + "/data/fresh.xml", 0),
                ("volcano", TITLE, BASE + "/data/saved.xml", 1),
            ])
            self.db.execute("INSERT INTO reports VALUES (?, ?)", (BASE + "/data/saved.xml", REPORT))
        original = self.path.read_bytes()
        data = read()
        by_product = {(row["feed"], row["title"]): row for row in data["products"]}
        self.assertEqual(by_product["weather", TITLE]["feedLastModified"], {"current": "seen"})
        self.assertEqual(times(by_product["volcano", TITLE]), (None, None))
        first = "2026-11-27T23:59:59.125+09:00"
        second = "2026-11-28T00:00:00.000+09:00"
        last = "2026-11-28T00:08:00.000+09:00"
        self.assertEqual(times(by_product["weather", TITLE]), (first, second))
        self.assertEqual(times(by_product["weather", LANDSLIDE]), (last, last))
        self.assertEqual(times(data["totals"]), (second, last))
        self.assertEqual(data["totals"]["retryPending"], 2)
        self.assertEqual(self.path.read_bytes(), original)
        self.assertEqual(next_downloads(self.db, "weather", [TITLE, LANDSLIDE], 5, retries_only=True),
                         [(R2, midnight), (R1, later)])
        with self.db:
            self.db.execute("INSERT INTO reports VALUES (?, ?)", (R2, REPORT))
            self.assertEqual(times(read()["totals"]), (second, last))
        self.assertEqual(times(read()["totals"]), (last, last))
        with self.db:
            self.db.execute("INSERT INTO reports VALUES (?, ?)", (R1, REPORT))
        self.assertEqual(times(read()["totals"]), (None, None))
        self.assertEqual(read()["totals"]["pending"], 1)

    def test_inventory_rejects_invalid_attempts_even_when_another_product_has_retried(self):
        with self.db:
            self.db.execute("INSERT INTO entries VALUES(?,?,?,?)", ("weather", TITLE, R1, 70.5))
        for invalid in (-1, float("inf"), "private-clock", b"private-clock"):
            with self.db:
                self.db.execute("INSERT OR REPLACE INTO entries VALUES(?,?,?,?)",
                                ("weather", LANDSLIDE, R1, invalid))
            before = self.path.read_bytes()
            for flags in ([], ["--feed-versions"], ["--retry-times"], ["--retry-times", "--feed-versions"]):
                command = ["archive_jma.py", "inventory", str(self.path), *flags]
                with self.subTest(invalid=invalid, flags=flags), patch.object(sys, "argv", command), \
                        redirect_stdout(io.StringIO()) as output:
                    with self.assertRaisesRegex(ValueError, "^Invalid retry timestamp in the local archive$"):
                        main()
                    self.assertEqual(output.getvalue(), "")
            self.assertEqual(self.path.read_bytes(), before)

    def test_inventory_skips_saved_attempts_and_observed_titles_without_entries(self):
        with self.db:
            self.db.execute("INSERT INTO feeds VALUES(?,?,?)", ("weather", LANDSLIDE, None))
            self.db.execute("INSERT INTO entries VALUES(?,?,?,?)", ("weather", TITLE, R1, -1))
            self.db.execute("INSERT INTO reports VALUES(?,?)", (R1, REPORT))
            self.db.execute("INSERT INTO entries VALUES(?,?,?,?)", ("weather", TITLE, R2, 0))
        before = self.path.read_bytes()
        result = archive_jma.archive_inventory(self.db, feed_versions=True, retry_times=True)
        self.assertEqual(len(result["products"]), 2)
        self.assertEqual(result["totals"], {"saved": 1, "pending": 1, "retryPending": 0,
                                            "oldestRetryAttemptJst": None, "latestRetryAttemptJst": None})
        self.assertEqual(self.path.read_bytes(), before)

    def test_unrepresentable_retry_times_fail_only_the_optional_report(self):
        with self.db:
            self.db.execute("INSERT INTO entries VALUES (?, ?, ?, ?)", ("weather", TITLE, R1, 1e100))
        self.assertEqual(archive_jma.archive_inventory(self.db)["totals"]["retryPending"], 1)
        with self.assertRaisesRegex(ValueError, "Invalid retry timestamp"):
            archive_jma.archive_inventory(self.db, retry_times=True)

    def test_inventory_reports_versions_only_for_observed_feed_and_title_pairs(self):
        early = "Mon, 01 Jun 2026 08:00:00 GMT"
        later = "Mon, 01 Jun 2026 09:00:00 GMT"
        with self.db:
            self.db.executemany("INSERT INTO feeds VALUES (?, ?, ?)", [
                ("weather", TITLE, later), (LONG_FEEDS["weather"], TITLE, early),
                ("weather", LANDSLIDE, None), (LONG_FEEDS["volcano"], TITLE, later),
            ])
            self.db.execute("INSERT INTO entries VALUES (?, ?, ?, ?)", ("weather", "旧資料", R1, 0))
        command = [sys.executable, archive_jma.__file__, "inventory", self.path, "--feed-versions"]
        def versions():
            result = json.loads(subprocess.check_output(command))
            return {(p["feed"], p["title"]): p["feedLastModified"] for p in result["products"]}
        expected = {
            ("weather", TITLE): {"current": later, "backfill": early},
            ("weather", LANDSLIDE): {"current": None},
            ("weather", "旧資料"): {},
            ("volcano", TITLE): {"backfill": later},
        }
        self.assertEqual(versions(), expected)
        with self.db:
            self.db.execute("UPDATE feeds SET modified=? WHERE feed=? AND title=?", (later, LONG_FEEDS["weather"], TITLE))
            self.assertEqual(versions(), expected)
        self.assertEqual(versions()[("weather", TITLE)], {"current": later, "backfill": later})

    def test_backup_includes_committed_wal_and_excludes_uncommitted_capture(self):
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA wal_autocheckpoint=0")
        with self.db:
            self.db.execute("INSERT INTO feeds VALUES (?, ?, ?)", ("weather", TITLE, "saved-validator"))
            self.db.execute("INSERT INTO entries VALUES (?, ?, ?, ?)", ("weather", TITLE, R2, 12.5))
            self.db.execute("INSERT INTO reports VALUES (?, ?)", (R1, REPORT))
        self.db.execute("INSERT INTO reports VALUES (?, ?)", (R2, REPORT))
        copy = self.path.with_name("snapshot #1.sqlite")
        command = [sys.executable, archive_jma.__file__, "backup", self.path, copy]
        subprocess.run(command, check=True, capture_output=True, timeout=10)
        self.db.commit()
        with closing(sqlite3.connect(copy.as_uri() + "?mode=ro", uri=True)) as snapshot:
            self.assertEqual(snapshot.execute("SELECT * FROM reports").fetchall(), [(R1, REPORT)])
            self.assertEqual(snapshot.execute("SELECT * FROM entries").fetchall(), [("weather", TITLE, R2, 12.5)])
            self.assertEqual(snapshot.execute("SELECT * FROM feeds").fetchall(), [("weather", TITLE, "saved-validator")])
            self.assertEqual(snapshot.execute("PRAGMA journal_mode").fetchone(), ("delete",))
        before = copy.read_bytes()
        self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
        self.assertEqual(copy.read_bytes(), before)

    def test_simultaneous_backups_publish_one_snapshot_and_preserve_existing_sidecars(self):
        copy = self.path.with_name("snapshot.sqlite")
        command = [sys.executable, archive_jma.__file__, "backup", self.path, copy]
        sidecar = Path(str(copy) + "-wal")
        sidecar.write_bytes(b"existing")
        self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
        self.assertEqual(sidecar.read_bytes(), b"existing")
        self.assertFalse(copy.exists())
        sidecar.unlink()
        with ThreadPoolExecutor(max_workers=2) as pool:
            attempts = [pool.submit(subprocess.run, command, capture_output=True, timeout=10) for _ in range(2)]
            codes = [attempt.result().returncode for attempt in attempts]
        self.assertEqual(sorted(codes), [0, 1])
        with closing(sqlite3.connect(copy.as_uri() + "?mode=ro", uri=True)) as snapshot:
            self.assertEqual(snapshot.execute("PRAGMA integrity_check").fetchone(), ("ok",))
            self.assertEqual(snapshot.execute("SELECT count(*) FROM reports").fetchone(), (0,))

    def test_verified_backup_only_publishes_valid_snapshots_and_reports_their_checksums(self):
        copy = self.path.with_name("verified.sqlite")
        command = [sys.executable, archive_jma.__file__, "backup", self.path, copy, "--verify"]
        with self.db:
            self.db.execute("INSERT INTO reports VALUES (?, ?)", (R1, REPORT))
            self.db.execute("INSERT INTO reports VALUES (?, ?)", (R2, b"incomplete report"))
        failed = subprocess.run(command, capture_output=True, text=True, timeout=10)
        self.assertEqual(failed.returncode, 1, failed.stderr)
        invalid = json.loads(failed.stdout)
        self.assertFalse(invalid["published"])
        self.assertEqual([item["url"] for item in invalid["errors"]], [R2])
        self.assertFalse(copy.exists())

        with self.db:
            self.db.execute("DELETE FROM reports WHERE url=?", (R2,))
            self.db.execute("INSERT INTO entries VALUES (?, ?, ?, ?)", ("weather", TITLE, R2, 12.5))
        # An active collector has not committed this report; only the staged snapshot is verified.
        self.db.execute("INSERT INTO reports VALUES (?, ?)", (R2, b"unfinished write"))
        passed = subprocess.run(command, check=True, capture_output=True, text=True, timeout=10)
        self.db.rollback()
        self.assertEqual(json.loads(passed.stdout), {
            "published": True, "checked": 1, "errors": [], "sha256ByUrl": {R1: hashlib.sha256(REPORT).hexdigest()}
        })
        with closing(sqlite3.connect(copy.as_uri() + "?mode=ro", uri=True)) as db:
            self.assertEqual(db.execute("SELECT body FROM reports WHERE url=?", (R1,)).fetchone(), (REPORT,))
            self.assertEqual(db.execute("SELECT attempted FROM entries WHERE url=?", (R2,)).fetchone(), (12.5,))
        before = copy.read_bytes()
        self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
        self.assertEqual(copy.read_bytes(), before)

    def test_verify_rejects_a_reports_table_without_the_collector_tables(self):
        partial = self.path.with_name("partial.sqlite")
        manifest = self.path.with_name("partial.json")
        with closing(sqlite3.connect(partial)) as db:
            db.execute("CREATE TABLE reports (url TEXT PRIMARY KEY, body BLOB NOT NULL)")
        run = subprocess.run([sys.executable, archive_jma.__file__, "verify", partial,
                              "--write-manifest", manifest], capture_output=True, text=True)
        self.assertNotEqual(run.returncode, 0)
        self.assertIn("not a JMA collector archive", run.stderr)
        self.assertEqual(run.stdout, "")
        self.assertFalse(manifest.exists())

    def test_repeated_report_url_blocks_manifest_and_verified_backup(self):
        manifest = self.path.with_suffix(".json")
        backup = self.path.with_suffix(".backup")
        trusted = self.path.with_name("trusted.json")
        with self.db:
            self.db.executemany("INSERT INTO reports VALUES (?, ?)", [(R1, REPORT), (R2, REPORT)])
        subprocess.run([sys.executable, archive_jma.__file__, "verify", self.path, "--write-manifest", trusted],
                       capture_output=True, check=True)
        with self.db:
            self.db.execute("DROP TABLE reports")
            self.db.execute("CREATE TABLE reports (url TEXT, body BLOB)")
            self.db.executemany("INSERT INTO reports VALUES (?, ?)", [
                (R1, REPORT), (R1, REPORT.replace(b"Fixture", b"Changed")), (R2, REPORT),
            ])

        for command, destination in ((["verify", self.path, "--write-manifest", manifest], manifest),
                                     (["backup", self.path, backup, "--against", trusted], backup)):
            with self.subTest(command=command[0]):
                run = subprocess.run([sys.executable, archive_jma.__file__, *command],
                                     capture_output=True, text=True, timeout=10)
                self.assertEqual(run.returncode, 1, run.stderr)
                result = json.loads(run.stdout)
                self.assertEqual(result["checked"], 3)
                self.assertEqual(result["errors"], [{"url": R1, "message": "Multiple saved reports share this URL"}])
                self.assertEqual(result["sha256ByUrl"], {R2: hashlib.sha256(REPORT).hexdigest()})
                self.assertFalse(destination.exists())
                if command[0] == "backup":
                    self.assertFalse(result["published"])
                    self.assertEqual(result["comparison"], {"added": [], "changed": [], "missing": []})

    def test_verify_and_verified_backup_reject_incomplete_collector_columns(self):
        for table, column in (("feeds", "modified"), ("entries", "attempted"), ("reports", "body")):
            with self.subTest(table=table):
                archive = self.path.with_name(f"{table}-partial.sqlite")
                manifest = archive.with_suffix(".json")
                backup = archive.with_suffix(".backup")
                with closing(open_archive(archive)) as db:
                    db.execute(f"ALTER TABLE {table} RENAME COLUMN {column} TO old_field")
                original = archive.read_bytes()
                for args in (["verify", archive, "--write-manifest", manifest],
                             ["backup", archive, backup, "--verify"]):
                    result = subprocess.run([sys.executable, archive_jma.__file__, *args],
                                            capture_output=True, text=True)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(table, result.stderr)
                    self.assertIn(column, result.stderr)
                    self.assertEqual(result.stdout, "")
                self.assertFalse(manifest.exists())
                self.assertFalse(backup.exists())
                self.assertEqual(archive.read_bytes(), original)
                subprocess.run([sys.executable, archive_jma.__file__, "backup", archive, backup],
                               check=True, capture_output=True)
                self.assertTrue(backup.exists())

    def test_write_manifest_publishes_once_and_compares_with_a_backup(self):
        manifest = self.path.with_suffix(".json")
        copy = self.path.with_name("verified.sqlite")
        cli = [sys.executable, archive_jma.__file__]
        verify = cli + ["verify", self.path, "--write-manifest", manifest]
        with self.db:
            self.db.execute("INSERT INTO reports VALUES (?, ?)", (R1, REPORT))
        with ThreadPoolExecutor(max_workers=2) as pool:
            writers = [pool.submit(subprocess.run, verify, capture_output=True, timeout=10) for _ in range(2)]
            results = [writer.result() for writer in writers]
        self.assertEqual(sorted(r.returncode for r in results), [0, 1])
        original = manifest.read_bytes()
        self.assertEqual(original, next(r.stdout for r in results if r.returncode == 0))
        self.assertEqual(json.loads(original)["sha256ByUrl"], {R1: hashlib.sha256(REPORT).hexdigest()})
        subprocess.run(cli + ["backup", self.path, copy, "--against", manifest], check=True, capture_output=True)
        with self.db:
            self.db.execute("UPDATE reports SET body=? WHERE url=?", (REPORT + b"\n", R1))
        other = self.path.with_name("different.json")
        changed = subprocess.run(cli + ["verify", self.path, "--against", manifest, "--write-manifest", other], capture_output=True)
        self.assertEqual(changed.returncode, 1)
        self.assertEqual(json.loads(changed.stdout)["comparison"]["changed"], [R1])
        self.assertFalse(other.exists())
        self.assertNotEqual(subprocess.run(verify, capture_output=True).returncode, 0)
        self.assertEqual(manifest.read_bytes(), original)
        sidecar = Path(str(self.path) + "-journal")
        self.assertNotEqual(subprocess.run(cli + ["verify", self.path, "--write-manifest", sidecar], capture_output=True).returncode, 0)
        self.assertFalse(sidecar.exists())
        with self.db:
            self.db.execute("UPDATE reports SET body=? WHERE url=?", (b"invalid", R1))
        damaged = subprocess.run(cli + ["verify", self.path, "--write-manifest", other], capture_output=True)
        self.assertEqual(damaged.returncode, 1)
        self.assertEqual(json.loads(damaged.stdout)["errors"][0]["url"], R1)
        self.assertFalse(other.exists())

    def test_backup_requires_an_exact_match_when_given_a_trusted_manifest(self):
        copy = self.path.with_name("restored.sqlite")
        manifest = self.path.with_suffix(".json")
        command = [sys.executable, archive_jma.__file__]
        with self.db:
            self.db.execute("INSERT INTO reports VALUES (?, ?)", (R1, REPORT))
        manifest.write_bytes(subprocess.check_output(command + ["verify", self.path, "--sha256"]))
        backup = command + ["backup", self.path, copy, "--against", manifest]
        with self.db:
            self.db.execute("UPDATE reports SET body=?", (REPORT + b"\n",))
        failed = subprocess.run(backup, capture_output=True, text=True, timeout=10)
        self.assertEqual(failed.returncode, 1, failed.stderr)
        result = json.loads(failed.stdout)
        self.assertFalse(result["published"])
        self.assertEqual(result["comparison"], {"added": [], "missing": [], "changed": [R1]})
        self.assertFalse(copy.exists())
        with self.db:
            self.db.execute("UPDATE reports SET body=?", (REPORT,))
        result = json.loads(subprocess.check_output(backup, timeout=10))
        self.assertTrue(result["published"])
        self.assertEqual(result["comparison"], {"added": [], "missing": [], "changed": []})
        self.assertEqual(result["sha256ByUrl"], json.loads(manifest.read_bytes())["sha256ByUrl"])
        subprocess.run(command + ["verify", copy, "--against", manifest], check=True, capture_output=True)

    def test_backup_treats_an_empty_trusted_manifest_as_an_exact_baseline(self):
        manifest = self.path.with_suffix(".json")
        copy = self.path.with_name("empty-baseline.sqlite")
        cli = [sys.executable, archive_jma.__file__]
        manifest.write_bytes(subprocess.check_output(cli + ["verify", self.path, "--sha256"]))
        backup = cli + ["backup", self.path, copy, "--against", manifest]
        with self.db:
            self.db.execute("INSERT INTO reports VALUES (?, ?)", (R1, REPORT))
        added = subprocess.run(backup, capture_output=True, text=True, timeout=10)
        self.assertEqual(added.returncode, 1, added.stderr)
        self.assertEqual(json.loads(added.stdout)["comparison"]["added"], [R1])
        self.assertFalse(copy.exists())
        with self.db:
            self.db.execute("DELETE FROM reports WHERE url=?", (R1,))
        result = json.loads(subprocess.check_output(backup, timeout=10))
        self.assertTrue(result["published"])
        self.assertEqual(result["checked"], 0)
        self.assertEqual(result["sha256ByUrl"], {})

    def test_backup_fails_without_publishing_when_source_is_missing_or_unrelated(self):
        copy = self.path.with_name("snapshot.sqlite")
        source = self.path.with_name("wrong.sqlite")
        command = [sys.executable, archive_jma.__file__, "backup", source, copy]
        self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
        self.assertFalse(source.exists())
        with closing(sqlite3.connect(source)) as db:
            db.execute("CREATE TABLE unrelated (id TEXT)")
        self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
        self.assertFalse(copy.exists())

    def test_verify_reads_saved_reports_once_and_lists_all_invalid_rows_without_writes(self):
        script = Path(__file__).with_name("archive_jma.py")
        command = [sys.executable, script, "verify", self.path]
        def verify():
            run = subprocess.run(command, capture_output=True, text=True)
            return run.returncode, json.loads(run.stdout)

        self.assertEqual(verify(), (0, {"checked": 0, "errors": []}))
        bad_rows = [
            (R2, b"<broken"), (BASE + "/data/feed.xml", atom([])),
            (BASE + "/data/encoding.xml", b'<?xml version="1.0" encoding="unknown-charset"?><r/>'),
            (BASE + "/data/text.xml", REPORT.decode()),
            (BASE + "/data/large.xml", b" " * (archive_jma.MAX_BYTES + 1)),
            ("local-fixture", REPORT),
        ]
        with self.db:
            self.db.executemany("INSERT INTO entries(feed,title,url) VALUES ('weather',?,?)", [
                (TITLE, R1), (LANDSLIDE, R1), (TITLE, BASE + "/data/pending.xml"),
            ])
            self.db.executemany("INSERT INTO reports VALUES (?,?)", [(R1, REPORT), *bad_rows])
        before = self.path.read_bytes()
        status, result = verify()
        self.assertEqual(status, 1)
        self.assertEqual(result["checked"], 1 + len(bad_rows))
        self.assertEqual([e["url"] for e in result["errors"]], sorted(url for url, _ in bad_rows))
        self.assertTrue(all(err["message"] for err in result["errors"]))
        self.assertEqual(self.path.read_bytes(), before)
        missing = self.path.with_name("missing.db")
        self.assertNotEqual(subprocess.run([*command[:-1], missing], capture_output=True).returncode, 0)
        self.assertFalse(missing.exists())

    def test_verify_sha256_compares_valid_report_bytes_by_url(self):
        script = Path(__file__).with_name("archive_jma.py")
        command = [sys.executable, script, "verify", self.path, "--sha256"]
        def run(status=0):
            result = subprocess.run(command, capture_output=True, text=True)
            self.assertEqual(result.returncode, status, result.stderr)
            return json.loads(result.stdout)

        self.assertEqual(run()["sha256ByUrl"], {})
        lf = REPORT.replace(b"\r\n", b"\n")
        with self.db:
            self.db.executemany("INSERT INTO reports VALUES (?,?)", [(R2, lf), (R1, REPORT)])
        original = run()
        hashes = original["sha256ByUrl"]
        self.assertEqual(list(hashes), [R1, R2])
        self.assertEqual(hashes, {R1: hashlib.sha256(REPORT).hexdigest(), R2: hashlib.sha256(lf).hexdigest()})
        self.assertNotEqual(hashes[R1], hashes[R2])
        with self.db:
            self.db.execute("UPDATE reports SET body=? WHERE url=?", (lf, R1))
        self.assertNotEqual(run(), original)
        with self.db:
            self.db.execute("UPDATE reports SET body=? WHERE url=?", (b"<broken", R2))
        damaged = run(1)
        self.assertEqual(damaged["sha256ByUrl"], {R1: hashes[R2]})
        self.assertEqual([error["url"] for error in damaged["errors"]], [R2])

    def test_verify_compares_a_restored_archive_with_a_saved_manifest(self):
        command = [sys.executable, archive_jma.__file__, "verify", self.path]
        manifest = self.path.with_suffix(".json")
        third = BASE + "/data/third.xml"
        with self.db:
            self.db.executemany("INSERT INTO reports VALUES (?, ?)", [(R1, REPORT), (R2, REPORT)])
        manifest.write_bytes(subprocess.check_output(command + ["--sha256"]))
        source = manifest.read_bytes()
        def compare(status):
            run = subprocess.run(command + ["--against", manifest], capture_output=True, text=True)
            self.assertEqual(run.returncode, status, run.stderr)
            return json.loads(run.stdout)

        self.assertEqual(compare(0)["comparison"], {"added": [], "missing": [], "changed": []})
        with self.db:
            self.db.execute("UPDATE reports SET body=? WHERE url=?", (REPORT + b"\n", R1))
            self.db.execute("DELETE FROM reports WHERE url=?", (R2,))
            self.db.execute("INSERT INTO reports VALUES (?, ?)", (third, REPORT))
        self.assertEqual(compare(1)["comparison"], {"added": [third], "missing": [R2], "changed": [R1]})
        with self.db:
            self.db.execute("UPDATE reports SET body=? WHERE url=?", (b"broken", R1))
        invalid = compare(1)
        self.assertEqual([error["url"] for error in invalid["errors"]], [R1])
        self.assertEqual(invalid["comparison"], {"added": [third], "missing": [R2], "changed": []})
        self.assertEqual(manifest.read_bytes(), source)

    def test_verify_accepts_an_empty_verified_backup_but_rejects_incomplete_manifests(self):
        copy = self.path.with_name("snapshot.sqlite")
        manifest = self.path.with_name("manifest.json")
        manifest.write_bytes(subprocess.check_output([
            sys.executable, archive_jma.__file__, "backup", self.path, copy, "--verify",
        ]))
        command = [sys.executable, archive_jma.__file__, "verify", copy, "--against", manifest, "--sha256"]
        checked = json.loads(subprocess.check_output(command))
        self.assertEqual(checked["sha256ByUrl"], {})
        self.assertEqual(checked["comparison"], {"added": [], "missing": [], "changed": []})
        valid = json.loads(manifest.read_text())
        invalid = [
            "{}", "{", '{"checked": 0, "checked": 0, "errors": [], "sha256ByUrl": {}}',
            *(json.dumps({**valid, **changes}) for changes in [
                {"errors": [{"message": "invalid XML"}]}, {"published": False},
                {"checked": 1}, {"checked": False}, {"sha256ByUrl": None},
                {"comparison": {"missing": [R1]}},
                {"checked": 1, "sha256ByUrl": {R1: "bad"}},
                {"checked": 1, "sha256ByUrl": {"invalid": "0" * 64}},
            ]),
        ]
        for data in invalid:
            with self.subTest(data=data):
                manifest.write_text(data)
                run = subprocess.run(command, capture_output=True)
                self.assertNotEqual(run.returncode, 0)
                self.assertFalse(run.stdout)
                self.assertNotIn(b"Traceback", run.stderr)

    def test_full_manifest_detects_queue_only_changes_and_withholds_backup(self):
        capture(self.db, "weather", TITLE, request=self.request)
        cli = [sys.executable, Path(archive_jma.__file__)]
        manifest = self.path.with_name("source.json")
        snapshot = self.path.with_name("snapshot.db")
        original = json.loads(subprocess.check_output([
            *cli, "verify", self.path, "--collector-state", "--write-manifest", manifest,
        ]))
        self.assertEqual(original["checked"], 1)
        self.assertEqual(original["collectorState"]["entries"]["rows"], 2)
        self.assertEqual(original["collectorState"]["feeds"]["rows"], 1)
        self.assertNotIn(R2, manifest.read_text())
        verified = json.loads(subprocess.check_output([
            *cli, "backup", self.path, snapshot, "--against", manifest,
        ]))
        self.assertTrue(verified["published"])
        self.assertEqual(verified["comparison"]["collectorChanged"], [])
        self.assertEqual(verified["collectorState"], original["collectorState"])
        with closing(sqlite3.connect(snapshot)) as restored, restored:
            restored.execute("DELETE FROM entries WHERE url=?", (R2,))
        rejected = self.path.with_name("rejected.db")
        result = subprocess.run([
            *cli, "backup", snapshot, rejected, "--against", manifest,
        ], capture_output=True)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertFalse(rejected.exists())
        failure = json.loads(result.stdout)
        self.assertFalse(failure["published"])
        self.assertEqual(failure["comparison"], {
            "added": [], "missing": [], "changed": [], "collectorChanged": ["entries"],
        })
        output = self.path.with_name("different.json")
        compare = subprocess.run([
            *cli, "verify", snapshot, "--against", manifest, "--write-manifest", output,
        ], capture_output=True)
        self.assertEqual(compare.returncode, 1)
        self.assertFalse(output.exists())
        self.assertEqual(json.loads(compare.stdout)["comparison"], failure["comparison"])

    def test_collector_state_requires_reusable_entries_and_validators(self):
        capture(self.db, "weather", TITLE, request=self.request)
        baseline = archive_jma.verify_reports(self.db, collector_state=True)
        reports = archive_jma.verify_reports(self.db, sha256=True)
        for column, value in [
            ("entries.feed", LONG_FEEDS["weather"]), ("entries.title", " \t"),
            ("entries.title", b"title"), ("entries.url", R2 + "?not-a-report"),
            ("entries.url", b"url"), ("entries.attempted", -1), ("entries.attempted", "yesterday"),
            ("entries.attempted", 1e25), ("entries.attempted", float("inf")),
            ("feeds.feed", "unknown"), ("feeds.title", ""), ("feeds.modified", "a\nb"),
            ("feeds.modified", b"bad"), ("feeds.modified", "更新"),
        ]:
            table, field = column.split(".")
            with self.subTest(column=column, value=value):
                try:
                    where = " WHERE url=?" if table == "entries" else ""
                    self.db.execute(f"UPDATE {table} SET {field}=?" + where,
                                    (value, R2) if where else (value,))
                    with self.assertRaisesRegex(ValueError, "Invalid collector data in " + table):
                        archive_jma.verify_reports(self.db, collector_state=True)
                    with self.assertRaisesRegex(ValueError, "Invalid collector data in " + table):
                        archive_jma.verify_reports(self.db, expected=baseline)
                    self.assertEqual(archive_jma.verify_reports(self.db, sha256=True), reports)
                finally:
                    self.db.rollback()
        self.assertEqual(archive_jma.verify_reports(self.db, collector_state=True), baseline)

    def test_invalid_pending_url_cannot_become_a_trusted_baseline_or_backup(self):
        capture(self.db, "weather", TITLE, request=self.request)
        with self.db:
            self.db.execute("UPDATE entries SET url='private fixture' WHERE url=?", (R2,))
        for command in ("verify", "backup"):
            destination = self.path.with_name(command + ".out")
            args = [sys.executable, archive_jma.__file__, command, self.path, "--collector-state"]
            if command == "verify":
                args.append("--write-manifest")
            result = subprocess.run([*args, destination], capture_output=True)
            self.assertEqual(result.returncode, 1)
            self.assertFalse(destination.exists())
            self.assertFalse(result.stdout)
            self.assertEqual(result.stderr.strip(), b"Invalid collector data in entries")

    def test_collector_state_covers_retries_discovery_order_and_feed_versions(self):
        capture(self.db, "weather", TITLE, request=self.request)
        with self.db:
            self.db.execute("INSERT INTO feeds VALUES(?,?,NULL)", (LONG_FEEDS["weather"], TITLE))
        original = archive_jma.verify_reports(self.db, collector_state=True)
        updates = [
            ("UPDATE entries SET attempted=5.25 WHERE url=?", (R2,), "entries"),
            ("UPDATE entries SET title=? WHERE url=?", (LANDSLIDE, R1), "entries"),
            ("UPDATE entries SET rowid=9 WHERE url=?", (R1,), "entries"),
            ("UPDATE feeds SET modified='' WHERE modified IS NULL", (), "feeds"),
            ("DELETE FROM feeds WHERE feed='weather'", (), "feeds"),
        ]
        for query, params, group in updates:
            with self.subTest(query=query):
                self.db.execute(query, params)
                result = archive_jma.verify_reports(self.db, expected=original)
                self.assertEqual(result["comparison"]["collectorChanged"], [group])
                self.assertEqual(result["sha256ByUrl"], original["sha256ByUrl"])
                self.assertTrue(archive_jma.verification_failed(result))
                self.db.rollback()
        with self.db:
            self.db.execute("UPDATE entries SET rowid=rowid+10")
        self.assertEqual(archive_jma.verify_reports(self.db, collector_state=True), original)

    def test_full_comparison_requires_complete_collector_evidence(self):
        manifest = self.path.with_name("expected.json")
        older = archive_jma.verify_reports(self.db, sha256=True)
        with self.assertRaisesRegex(ValueError, "including collector state"):
            archive_jma.verify_reports(self.db, expected=older, collector_state=True)
        current = archive_jma.verify_reports(self.db, collector_state=True)
        group = current["collectorState"]["entries"]
        for state in [None, {}, {"entries": group}, {"entries": group, "feeds": {
                "rows": False, "sha256": group["sha256"]}},
                {"entries": group, "feeds": {"rows": 1, "sha256": "invalid"}}]:
            manifest.write_text(json.dumps({**current, "collectorState": state}))
            with self.assertRaises(ValueError):
                archive_jma.read_manifest(manifest)
        comparison = archive_jma.verify_reports(self.db, expected=current)
        manifest.write_text(json.dumps(comparison))
        self.assertEqual(archive_jma.read_manifest(manifest), comparison)
        comparison["comparison"]["collectorChanged"] = ["feeds"]
        manifest.write_text(json.dumps(comparison))
        with self.assertRaises(ValueError):
            archive_jma.read_manifest(manifest)

    def test_queue_and_reports_share_a_snapshot_without_blocking_xml_validation(self):
        self.db.execute("PRAGMA journal_mode=WAL")
        capture(self.db, "weather", TITLE, request=self.request)
        original = archive_jma.verify_reports(self.db, collector_state=True)
        checksums = archive_jma.collector_checksums

        def concurrent_append(db):
            with closing(sqlite3.connect(self.path, timeout=0)) as writer, writer:
                writer.execute("INSERT INTO reports VALUES (?,?)", (R2, REPORT))
                writer.execute("UPDATE entries SET attempted=8 WHERE url=?", (R2,))
            return checksums(db)

        with patch("archive_jma.collector_checksums", side_effect=concurrent_append):
            self.assertEqual(archive_jma.verify_reports(self.db, collector_state=True), original)
        self.assertFalse(self.db.in_transaction)
        latest = archive_jma.verify_reports(self.db, expected=original)
        self.assertEqual(latest["comparison"]["added"], [R2])
        self.assertEqual(latest["comparison"]["collectorChanged"], ["entries"])

    def test_verify_allows_capture_to_append_during_the_check(self):
        with self.db:
            self.db.execute("INSERT INTO reports VALUES (?,?)", (R1, REPORT))
        validate = archive_jma.validate_report
        def append_then_validate(body):
            with closing(sqlite3.connect(self.path, timeout=0)) as writer, writer:
                writer.execute("INSERT INTO reports VALUES (?,?)", (R2, REPORT))
            validate(body)
        with patch("archive_jma.validate_report", side_effect=append_then_validate):
            self.assertEqual(archive_jma.verify_reports(self.db), {"checked": 1, "errors": []})
        self.assertEqual(archive_jma.verify_reports(self.db), {"checked": 2, "errors": []})

    def test_pending_previews_the_collectors_next_downloads_without_writing(self):
        script = Path(__file__).with_name("archive_jma.py")
        fresh = BASE + "/data/fresh.xml"
        saved = BASE + "/data/saved.xml"
        with self.db:
            self.db.executemany("INSERT INTO entries VALUES (?, ?, ?, ?)", [
                ("weather", TITLE, R1, 12.5), ("weather", LANDSLIDE, R1, 0),
                ("weather", TITLE, R2, 3), ("weather", TITLE, fresh, 0),
                ("weather", TITLE, saved, 0), ("volcano", TITLE, BASE + "/data/other.xml", 0),
            ])
            self.db.execute("INSERT INTO reports VALUES (?, ?)", (saved, REPORT))

        command = [sys.executable, script, "pending", self.path, "weather", TITLE, LANDSLIDE]
        before = self.path.read_bytes()
        expected = [
            {"url": fresh, "lastAttemptUnix": None},
            {"url": R2, "lastAttemptUnix": 3},
            {"url": R1, "lastAttemptUnix": 12.5},
        ]
        self.assertEqual(json.loads(subprocess.check_output(command)), expected[:1])
        self.assertEqual(json.loads(subprocess.check_output(command + ["--limit", "20"])), expected)
        self.assertEqual(self.path.read_bytes(), before)
        self.feed = atom([])
        result = capture(self.db, "weather", [TITLE, LANDSLIDE], limit=3, request=self.request)
        self.assertEqual(result["saved"], [entry["url"] for entry in expected])
        self.assertEqual(json.loads(subprocess.check_output(command)), [])

    def test_selected_backlog_counts_all_pending_even_when_only_one_retry_is_eligible(self):
        with self.db:
            self.db.executemany("INSERT INTO entries VALUES (?, ?, ?, ?)", [
                ("weather", TITLE, R1, 0), ("weather", LANDSLIDE, R1, 700),
                ("weather", TITLE, R2, 0), ("weather", LANDSLIDE, BASE + "/data/20260101_C.xml", 701),
                ("weather", "other", BASE + "/data/20260101_D.xml", 0), ("volcano", TITLE, BASE + "/data/20260101_E.xml", 0),
            ])
        before = self.path.read_bytes()

        def preview(*flags):
            args = ["archive_jma.py", "pending", str(self.path), "weather",
                    LANDSLIDE, TITLE, TITLE, "absent", "--show-backlog", *flags]
            out = io.StringIO()
            with patch.object(sys, "argv", args), patch("archive_jma.time.time", return_value=1000), \
                    patch("archive_jma.fetch", side_effect=self.fail), redirect_stdout(out):
                self.assertEqual(main(), 0)
            return json.loads(out.getvalue())

        retry = preview("--retry-summary", "--retries-only", "--min-retry-age", "300",
                        "--show-products", "--retry-times")
        self.assertEqual([row["url"] for row in retry["batch"]], [R1])
        self.assertEqual([retry[k] for k in ("untried", "ready", "waiting", "nextReadyInSeconds")],
                         [1, 1, 1, 1])
        self.assertEqual(retry["backlog"], {
            "pending": 3, "remainingIfSaved": 2, "products": [
                {"title": LANDSLIDE, "pending": 2, "remainingIfSaved": 1},
                {"title": TITLE, "pending": 2, "remainingIfSaved": 1},
                {"title": "absent", "pending": 0, "remainingIfSaved": 0},
            ]})
        plan = preview("--reserve-retry", "--limit", "2")
        self.assertEqual(set(plan), {"batch", "backlog"})
        self.assertEqual([row["url"] for row in plan["batch"]], [R2, R1])
        self.assertEqual(plan["backlog"]["remainingIfSaved"], 1)
        self.assertEqual(plan["backlog"]["products"][1]["remainingIfSaved"], 0)
        empty = preview("--retries-only", "--min-retry-age", "301")
        self.assertEqual(empty["batch"], [])
        self.assertEqual(empty["backlog"]["remainingIfSaved"], 3)
        self.assertEqual(self.path.read_bytes(), before)

    def test_selected_backlog_uses_the_batch_snapshot_during_concurrent_discovery(self):
        self.db.execute("PRAGMA journal_mode=WAL")
        with self.db:
            self.db.execute("INSERT INTO entries VALUES (?,?,?,0)", ("weather", TITLE, R1))

        def discover(*args, **kwargs):
            queue = next_downloads(*args, **kwargs)
            with self.db:
                self.db.execute("INSERT INTO entries VALUES (?,?,?,0)", ("weather", TITLE, R2))
            return queue

        args = ["archive_jma.py", "pending", str(self.path), "weather", TITLE, "--show-backlog"]
        out = io.StringIO()
        with patch.object(sys, "argv", args), redirect_stdout(out), \
                patch("archive_jma.next_downloads", side_effect=discover):
            self.assertEqual(main(), 0)
        result = json.loads(out.getvalue())
        self.assertEqual(result["batch"], [{"url": R1, "lastAttemptUnix": None}])
        self.assertEqual(result["backlog"]["pending"], 1)
        self.assertEqual(result["backlog"]["remainingIfSaved"], 0)
        self.assertEqual(len(next_downloads(self.db, "weather", [TITLE], 2)), 2)

    def test_pending_products_explain_shared_retries_without_changing_the_batch(self):
        with self.db:
            self.db.executemany("INSERT INTO entries VALUES (?, ?, ?, ?)", [
                ("weather", TITLE, R1, 0), ("weather", LANDSLIDE, R1, 700.125),
                ("weather", "other", R1, 999), ("volcano", TITLE, R1, 998),
                ("weather", TITLE, R2, 0),
            ])

        def preview(*flags):
            args = ["archive_jma.py", "pending", str(self.path), "weather", LANDSLIDE, TITLE, TITLE, *flags]
            out = io.StringIO()
            with patch.object(sys, "argv", args), patch("archive_jma.time.time", return_value=1001), \
                    patch("archive_jma.fetch", side_effect=self.fail), redirect_stdout(out):
                self.assertEqual(main(), 0)
            return json.loads(out.getvalue())

        before = self.path.read_bytes()
        flags = ["--reserve-retry", "--limit", "2"]
        original = preview(*flags)
        batch = preview(*flags, "--show-products")
        self.assertEqual(batch[0].pop("products"), [{"title": TITLE, "lastAttemptUnix": None}])
        self.assertEqual(batch[1].pop("products"), [
            {"title": TITLE, "lastAttemptUnix": None}, {"title": LANDSLIDE, "lastAttemptUnix": 700.125},
        ])
        self.assertEqual(batch, original)
        retry = ["--retries-only", "--retry-summary", "--min-retry-age", "300", "--retry-times"]
        result = preview(*retry, "--show-products")
        self.assertEqual(result["batch"][0].pop("products"), [
            {"title": TITLE, "lastAttemptUnix": None, "lastAttemptJst": None},
            {"title": LANDSLIDE, "lastAttemptUnix": 700.125, "lastAttemptJst": "1970-01-01T09:11:40.125+09:00"},
        ])
        self.assertEqual(result, preview(*retry))
        self.assertEqual(result["ready"], 1)
        self.assertEqual(preview("--show-products", "--retries-only", "--min-retry-age", "301"), [])
        self.assertEqual(self.path.read_bytes(), before)

    def test_pending_products_share_the_snapshot_with_the_selected_urls(self):
        self.db.execute("PRAGMA journal_mode=WAL")
        with self.db:
            self.db.execute("INSERT INTO entries VALUES (?,?,?,0)", ("weather", TITLE, R1))

        def concurrent_attempt(*args, **kwargs):
            batch = next_downloads(*args, **kwargs)
            with self.db:
                self.db.execute("UPDATE entries SET attempted=42 WHERE url=?", (R1,))
            return batch

        args = ["archive_jma.py", "pending", str(self.path), "weather", TITLE, "--show-products"]
        out = io.StringIO()
        with patch.object(sys, "argv", args), redirect_stdout(out), \
                patch("archive_jma.next_downloads", side_effect=concurrent_attempt):
            self.assertEqual(main(), 0)
        self.assertEqual(json.loads(out.getvalue()), [{
            "url": R1, "lastAttemptUnix": None, "products": [{"title": TITLE, "lastAttemptUnix": None}],
        }])
        self.assertEqual(next_downloads(self.db, "weather", [TITLE], 1), [(R1, 42)])

    def test_pending_retry_times_match_the_selected_batch_without_writes(self):
        fresh = BASE + "/data/fresh.xml"
        with self.db:
            self.db.executemany("INSERT INTO entries VALUES (?, ?, ?, ?)", [
                ("weather", TITLE, R1, 500), ("weather", LANDSLIDE, R1, 701.125),
                ("weather", TITLE, R2, 700), ("weather", TITLE, fresh, 0),
            ])

        def preview(*flags):
            args = ["archive_jma.py", "pending", str(self.path), "weather", TITLE, LANDSLIDE,
                    "--retry-times", "--limit", "2", *flags]
            out = io.StringIO()
            with patch.object(sys, "argv", args), patch("archive_jma.time.time", return_value=1000), \
                    patch("archive_jma.fetch", side_effect=self.fail), redirect_stdout(out):
                self.assertEqual(main(), 0)
            return json.loads(out.getvalue())

        before = self.path.read_bytes()
        oldest = {"url": R2, "lastAttemptUnix": 700, "lastAttemptJst": "1970-01-01T09:11:40.000+09:00"}
        self.assertEqual(preview("--reserve-retry"), [
            {"url": fresh, "lastAttemptUnix": None, "lastAttemptJst": None}, oldest,
        ])
        self.assertEqual(preview("--retries-only"), [
            oldest, {"url": R1, "lastAttemptUnix": 701.125, "lastAttemptJst": "1970-01-01T09:11:41.125+09:00"},
        ])
        self.assertEqual(preview("--retries-only", "--min-retry-age", "300"), [oldest])
        self.assertEqual(preview("--retries-only", "--min-retry-age", "301"), [])
        self.assertEqual(self.path.read_bytes(), before)

    def test_download_fetches_discovered_reports_in_preview_order_without_a_feed_request(self):
        script = Path(__file__).with_name("archive_jma.py")
        with self.db:
            self.db.executemany("INSERT INTO entries VALUES (?, ?, ?, ?)", [
                ("weather", TITLE, R1, 123), ("weather", TITLE, R2, 0),
                ("weather", LANDSLIDE, R2, 0), ("volcano", TITLE, BASE + "/data/vol.xml", 0),
            ])
        args = [str(self.path), "weather", TITLE, LANDSLIDE, "--limit", "2"]
        preview = json.loads(subprocess.check_output([sys.executable, script, "pending", *args]))
        for expected in [[R2, R1], []]:
            output = io.StringIO()
            with patch.object(sys, "argv", [str(script), "download", *args]), patch("archive_jma.fetch", return_value=(REPORT, None)) as fetch_report, redirect_stdout(output):
                self.assertEqual(main(), 0)
            self.assertEqual([call.args[0] for call in fetch_report.call_args_list], expected)
            self.assertEqual(json.loads(output.getvalue()), {"saved": expected, "pending": 0, "errors": []})
        self.assertEqual([item["url"] for item in preview], [R2, R1])

    def test_reservation_fills_every_available_slot_and_keeps_discovery_order(self):
        urls = [BASE + f"/data/q{i}.xml" for i in range(8)]
        for untried in range(len(urls) + 1):
            with self.db:
                self.db.execute("DELETE FROM entries")
                self.db.executemany("INSERT INTO entries VALUES (?, ?, ?, ?)", [
                    ("weather", TITLE, url, 0 if i < untried else 99)
                    for i, url in enumerate(urls)
                ])
            for limit in (2, 3, 5, 8, 20):
                with self.subTest(untried=untried, limit=limit):
                    expected = urls[:limit]
                    if limit <= untried < len(urls):
                        expected[-1] = urls[untried]
                    batch = next_downloads(self.db, "weather", [TITLE], limit, reserve_retry=True)
                    self.assertEqual([url for url, _ in batch], expected)

    def test_reservation_reaches_each_watch_poll_without_extra_requests(self):
        with self.db:
            self.db.execute("INSERT INTO entries VALUES (?, ?, ?, ?)", ("weather", TITLE, R1, 10))
        fresh = [BASE + f"/data/poll{i}.xml" for i in range(4)]
        self.feed = atom([(TITLE, url) for url in fresh])
        def request(url, modified=None):
            if url == R1:
                self.downloads.append(url)
                raise OSError("offline")
            return self.request(url, modified)
        args = ["archive_jma.py", "capture", str(self.path), "weather", TITLE,
                "--watch", "--limit", "2", "--reserve-retry"]
        with (
            patch.object(sys, "argv", args),
            patch("archive_jma.capture", side_effect=lambda *a, **kw: capture(*a, request=request, **kw)),
            patch("archive_jma.time.sleep", side_effect=[None, KeyboardInterrupt]),
            redirect_stdout(io.StringIO()),
            self.assertRaises(KeyboardInterrupt),
        ):
            main()
        self.assertEqual(self.downloads, [fresh[0], R1, fresh[1], R1])
        self.assertEqual(self.validators, [None, "fixture-mtime"])

    def test_reserved_retry_keeps_preview_and_download_in_sync_across_titles(self):
        fresh = [BASE + f"/data/fresh{i}.xml" for i in range(3)]
        with self.db:
            self.db.executemany("INSERT INTO entries VALUES (?, ?, ?, ?)", [
                ("weather", TITLE, R1, 15), ("weather", LANDSLIDE, R1, 0),
                ("weather", TITLE, R2, 4), ("volcano", TITLE, BASE + "/data/other.xml", 1),
                *(("weather", TITLE, url, 0) for url in fresh),
            ])
        script = Path(__file__).with_name("archive_jma.py")
        args = [str(self.path), "weather", TITLE, LANDSLIDE, "--limit", "3"]
        before = self.path.read_bytes()
        def preview(*options):
            return json.loads(subprocess.check_output([sys.executable, script, "pending", *args, *options]))
        self.assertEqual([r["url"] for r in preview()], fresh)
        expected = [fresh[0], fresh[1], R2]
        batch = preview("--reserve-retry")
        self.assertEqual([r["url"] for r in batch], expected)
        self.assertEqual(batch[-1]["lastAttemptUnix"], 4)
        self.assertEqual(self.path.read_bytes(), before)
        with (patch.object(sys, "argv", [str(script), "download", *args, "--reserve-retry"]),
              patch("archive_jma.fetch", side_effect=self.request), redirect_stdout(io.StringIO())):
            self.assertEqual(main(), 0)
        self.assertEqual(self.downloads, expected)
        self.assertEqual(preview("--reserve-retry"), [
            {"url": fresh[2], "lastAttemptUnix": None}, {"url": R1, "lastAttemptUnix": 15},
        ])

    def test_reserved_retry_rotates_past_failures_during_continuous_discovery(self):
        with self.db:
            self.db.executemany("INSERT INTO entries VALUES (?, ?, ?, ?)", [
                ("weather", TITLE, R1, 1), ("weather", TITLE, R2, 2),
            ])
        self.assertEqual(next_downloads(self.db, "weather", [TITLE], 2, reserve_retry=True),
                         [(R1, 1), (R2, 2)])

        def request(url, modified=None):
            if url in (R1, R2):
                raise OSError("offline")
            return self.request(url, modified)

        fresh = [BASE + f"/data/fresh{i}.xml" for i in range(4)]
        for i, retry_url in enumerate([R1, R2]):
            self.feed = atom([(TITLE, url) for url in fresh[i * 2:i * 2 + 2]])
            result = capture(self.db, "weather", TITLE, 2, request, reserve_retry=True)
            self.assertEqual(result["saved"], [fresh[i]])
            self.assertEqual(result["errors"], [{"url": retry_url, "message": "offline"}])
        self.assertEqual(next_downloads(self.db, "weather", [TITLE], 2), [(fresh[2], None), (fresh[3], None)])

    def test_reserved_retry_rejects_incompatible_options_before_opening_a_database(self):
        for command, options in [
            ("capture", []), ("download", []), ("pending", ["--limit", "2", "--retries-only"]),
        ]:
            args = ["archive_jma.py", command, str(self.path), "weather", TITLE, "--reserve-retry", *options]
            with (
                patch.object(sys, "argv", args),
                patch.object(sys, "stderr", io.StringIO()) as errors,
                patch("archive_jma.open_archive", side_effect=AssertionError("opened database")),
                patch("sqlite3.connect", side_effect=AssertionError("opened database")),
                self.assertRaises(SystemExit) as stopped,
            ):
                main()
            self.assertEqual(stopped.exception.code, 2)
            self.assertIn("--reserve-retry requires", errors.getvalue())

    def test_retry_summary_counts_distinct_urls_before_limit_and_explains_empty_batches(self):
        fresh = BASE + "/data/untried.xml"
        extra = BASE + "/data/extra.xml"
        with self.db:
            self.db.executemany("INSERT INTO entries VALUES (?, ?, ?, ?)", [
                ("weather", TITLE, R1, 300), ("weather", LANDSLIDE, R1, 700.125),
                ("weather", TITLE, fresh, 0), ("weather", TITLE, R2, 700),
                ("weather", LANDSLIDE, extra, 550), ("volcano", TITLE, extra, 950),
                ("weather", "other", BASE + "/data/other.xml", 600),
            ])

        def preview(now, *options):
            args = ["archive_jma.py", "pending", str(self.path), "weather", TITLE, LANDSLIDE,
                    "--retries-only", "--min-retry-age", "300", "--retry-times", *options]
            out = io.StringIO()
            with patch.object(sys, "argv", args), patch("archive_jma.time.time", return_value=now) as clock, \
                    patch("archive_jma.fetch", side_effect=self.fail), redirect_stdout(out):
                self.assertEqual(main(), 0)
                clock.assert_called_once_with()
            return json.loads(out.getvalue())

        before = self.path.read_bytes()
        self.assertEqual(preview(800, "--retry-summary"), {
            "batch": [], "ready": 0, "waiting": 3, "untried": 1, "nextReadyInSeconds": 50,
        })
        batch = preview(1000)
        self.assertEqual([item["url"] for item in batch], [extra])
        self.assertEqual(preview(1000, "--retry-summary"), {
            "batch": batch, "ready": 2, "waiting": 1, "untried": 1, "nextReadyInSeconds": 1,
        })
        ready = preview(1000.125, "--retry-summary", "--limit", "5")
        self.assertEqual([item["url"] for item in ready["batch"]], [extra, R2, R1])
        self.assertEqual((ready["ready"], ready["waiting"], ready["nextReadyInSeconds"]), (3, 0, None))
        self.assertEqual(self.path.read_bytes(), before)
        with self.db:
            self.db.executemany("INSERT INTO reports VALUES (?, ?)", [(url, REPORT) for url in (extra, R1, R2)])
        self.assertEqual(preview(1001, "--retry-summary"), {
            "batch": [], "ready": 0, "waiting": 0, "untried": 1, "nextReadyInSeconds": None,
        })

    def test_retry_summary_uses_one_snapshot_even_when_a_collector_saves_the_batch(self):
        self.db.execute("PRAGMA journal_mode=WAL")
        with self.db:
            self.db.execute("INSERT INTO entries VALUES (?, ?, ?, ?)", ("weather", TITLE, R1, 5))

        def concurrent_save(*args, **kwargs):
            batch = next_downloads(*args, **kwargs)
            with self.db:
                self.db.execute("INSERT INTO reports VALUES (?, ?)", (R1, REPORT))
            return batch

        args = ["archive_jma.py", "pending", str(self.path), "weather", TITLE,
                "--retries-only", "--min-retry-age", "30", "--retry-summary"]
        out = io.StringIO()
        with patch.object(sys, "argv", args), redirect_stdout(out), \
                patch("archive_jma.next_downloads", side_effect=concurrent_save):
            self.assertEqual(main(), 0)
        summary = json.loads(out.getvalue())
        self.assertEqual((summary["ready"], summary["batch"]), (1, [{"url": R1, "lastAttemptUnix": 5}]))
        self.assertEqual(next_downloads(self.db, "weather", [TITLE], 1), [])

    def test_retry_summary_rejects_invalid_times_outside_the_batch(self):
        args = ["archive_jma.py", "pending", str(self.path), "weather", TITLE,
                "--retries-only", "--min-retry-age", "30", "--retry-summary"]
        for invalid in (-1, "missing", float("inf")):
            with self.db:
                self.db.execute("INSERT OR REPLACE INTO entries VALUES (?, ?, ?, ?)",
                                ("weather", TITLE, R1, invalid))
            with patch.object(sys, "argv", args), self.assertRaisesRegex(ValueError, "Invalid retry timestamp"):
                main()

    def test_retry_summary_requires_a_minimum_age_before_accessing_the_archive(self):
        args = ["archive_jma.py", "pending", str(self.path), "weather", TITLE, "--retries-only", "--retry-summary"]
        with patch.object(sys, "argv", args), patch.object(sys, "stderr", io.StringIO()) as errors, \
                patch("sqlite3.connect", side_effect=self.fail), self.assertRaises(SystemExit) as stopped:
            main()
        self.assertEqual(stopped.exception.code, 2)
        self.assertIn("--retry-summary requires", errors.getvalue())

    def test_minimum_retry_age_uses_latest_selected_attempt_and_keeps_recent_work_pending(self):
        fresh = BASE + "/data/fresh.xml"
        with self.db:
            self.db.executemany("INSERT INTO entries VALUES (?, ?, ?, ?)", [
                ("weather", TITLE, fresh, 0), ("weather", TITLE, R1, 650),
                ("weather", LANDSLIDE, R1, 700.5), ("weather", LANDSLIDE, R2, 700),
            ])

        def run(command, now, fetcher):
            args = ["archive_jma.py", command, str(self.path), "weather", TITLE, LANDSLIDE,
                    "--min-retry-age", "300", "--limit", "5"]
            if command == "pending":
                args.append("--retries-only")
            out = io.StringIO()
            with patch.object(sys, "argv", args), patch("archive_jma.time.time", return_value=now), \
                    patch("archive_jma.fetch", side_effect=fetcher) as request, redirect_stdout(out):
                code = main()
            return code, json.loads(out.getvalue()), [call.args[0] for call in request.call_args_list]

        before = self.path.read_bytes()
        self.assertEqual(run("pending", 1000, self.fail), (0, [{"url": R2, "lastAttemptUnix": 700}], []))
        self.assertEqual(self.path.read_bytes(), before)
        code, receipt, attempts = run("retry", 1000, OSError("offline"))
        self.assertEqual((code, receipt["pending"], attempts), (1, 3, [R2]))
        self.assertEqual(run("retry", 1000, self.fail), (0, {"saved": [], "pending": 3, "errors": []}, []))
        self.assertEqual(run("retry", 1000.5, lambda url: (REPORT, None)),
                         (0, {"saved": [R1], "pending": 2, "errors": []}, [R1]))
        self.assertEqual(run("pending", 1300, self.fail), (0, [{"url": R2, "lastAttemptUnix": 1000}], []))

    def test_minimum_retry_age_rejects_wrong_modes_and_invalid_durations_before_open(self):
        missing = self.path.with_name("missing.db")
        for cmd, seconds in [("pending", "60"), ("retry", "0"), ("retry", "-1"),
                             ("retry", "1.5"), ("retry", "9" * 100), ("capture", "30")]:
            args = ["archive_jma.py", cmd, str(missing), "weather", TITLE, "--min-retry-age", seconds]
            errors = io.StringIO()
            with self.subTest(args=args), patch.object(sys, "argv", args), patch.object(sys, "stderr", errors):
                with self.assertRaises(SystemExit) as stopped:
                    main()
                self.assertEqual(stopped.exception.code, 2)
                self.assertIn("--min-retry-age", errors.getvalue())
                self.assertFalse(missing.exists())

    def test_retry_only_revisits_prior_failures_and_preserves_new_work(self):
        script = Path(__file__).with_name("archive_jma.py")
        fresh = BASE + "/data/fresh.xml"
        with self.db:
            self.db.executemany("INSERT INTO entries VALUES (?, ?, ?, ?)", [
                ("weather", TITLE, fresh, 0), ("weather", TITLE, R1, 2),
                ("weather", LANDSLIDE, R1, 0), ("weather", LANDSLIDE, R2, 1),
            ])
        selection = [str(self.path), "weather", TITLE, LANDSLIDE]
        preview = json.loads(subprocess.check_output(
            [sys.executable, script, "pending", *selection, "--retries-only", "--limit", "2"]))
        self.assertEqual([item["url"] for item in preview], [R2, R1])

        def run_retry(fetcher):
            output = io.StringIO()
            with patch.object(sys, "argv", [str(script), "retry", *selection]), patch("archive_jma.fetch", side_effect=fetcher) as request, redirect_stdout(output):
                status = main()
            return status, json.loads(output.getvalue()), [call.args[0] for call in request.call_args_list]

        failed, receipt, urls = run_retry(OSError("offline"))
        self.assertEqual((failed, receipt["pending"], urls), (1, 3, [R2]))
        for expected, remaining in [(R1, 2), (R2, 1)]:
            self.assertEqual(run_retry(lambda url: (REPORT, None)), (0, {"saved": [expected], "pending": remaining, "errors": []}, [expected]))
        self.assertEqual(run_retry(lambda url: self.fail(url)), (0, {"saved": [], "pending": 1, "errors": []}, []))
        missing = self.path.with_name("missing archive.db")
        self.assertNotEqual(subprocess.run([sys.executable, script, "retry", missing, "weather", TITLE], capture_output=True).returncode, 0)
        self.assertFalse(missing.exists())

    def test_concurrent_collectors_do_not_repeat_a_download_that_just_failed(self):
        titles = (TITLE, LANDSLIDE)
        for attempted in (0, 123):
            with self.subTest(attempted=attempted):
                with self.db:
                    self.db.executemany("INSERT OR REPLACE INTO entries VALUES (?, ?, ?, ?)", [
                        ("weather", TITLE, R1, attempted), ("weather", LANDSLIDE, R1, 0),
                    ])
                chosen = Barrier(2)
                def snapshot(*args, **kwargs):
                    rows = next_downloads(*args, **kwargs)
                    chosen.wait(timeout=5)
                    return rows

                def run_worker():
                    with closing(sqlite3.connect(self.path)) as db:
                        return download_pending(db, "weather", titles, 1, fail, retries_only=bool(attempted))

                calls = []
                def fail(url):
                    calls.append(url)
                    raise OSError("offline fixture")

                with patch("archive_jma.next_downloads", side_effect=snapshot), ThreadPoolExecutor(2) as pool:
                    workers = [pool.submit(run_worker) for _ in range(2)]
                    results = [worker.result() for worker in workers]
                self.assertEqual(calls, [R1])
                self.assertEqual(sorted(len(result["errors"]) for result in results), [0, 1])
                self.assertTrue(all(result["pending"] == 1 for result in results))
                later = download_pending(self.db, "weather", titles, 1, self.request, retries_only=True)
                self.assertEqual(later, {"saved": [R1], "pending": 0, "errors": []})
                with self.db:
                    self.db.execute("DELETE FROM reports WHERE url=?", (R1,))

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

        def poll(*args, backfill, reserve_retry):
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

        def poll(*args, backfill, reserve_retry):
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

    def test_unknown_feed_encoding_preserves_validator_and_continues_backfill_and_pending_downloads(self):
        self.assertEqual(capture(self.db, "weather", TITLE, request=self.request)["saved"], [R1])
        extra = BASE + "/data/20260103_C.xml"
        calls = []

        def request(url, modified=None):
            calls.append((url, modified))
            if url == FEEDS["weather"]:
                return b'<?xml version="1.0" encoding="unknown-charset"?><feed/>', "bad-version"
            if url == LONG_FEEDS["weather"]:
                return atom([(TITLE, extra)]), "history-version"
            return REPORT, None

        result = capture(self.db, "weather", TITLE, limit=2, request=request, backfill=True)
        self.assertEqual(result["saved"], [R2, extra])
        self.assertEqual(result["pending"], 0)
        self.assertEqual(result["errors"], [{"url": FEEDS["weather"], "message": "Unknown XML encoding"}])
        self.assertEqual(calls, [(FEEDS["weather"], "fixture-mtime"), (LONG_FEEDS["weather"], None),
                                 (R2, None), (extra, None)])
        self.assertEqual(capture(self.db, "weather", TITLE, request=self.request),
                         {"saved": [], "pending": 0, "errors": []})
        self.assertEqual(self.validators[-1], "fixture-mtime")

    def test_partial_feed_reloads_only_affected_title_and_feed_at_same_revision(self):
        for broken_feed in (FEEDS["weather"], LONG_FEEDS["weather"]):
            with self.subTest(feed=broken_feed), closing(open_archive(":memory:")) as db:
                calls = []
                fixed = False
                revision = "Mon, 01 Jun 2026 08:00:00 GMT"

                def request(url, modified=None):
                    calls.append((url, modified))
                    if url in (R1, R2):
                        return REPORT, None
                    if modified == revision:
                        return None, revision
                    if url != broken_feed:
                        return atom([]), revision
                    link = R2 if fixed else "https://example.invalid/rejected.xml"
                    return atom([(TITLE, R1), (TITLE, link), (LANDSLIDE, R1)]), revision

                def poll(titles):
                    return capture(db, "weather", titles, limit=5, request=request, backfill=True)

                partial = poll([TITLE, LANDSLIDE])
                self.assertEqual(partial["saved"], [R1])
                self.assertEqual([error["url"] for error in partial["errors"]], [broken_feed])
                versions = {row["title"]: row["feedLastModified"]
                            for row in archive_jma.archive_inventory(db, feed_versions=True)["products"]}
                expected = {"current": revision, "backfill": revision}
                self.assertEqual(versions[LANDSLIDE], expected)
                missing = "current" if broken_feed == FEEDS["weather"] else "backfill"
                self.assertEqual(versions[TITLE], {**expected, missing: None})

                calls.clear()
                fixed = True
                self.assertEqual(poll(TITLE), {"saved": [R2], "pending": 0, "errors": []})
                feeds = [FEEDS["weather"], LONG_FEEDS["weather"]]
                self.assertEqual(calls, [(url, None if url == broken_feed else revision)
                                         for url in feeds] + [(R2, None)])
                calls.clear()
                self.assertEqual(poll([TITLE, LANDSLIDE]), {"saved": [], "pending": 0, "errors": []})
                self.assertEqual(calls, [(url, revision) for url in feeds])

    def test_ambiguous_titles_never_choose_a_product_by_position(self):
        for names in ((TITLE, LANDSLIDE), (LANDSLIDE, TITLE), (TITLE, TITLE),
                      ("other", TITLE), (TITLE, "other")):
            with self.subTest(names=names), closing(open_archive(":memory:")) as db:
                root = ET.fromstring(atom([(names[0], R1), (LANDSLIDE, R2)]))
                ET.SubElement(root[0], ATOM + "title").text = names[1]
                self.feed = ET.tostring(root)
                result = capture(db, "weather", [TITLE, LANDSLIDE], limit=2, request=self.request)
                self.assertEqual(result["saved"], [R2])
                self.assertEqual(len(result["errors"]), 1)
                self.assertEqual(result["errors"][0]["url"], FEEDS["weather"])
                self.assertEqual(db.execute("SELECT title,url FROM entries").fetchall(), [(LANDSLIDE, R2)])
                versions = dict(db.execute("SELECT title,modified FROM feeds"))
                self.assertIsNone(versions[TITLE])
                self.assertEqual(versions[LANDSLIDE], None if LANDSLIDE in names else "fixture-mtime")

    def test_ambiguous_backfill_title_can_be_repaired_at_the_same_revision(self):
        current, history = FEEDS["weather"], LONG_FEEDS["weather"]
        calls = []
        revision = "unchanged"
        root = ET.fromstring(atom([("other", R1)]))
        ET.SubElement(root[0], ATOM + "title").text = TITLE
        historical = ET.tostring(root)

        def request(url, modified=None):
            calls.append((url, modified))
            if url in (R1, R2):
                return REPORT, None
            if modified == revision:
                return None, revision
            return (historical if url == history else atom([(TITLE, R2)])), revision

        def poll():
            return capture(self.db, "weather", TITLE, request=request, backfill=True)

        result = poll()
        self.assertEqual(result["saved"], [R2])
        self.assertEqual([error["url"] for error in result["errors"]], [history])
        historical = atom([(TITLE, R1), (TITLE, R2)])
        calls.clear()
        self.assertEqual(poll(), {"saved": [R1], "pending": 0, "errors": []})
        self.assertEqual(calls, [(current, revision), (history, None), (R1, None)])
        calls.clear()
        self.assertEqual(poll(), {"saved": [], "pending": 0, "errors": []})
        self.assertEqual(calls, [(current, revision), (history, revision)])

    def test_unreadable_titles_preserve_pending_work_and_refresh_all_selected_products(self):
        for shape in ("missing", "blank", "nested"):
            with self.subTest(shape=shape), closing(open_archive(":memory:")) as db:
                self.feed = atom([(TITLE, R1), (TITLE, R2)])
                capture(db, "weather", [TITLE, LANDSLIDE], request=self.request)
                root = ET.fromstring(atom([(TITLE, BASE + "/data/ambiguous.xml")]))
                title = root[0].find(ATOM + "title")
                if shape == "missing":
                    root[0].remove(title)
                elif shape == "blank":
                    title.text = " "
                else:
                    ET.SubElement(title, "span").text = "other"
                self.feed = ET.tostring(root)
                result = capture(db, "weather", [TITLE, LANDSLIDE], limit=2, request=self.request)
                self.assertEqual(result["saved"], [R2])
                self.assertEqual(len(result["errors"]), 1)
                self.assertEqual(dict(db.execute("SELECT title,modified FROM feeds")),
                                 {TITLE: None, LANDSLIDE: None})

    def test_ambiguous_entry_invalidates_even_a_previously_stored_revision(self):
        self.feed = atom([])
        capture(self.db, "weather", TITLE, request=self.request)
        root = ET.fromstring(atom([(TITLE, R1)]))
        ET.SubElement(root[0], ATOM + "link", href=R2, type="application/xml")
        self.feed = ET.tostring(root)
        result = capture(self.db, "weather", TITLE, request=self.request)
        self.assertEqual(len(result["errors"]), 1)
        self.assertEqual(self.downloads, [])
        self.feed = atom([(TITLE, R2)])
        self.assertEqual(capture(self.db, "weather", TITLE, request=self.request)["saved"], [R2])
        self.assertEqual(self.validators, [None, "fixture-mtime", None])

    def test_broken_feed_does_not_replace_validator_or_discard_pending_work(self):
        capture(self.db, "weather", TITLE, request=self.request)
        self.feed = b"<wrong/>"
        retry = capture(self.db, "weather", TITLE, request=self.request)
        self.assertEqual(retry["saved"], [R2])
        self.assertEqual(retry["errors"][0]["url"], FEEDS["weather"])
        self.assertEqual(
            self.db.execute("SELECT modified FROM feeds").fetchone()[0], "fixture-mtime"
        )
