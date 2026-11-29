"""Capture official JMA reports for local replay. No connection to alert delivery."""

import argparse
import json
import re
import sqlite3
import sys
import time
import xml.etree.ElementTree as ET
from contextlib import closing
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener

from inspect_jma import ATOM, inspect_document, municipal_history

BASE = "https://www.data.jma.go.jp/developer/xml"
FEEDS = {"weather": f"{BASE}/feed/extra.xml", "volcano": f"{BASE}/feed/eqvol.xml"}
LONG_FEEDS = {"weather": f"{BASE}/feed/extra_l.xml", "volcano": f"{BASE}/feed/eqvol_l.xml"}
HAZARD_TITLES = {
    "weather": (
        "気象警報・注意報（Ｒ０６）（大雨）",
        "気象警報・注意報（Ｒ０６）（土砂）",
        "台風の暴風域に入る確率",
    ),
    "volcano": ("噴火警報・予報",),
}
BACKFILL_SECONDS = 3600
REPORT_URL = re.compile(re.escape(BASE) + r"/data/[A-Za-z0-9_-]+\.xml")
POLL_SECONDS = 60
MAX_BYTES = 8 * 1024 * 1024


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def fetch(url, modified=None):
    headers = {"If-Modified-Since": modified} if modified else {}
    try:
        with build_opener(NoRedirect()).open(
            Request(url, headers=headers), timeout=15
        ) as response:
            data = response.read(MAX_BYTES + 1)
            if len(data) > MAX_BYTES:
                raise ValueError("XML exceeds archive input limit")
            return data, response.headers.get("Last-Modified")
    except HTTPError as exc:
        if exc.code == 304 and modified:
            exc.close()
            return None, modified
        exc.close()
        raise


def open_archive(path):
    db = sqlite3.connect(path, timeout=30)
    db.executescript("""
        CREATE TABLE IF NOT EXISTS feeds (
            feed TEXT NOT NULL, title TEXT NOT NULL, modified TEXT,
            PRIMARY KEY (feed, title)
        );
        CREATE TABLE IF NOT EXISTS entries (
            feed TEXT NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL,
            attempted REAL NOT NULL DEFAULT 0, PRIMARY KEY (feed, title, url)
        );
        CREATE TABLE IF NOT EXISTS fast_entries (
            feed TEXT NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL,
            PRIMARY KEY (feed, title, url)
        );
        CREATE TABLE IF NOT EXISTS reports (url TEXT PRIMARY KEY, body BLOB NOT NULL);
    """)
    return db


def remember_feed(db, feed, titles, url, request):
    # A pre-snapshot archive uses the short feed name for its fast validator.
    # Keying by URL forces one full fast refresh before a 304 can reuse the snapshot.
    fast = url == FEEDS[feed]
    # Serialize refreshes so an older feed cannot overwrite a newer validator.
    errors = []
    with db:
        db.execute("BEGIN IMMEDIATE")
        prior = dict(db.execute("SELECT title, modified FROM feeds WHERE feed=?", (url,)))
        # A newly selected title must see the feed even if another title saw this version.
        validators = {prior.get(title) for title in titles}
        validator = validators.pop() if len(validators) == 1 else None
        body, modified = request(url, validator)
        if body is None:
            if not validator:
                raise ValueError("Received no Atom feed for a new or changed selection")
            return errors
        root = ET.fromstring(body)
        if root.tag != ATOM + "feed":
            raise ValueError("Expected a JMA Atom feed")
        if fast:
            db.executemany("DELETE FROM feeds WHERE feed=? AND title=?",
                           ((feed, title) for title in titles))
            db.executemany("DELETE FROM fast_entries WHERE feed=? AND title=?",
                           ((feed, title) for title in titles))
        for entry in root.findall(ATOM + "entry"):
            title = entry.findtext(ATOM + "title")
            if title not in titles:
                continue
            links = [
                node.get("href", "")
                for node in entry.findall(ATOM + "link")
                if node.get("type") == "application/xml"
            ]
            if len(links) != 1 or not REPORT_URL.fullmatch(links[0]):
                errors.append(
                    {
                        "url": url,
                        "message": "Skipped selected entry without one official report URL",
                    }
                )
                continue
            if fast:
                db.execute("INSERT OR IGNORE INTO fast_entries(feed,title,url) VALUES(?,?,?)",
                           (feed, title, links[0]))
            db.execute(
                "INSERT OR IGNORE INTO entries(feed,title,url) VALUES(?,?,?)",
                (feed, title, links[0]),
            )
        db.executemany(
            "INSERT OR REPLACE INTO feeds VALUES(?,?,?)",
            ((url, title, modified) for title in titles),
        )
    return errors


