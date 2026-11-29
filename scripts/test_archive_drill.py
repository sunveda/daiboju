"""Exercise the collector-to-drill path with the archived JMA XML fixtures."""
import hashlib
import json
import re
import subprocess
import sys
import tempfile
import unittest
import zipfile
from contextlib import closing
from datetime import date
from pathlib import Path

from archive_jma import BASE, FEEDS, capture, drill_history, open_archive
from build_jma_rain_drill import PRODUCTS

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "test/fixtures/jma"
RAIN = "20261126170037_0_VPWW55_471000.xml"
CODE = "4720900"
DAY = date(2026, 11, 27)


class ArchiveDrillTests(unittest.TestCase):
    def test_collected_products_replay_the_published_lifecycles(self):
        reports = {RAIN: (FIXTURES / RAIN).read_bytes()}
        for filename in ("nago-landslide.zip", "nago-rain-followups.zip"):
            with zipfile.ZipFile(FIXTURES / filename) as archive:
                reports.update((name, archive.read(name)) for name in archive.namelist())
        entries = []
        bodies = {}
        for name, body in reports.items():
            url = f"{BASE}/data/{name}"
            title = PRODUCTS["rain" if "VPWW55" in name else "landslide"][0]
            entries.append(f'<entry><title>{title}</title><link type="application/xml" href="{url}"/></entry>')
            bodies[url] = body
        feed = ('<feed xmlns="http://www.w3.org/2005/Atom">' + "".join(entries) + "</feed>").encode()

        def fetch(url, modified=None):
            return (feed if url == FEEDS["weather"] else bodies[url]), None

        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "archive.sqlite"
            with closing(open_archive(path)) as db:
                for _ in range(2):
                    poll = capture(db, "weather", [p[0] for p in PRODUCTS.values()], 20, fetch)
                    self.assertEqual(poll["errors"], [])
                self.assertEqual(poll["pending"], 0)
            for hazard in PRODUCTS:
                output = subprocess.check_output([sys.executable, ROOT / "scripts/archive_jma.py",
                    "drill-history", path, hazard, CODE, DAY.isoformat(), "2026-11-28"])
                result = json.loads(output)
                self.assertEqual((result.pop("pendingDownloads"), result.pop("unlistedReports")), (0, 0))
                for row in result["bulletins"]:
                    self.assertEqual(hashlib.sha256(bodies[row.pop("sourceUrl")]).hexdigest(), row["sourceSha256"])
                expected = json.loads((ROOT / f"api/_lib/jma-nago-{hazard}-history.json").read_text())
                self.assertEqual(result, expected)

    def test_dates_use_jst_and_gaps_do_not_create_bulletins(self):
        title = PRODUCTS["rain"][0]
        xml = (FIXTURES / RAIN).read_bytes()
        early = xml.replace(b"2026-11-27T02:00:00+09:00", b"2026-11-26T15:00:00Z")
        late = xml.replace(b"2026-11-27T02:00:00+09:00", b"2026-11-27T15:00:00Z")
        with closing(open_archive(":memory:")) as db:
            for name, body in [("start", early), ("next-day", late), ("other-area", xml.replace(CODE.encode(), b"4720999")),
                               ("duplicate", early), ("pending", None)]:
                db.execute("INSERT INTO entries(feed,title,url) VALUES('weather',?,?)", (title, name))
                if body:
                    db.execute("INSERT INTO reports VALUES(?,?)", (name, body))
            result = drill_history(db, "rain", CODE, DAY, DAY)
            self.assertEqual((result["pendingDownloads"], result["unlistedReports"]), (1, 1))
            self.assertEqual([r["issuedAt"] for r in result["bulletins"]], ["2026-11-26T15:00:00Z"])
            with self.assertRaisesRegex(ValueError, "No saved rain report.*1 pending"):
                drill_history(db, "rain", "0123456", DAY, DAY)
            with self.assertRaisesRegex(ValueError, "End date precedes"):
                drill_history(db, "rain", CODE, date(2026, 11, 28), DAY)
            db.execute("UPDATE reports SET body=? WHERE url='duplicate'", (early + b"\n",))
            with self.assertRaisesRegex(ValueError, "Conflicting municipal reports"):
                drill_history(db, "rain", CODE, DAY, DAY)

    def test_correction_must_be_outside_the_selected_prefecture_in_both_groups(self):
        xml = (FIXTURES / RAIN).read_bytes()
        correction = xml.replace("<InfoType>発表".encode(), "<InfoType>訂正".encode())
        other = re.sub(rb"<Code>47([0-9]{4,5})</Code>", rb"<Code>18\1</Code>", correction)
        with closing(open_archive(":memory:")) as db:
            for name in ("reviewed", "correction"):
                db.execute("INSERT INTO entries(feed,title,url) VALUES('weather',?,?)", (PRODUCTS["rain"][0], name))
            db.executemany("INSERT INTO reports VALUES(?,?)", [("reviewed", xml), ("correction", other)])
            result = drill_history(db, "rain", CODE, DAY, DAY)
            self.assertEqual((len(result["bulletins"]), result["unlistedReports"]), (1, 1))
            for ambiguous in (correction, other.replace(b"<Code>181000</Code>", b"<Code>471000</Code>"),
                              other.replace(b"1820900", CODE.encode())):
                db.execute("UPDATE reports SET body=? WHERE url='correction'", (ambiguous,))
                with self.assertRaisesRegex(ValueError, "normally issued"):
                    drill_history(db, "rain", CODE, DAY, DAY)
