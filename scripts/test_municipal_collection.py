"""Exercise the managed collector from the dev command with an offline JMA feed."""

import json
import os
import re
import signal
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import closing
from http.client import HTTPException
from pathlib import Path
from urllib.request import Request, urlopen
from zipfile import ZipFile

from archive_jma import open_archive
from build_jma_rain_drill import PRODUCTS

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "test/fixtures/jma"
DATA = "https://www.data.jma.go.jp/developer/xml/data/"


class MunicipalCollectionTests(unittest.TestCase):
    def test_collect_and_replay_each_product(self):
        for hazard, product in PRODUCTS.items():
            with self.subTest(hazard=hazard), tempfile.TemporaryDirectory() as folder:
                directory = Path(folder)
                if hazard == "rain":
                    name = "20261126170037_0_VPWW55_471000.xml"
                    report = (FIXTURES / name).read_bytes()
                else:
                    name = "20261126184245_0_VPWW56_471000.xml"
                    with ZipFile(FIXTURES / "nago-landslide.zip") as archive:
                        report = archive.read(name)
                (directory / "report").write_bytes(report)
                (directory / "feed").write_text(f"""
                    <feed xmlns="http://www.w3.org/2005/Atom"><entry><title>{product[0]}</title>
                    <link href="{DATA}{name}" type="application/xml"/></entry></feed>""")
                # Replace only urllib's transport in the child. Its parser, collector,
                # SQLite transactions and read-only drill projection all run normally.
                (directory / "sitecustomize.py").write_text(f"""
import atexit
import io
import os
import sys
from pathlib import Path
from urllib.request import OpenerDirector
fixtures = Path(__file__).parent
if "watch-municipal" in sys.argv:
    atexit.register((fixtures / "writer.closed").touch)
def open_fixture(self, request, **kwargs):
    (fixtures / "writer.pid").write_text(str(os.getpid()))
    url = request.full_url
    if url.endswith(('/feed/extra.xml', '/feed/extra_l.xml')):
        path = fixtures / 'feed'
    elif url.startswith({DATA + "pending-"!r}):
        raise OSError("offline download failure")
    elif url == {DATA + name!r}:
        path = fixtures / 'report'
    else:
        raise AssertionError(url)
    response = io.BytesIO(path.read_bytes())
    response.headers = {{}}
    return response
OpenerDirector.open = open_fixture
""")
                database = directory / "municipal archive.sqlite"
                env = {**os.environ, "PYTHONPATH": folder, "PORT": "0", "CHANNELS_DRY_RUN": "1",
                       "DRILL_SECRET": "test-municipal", "GEMINI_API_KEY": "",
                       "UPSTASH_REDIS_REST_URL": "", "UPSTASH_REDIS_REST_TOKEN": "",
                       "KV_REST_API_URL": "", "KV_REST_API_TOKEN": ""}
                options = []
                if hazard == "rain":
                    # Five new reports would otherwise keep the older failure out of this poll.
                    options.append("--reserve-retry")
                    with closing(open_archive(database)) as db, db:
                        db.executemany("INSERT INTO entries(feed,title,url,attempted) VALUES('weather',?,?,?)",
                                       [(product[0], DATA + name, 1)] +
                                       [(product[0], DATA + f"pending-{i}.xml", 0) for i in range(5)])
                command = ["node", "scripts/dev.mjs", "--collect-and-follow", *options, str(database),
                           hazard, "4720900", "2026-11-27"]
                log = directory / "console.log"
                with log.open("w") as output, subprocess.Popen(
                    command, cwd=ROOT, env=env, stdout=output, stderr=subprocess.STDOUT
                ) as server:
                    phase = "startup"
                    try:
                        deadline = time.monotonic() + 10
                        while time.monotonic() < deadline:
                            text = log.read_text()
                            port = re.search(r"localhost:(\d+)", text)
                            if port and "[JMA]" in text:
                                break
                            self.assertIsNone(server.poll(), text)
                            time.sleep(0.05)
                        else:
                            self.fail(log.read_text())
                        url = f"http://127.0.0.1:{port[1]}/api/drill"
                        phase = "snapshot"
                        with urlopen(url + "?follow=municipal", timeout=5) as response:
                            snapshot = json.load(response)
                        self.assertEqual((hazard, "4720900"), (snapshot["hazard"], snapshot["areaCode"]))
                        self.assertEqual((snapshot["pendingDownloads"], snapshot["retryPending"]),
                                         (5, 4) if hazard == "rain" else (0, 0))
                        if hazard == "rain":
                            with closing(open_archive(database)) as db:
                                oldest, = db.execute("SELECT MIN(attempted) FROM entries WHERE attempted > 0 "
                                                     "AND url NOT IN (SELECT url FROM reports)").fetchone()
                            self.assertEqual(snapshot["oldestRetryAttemptMs"], int(oldest * 1000))
                        else:
                            self.assertNotIn("oldestRetryAttemptMs", snapshot)
                        issue, = snapshot["bulletins"]
                        request = Request(url, json.dumps({"secret": "test-municipal",
                            "scenario": "jma-follow-municipality", "followId": snapshot["followId"],
                            "bulletinId": issue["id"], "expectedIssue": issue}).encode(),
                            {"Content-Type": "application/json"})
                        phase = "replay"
                        with urlopen(request, timeout=5) as response:
                            replay = json.load(response)
                        self.assertEqual([1, 2], [event["stage"] for event in replay["events"]])
                        self.assertEqual([], replay["deliveries"])
                        writer = int((directory / "writer.pid").read_text())
                        if hazard == "rain":
                            server.terminate()
                            self.assertEqual(server.wait(timeout=5), 143)
                            self.assertTrue((directory / "writer.closed").exists())
                        else:
                            os.kill(writer, signal.SIGTERM)
                            self.assertEqual(server.wait(timeout=5), 1)
                            self.assertIn("Closing the drill console", log.read_text())
                        with self.assertRaises(ProcessLookupError):
                            os.kill(writer, 0)
                    except (ConnectionError, TimeoutError, HTTPException) as error:
                        # Diagnose a reset before cleanup terminates the server and removes the log.
                        # Do not print the request body, environment or unfiltered console output.
                        text = log.read_text()
                        raise AssertionError(
                            f"{hazard} {phase} failed ({type(error).__name__}), "
                            f"server exit={server.poll()}, polls={text.count('[JMA]')}, "
                            f"collector closed={(directory / 'writer.closed').exists()}, "
                            f"archive read failure={'Municipal archive read failed' in text}"
                        ) from error
                    finally:
                        if server.poll() is None:
                            server.terminate()
                            server.wait(timeout=5)
                self.assertNotIn(env["DRILL_SECRET"], log.read_text())
                with closing(sqlite3.connect(database)) as saved:
                    self.assertEqual([(DATA + name, report)], saved.execute("SELECT url, body FROM reports").fetchall())


    def test_writer_exits_between_polls_when_its_owner_disappears(self):
        # An abrupt dev-server exit closes the same private pipe without running its SIGTERM handler.
        with tempfile.TemporaryDirectory() as folder:
            code = """import archive_jma
from unittest.mock import patch
with patch.object(archive_jma, 'capture', return_value={'saved': [], 'pending': 0, 'errors': []}):
    raise SystemExit(archive_jma.main())
"""
            args = [sys.executable, "-c", code, "watch-municipal", "--parent-pipe",
                    str(Path(folder) / "archive.sqlite"), "rain"]
            result = subprocess.run(args, input="", cwd=ROOT / "scripts", capture_output=True, text=True, timeout=5)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual([{"ready": True}, {"saved": [], "pending": 0, "errors": []}],
                             [json.loads(line) for line in result.stdout.splitlines()])

    def test_retry_option_requires_one_managed_collector_and_correct_position(self):
        with tempfile.TemporaryDirectory() as folder:
            database = Path(folder) / "unused.sqlite"
            args = [str(database), "rain", "4720900"]
            for command in (["--follow-archive", "--reserve-retry", *args],
                            ["--collect-and-follow", "--reserve-retry", "--reserve-retry", *args],
                            ["--collect-and-follow", *args, "--reserve-retry"]):
                with self.subTest(command=command):
                    result = subprocess.run(["node", "scripts/dev.mjs", *command], cwd=ROOT,
                                            capture_output=True, text=True, timeout=5)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("Place --reserve-retry once", result.stderr)
                    self.assertFalse(database.exists())

    def test_private_sqlite_databases_do_not_start_a_collector(self):
        for database in ("", ":memory:"):
            with self.subTest(database=database):
                result = subprocess.run(["node", "scripts/dev.mjs", "--collect-and-follow", database,
                                         "landslide", "4720900"], cwd=ROOT, capture_output=True, text=True, timeout=5)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn("Daiboju dev server", result.stdout)
                self.assertNotIn("[JMA]", result.stdout)
                self.assertIn("needs a named SQLite archive file", result.stderr)

    def test_missing_python_reports_one_startup_error(self):
        with tempfile.TemporaryDirectory() as folder:
            result = subprocess.run([shutil.which("node"), "scripts/dev.mjs", "--collect-and-follow",
                                     str(Path(folder) / "archive.sqlite"), "rain", "4720900"],
                                    cwd=ROOT, env={**os.environ, "PATH": folder},
                                    capture_output=True, text=True, timeout=5)
            self.assertEqual(result.returncode, 1)
            self.assertIn("Could not start municipal collector", result.stderr)
            self.assertNotIn("Municipal collector stopped", result.stderr)
            self.assertNotIn("Daiboju dev server", result.stdout)

    def test_unwritable_archive_does_not_start_a_console(self):
        with tempfile.TemporaryDirectory() as folder:
            # Opening a directory as an SQLite file fails even for privileged test users.
            result = subprocess.run(["node", "scripts/dev.mjs", "--collect-and-follow", folder,
                                     "rain", "4720900"], cwd=ROOT, capture_output=True, text=True, timeout=5)
            self.assertEqual(result.returncode, 1)
            self.assertNotIn("Daiboju dev server", result.stdout)
            self.assertIn("unable to open database file", result.stderr)


if __name__ == "__main__":
    unittest.main()