def capture(db, feed, title, limit=1, request=fetch, *, backfill=False):
    titles = frozenset([title] if isinstance(title, str) else title)
    if not titles or not all(isinstance(item, str) and item.strip() for item in titles):
        raise ValueError("Provide at least one nonempty Atom entry title")
    errors, saved = [], []
    feed_urls = [FEEDS[feed]]
    if backfill:
        feed_urls.append(LONG_FEEDS[feed])
    for url in feed_urls:
        try:
            errors.extend(remember_feed(db, feed, titles, url, request))
        except (OSError, HTTPException, ValueError, ET.ParseError) as exc:
            errors.append({"url": url, "message": str(exc)})

    placeholders = ",".join("?" for _ in titles)
    selection = f"feed=? AND title IN ({placeholders})"
    pending = f"""WHERE {selection} AND NOT EXISTS
                 (SELECT 1 FROM reports r WHERE r.url=e.url)"""
    params = (feed, *titles)
    urls = db.execute(
        f"""SELECT e.url FROM entries e LEFT JOIN fast_entries f USING(feed,title,url)
            {pending} GROUP BY e.url
            ORDER BY MAX(e.attempted),
                     CASE WHEN MAX(e.attempted)=0 THEN MAX(f.url IS NOT NULL) ELSE 0 END DESC,
                     MIN(e.rowid) LIMIT ?""",
        (*params, limit),
    ).fetchall()
    for (url,) in urls:
        with db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute("SELECT 1 FROM reports WHERE url=?", (url,)).fetchone():
                continue
            try:
                body, _ = request(url)
                if (
                    body is None
                    or inspect_document(ET.fromstring(body))["kind"] != "report"
                ):
                    raise ValueError("Expected a JMA report")
            except (OSError, HTTPException, ValueError, ET.ParseError) as exc:
                errors.append({"url": url, "message": str(exc)})
                db.execute(
                    f"UPDATE entries SET attempted=? WHERE {selection} AND url=?",
                    (time.time(), *params, url),
                )
                continue
            db.execute("INSERT INTO reports VALUES(?,?)", (url, body))
            saved.append(url)
    remaining = db.execute("SELECT count(DISTINCT e.url) FROM entries e " + pending, params).fetchone()[0]
    return {"saved": saved, "pending": remaining, "errors": errors}


def run_capture(db, feed, title, limit, watch, *, backfill=False):
    return run_captures(db, {feed: title}, limit, watch, backfill=backfill)


def run_captures(db, selections, limit, watch, *, backfill=False):
    multiple_feeds = len(selections) > 1
    next_poll, next_backfill = {}, {}
    while True:
        failed = False
        for feed, titles in selections.items():
            if feed in next_poll:
                delay = next_poll[feed] - time.monotonic()
                if delay > 0:
                    time.sleep(delay)
            started = time.monotonic()
            next_poll[feed] = started + POLL_SECONDS
            include_history = backfill and (feed not in next_backfill or started >= next_backfill[feed])
            try:
                result = capture(db, feed, titles, limit, backfill=include_history)
                if include_history:
                    next_backfill[feed] = started + BACKFILL_SECONDS
            except sqlite3.OperationalError as exc:
                # Older Python versions only expose the SQLite error text.
                code = getattr(exc, "sqlite_errorcode", None)
                if code is None:
                    busy = str(exc) == "database is locked"
                else:
                    busy = (code & 0xff) == sqlite3.SQLITE_BUSY
                if not busy or not (watch or multiple_feeds):
                    raise
                # Earlier transactions in this poll may already have committed.
                result = {"saved": None, "pending": None, "errors": [{"message": str(exc)}]}
            if multiple_feeds:
                result = {"feed": feed, **result}
            print(json.dumps(result, ensure_ascii=False), flush=True)
            if result["errors"]:
                failed = True
        if not watch:
            return int(failed)


def archived_municipal_history(db, title, area_code):
    # Report bodies are immutable. Snapshot only their URLs so capture can commit during replay.
    urls = [url for (url,) in db.execute(
        """SELECT r.url FROM entries e LEFT JOIN reports r ON e.url=r.url
           WHERE e.feed='weather' AND e.title=?""", (title,)
    )]

    def documents():
        for url in urls:
            if url is not None:
                body, = db.execute("SELECT body FROM reports WHERE url=?", (url,)).fetchone()
                yield url, body

    result = municipal_history(documents(), area_code)
    result["pendingDownloads"] = urls.count(None)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    capture_options = argparse.ArgumentParser(add_help=False)
    capture_options.add_argument("database")
    capture_options.add_argument("--watch", action="store_true", help="repeat each feed at most once per minute")
    capture_options.add_argument(
        "--backfill", action="store_true", help="also check each long-term feed (hourly in watch mode)"
    )
    capture_options.add_argument("--limit", type=int, default=1, choices=range(1, 21),
                                 metavar="1..20", help="maximum report downloads per feed per poll (default 1)")
    poll = commands.add_parser("capture", parents=[capture_options], help="refresh a feed and archive selected reports")
    poll.add_argument("feed", choices=FEEDS)
    poll.add_argument("title", nargs="+", help="one or more exact Atom entry titles from inspect_jma.py")
    commands.add_parser("capture-hazards", parents=[capture_options],
                        help="collect heavy rain, landslide, typhoon and volcanic reports into one archive")
    read = commands.add_parser(
        "read", help="write previously saved report bytes to stdout"
    )
    read.add_argument("database")
    read.add_argument("url")
    ls = commands.add_parser(
        "list", help="list saved report URLs for an exact feed and title"
    )
    ls.add_argument("database")
    ls.add_argument("feed", choices=FEEDS)
    ls.add_argument("title")
    history = commands.add_parser("municipal-history", help="replay an area’s warnings in archived weather reports")
    history.add_argument("database")
    history.add_argument("title", help="exact Atom entry title")
    history.add_argument("area_code", help="seven-digit municipal area code")
    args = parser.parse_args()
    if args.command in ("read", "list", "municipal-history"):
        with closing(
            sqlite3.connect(
                Path(args.database).resolve().as_uri() + "?mode=ro", uri=True
            )
        ) as db:
            if args.command == "municipal-history":
                result = archived_municipal_history(db, args.title, args.area_code)
                print(json.dumps(result, ensure_ascii=False, indent=2))
                return 0
            if args.command == "list":
                for (url,) in db.execute(
                    """SELECT e.url FROM entries e JOIN reports r ON e.url=r.url
                                           WHERE e.feed=? AND e.title=? ORDER BY e.rowid""",
                    (args.feed, args.title),
                ):
                    print(url)
                return 0
            row = db.execute(
                "SELECT body FROM reports WHERE url=?", (args.url,)
            ).fetchone()
        if row is None:
            parser.exit(1, "Report not found in archive\n")
        sys.stdout.buffer.write(row[0])
        return 0
    with closing(open_archive(args.database)) as db:
        if args.command == "capture-hazards":
            return run_captures(db, HAZARD_TITLES, args.limit, args.watch, backfill=args.backfill)
        return run_capture(db, args.feed, args.title, args.limit, args.watch, backfill=args.backfill)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
    except (OSError, ValueError, sqlite3.Error) as exc:
        sys.exit(str(exc))
