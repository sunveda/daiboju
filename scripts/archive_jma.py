"""Capture official JMA reports for local replay. No connection to alert delivery."""

import argparse
from bisect import bisect_left, bisect_right
from collections import Counter
import hashlib
import json
import math
import os
import re
import sqlite3
import sys
import time
import xml.etree.ElementTree as ET
from contextlib import closing
from datetime import date, datetime, timedelta, timezone
from http.client import HTTPException
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event, Thread
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener

from build_jma_rain_drill import PRODUCTS, project_histories
from build_jma_typhoon_drill import (TITLE as WIND_TITLE, forecast_areas, forecast_history, forecast_selection,
                                    validate_change_filter)
from build_jma_volcano_drill import (
    PRODUCT as VOLCANO_TITLE, municipal_volcano_history, volcano_codes, volcano_history,
)
from jma_download_plan import comparison_report, render_comparison, render_plan
from jma_exercise_timelines import group_timelines
from jma_weather_flashes import PRODUCTS as FLASH_PRODUCTS, weather_flash_history
from inspect_jma import ATOM, inspect_document, municipal_date_options, municipal_history, parse_xml

BASE = "https://www.data.jma.go.jp/developer/xml"
FEEDS = {"weather": f"{BASE}/feed/extra.xml", "volcano": f"{BASE}/feed/eqvol.xml"}
LONG_FEEDS = {"weather": f"{BASE}/feed/extra_l.xml", "volcano": f"{BASE}/feed/eqvol_l.xml"}
HAZARD_TITLES = {
    "weather": (PRODUCTS["rain"][0], PRODUCTS["landslide"][0], WIND_TITLE),
    "volcano": (VOLCANO_TITLE,),
}
BACKFILL_SECONDS = 3600
REPORT_URL = re.compile(re.escape(BASE) + r"/data/[A-Za-z0-9_-]+\.xml")
POLL_SECONDS = 60
MAX_BYTES = 8 * 1024 * 1024
SQLITE_SIDECARS = ("-wal", "-shm", "-journal")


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
        CREATE TABLE IF NOT EXISTS reports (url TEXT PRIMARY KEY, body BLOB NOT NULL);
    """)
    return db


def remember_feed(db, feed, titles, url, request):
    # Keep the existing high-frequency validator keys when reopening older archives.
    validator_key = feed if url == FEEDS[feed] else url
    # Serialize refreshes so an older feed cannot overwrite a newer validator.
    errors = []
    with db:
        db.execute("BEGIN IMMEDIATE")
        prior = dict(db.execute("SELECT title, modified FROM feeds WHERE feed=?", (validator_key,)))
        # A newly selected title must see the feed even if another title saw this version.
        validators = {prior.get(title) for title in titles}
        validator = validators.pop() if len(validators) == 1 else None
        body, modified = request(url, validator)
        if body is None:
            if not validator:
                raise ValueError("Received no Atom feed for a new or changed selection")
            return errors
        root = parse_xml(body)
        if root.tag != ATOM + "feed":
            raise ValueError("Expected a JMA Atom feed")
        incomplete = set()
        for entry in root.findall(ATOM + "entry"):
            labels = entry.findall(ATOM + "title")
            # A missing or mixed-content title cannot be assigned to any
            # product safely. A repair could affect any selected title.
            if not labels or any(len(label) or not (label.text or "").strip() for label in labels):
                incomplete.update(titles)
                errors.append({"url": url, "message": "Skipped entry without a plain Atom title"})
                continue
            selected = titles.intersection(label.text for label in labels)
            if not selected:
                continue
            if len(labels) != 1:
                incomplete.update(selected)
                errors.append({"url": url, "message": "Skipped selected entry with multiple Atom titles"})
                continue
            title = labels[0].text
            links = [
                node.get("href", "")
                for node in entry.findall(ATOM + "link")
                if node.get("type") == "application/xml"
            ]
            if len(links) != 1 or not REPORT_URL.fullmatch(links[0]):
                # A conditional request could hide a repaired link with the same Last-Modified.
                incomplete.add(title)
                errors.append(
                    {
                        "url": url,
                        "message": "Skipped selected entry without one official report URL",
                    }
                )
                continue
            db.execute(
                "INSERT OR IGNORE INTO entries(feed,title,url) VALUES(?,?,?)",
                (feed, title, links[0]),
            )
        db.executemany(
            "INSERT OR REPLACE INTO feeds VALUES(?,?,?)",
            ((validator_key, title, None if title in incomplete else modified) for title in titles),
        )
    return errors


def selected_products(titles):
    placeholders = ",".join("?" for _ in titles)
    return f"feed=? AND title IN ({placeholders})"


def pending_entries(titles, exclude=()):
    skipped = " AND e.url NOT IN (" + ",".join("?" for _ in exclude) + ")" if exclude else ""
    return f"""FROM entries e WHERE {selected_products(titles)} AND NOT EXISTS
               (SELECT 1 FROM reports r WHERE r.url=e.url){skipped}"""


def grouped_pending(titles, exclude=()):
    return ("SELECT e.url, NULLIF(MAX(attempted), 0) AS last_attempt, MIN(e.rowid) AS discovered "
            + pending_entries(titles, exclude) + " GROUP BY e.url")


def next_downloads(db, feed, titles, limit, *, retries_only=False, reserve_retry=False,
                   min_retry_age=None, now=None, exclude=()):
    if min_retry_age is not None and (not retries_only or min_retry_age <= 0):
        raise ValueError("A minimum retry age requires a positive interval and a retry-only batch")
    grouped = grouped_pending(titles, exclude)
    params = [feed, *titles, *exclude]
    if reserve_retry:
        if retries_only or limit < 2:
            raise ValueError("A reserved retry needs a mixed batch of at least two reports")
        # Rank distinct URLs within each pool in the same SQLite snapshot.
        # Only displace the final new report when an older failure is waiting.
        return db.execute(f"""
            WITH queue AS ({grouped}), ranked AS (
                SELECT *, ROW_NUMBER() OVER (
                    PARTITION BY last_attempt IS NULL ORDER BY last_attempt, discovered
                ) AS position FROM queue
            )
            SELECT url, last_attempt FROM ranked
            ORDER BY CASE WHEN last_attempt IS NULL AND position < ? THEN 0
                          WHEN last_attempt IS NOT NULL AND position = 1 THEN 1
                          ELSE 2 END, last_attempt, discovered
            LIMIT ?
        """, (*params, limit, limit)).fetchall()
    retry_filter = " WHERE last_attempt > 0" if retries_only else ""
    if min_retry_age is not None:
        # Filter after grouping. A more recent attempt under another selected title counts.
        retry_filter += " AND last_attempt <= ?"
        params.append((time.time() if now is None else now) - min_retry_age)
    return db.execute(
        f"SELECT url, last_attempt FROM ({grouped})" + retry_filter
        + " ORDER BY last_attempt, discovered LIMIT ?",
        (*params, limit),
    ).fetchall()


def preview_rows(db, args, feed, titles, queue):
    rows = [{"url": url, "lastAttemptUnix": attempt} for url, attempt in queue]
    if args.retry_times:
        for row in rows:
            row["lastAttemptJst"] = retry_time_jst(row["lastAttemptUnix"])
    if not rows or not args.show_products:
        return rows
    # Only expand the selected URLs after ranking. A shared report still
    # occupies one download slot even when several products need it.
    products = {row["url"]: [] for row in rows}
    placeholders = ",".join("?" for _ in products)
    entries = db.execute(f"""
        SELECT feed, title, url, attempted FROM entries
        WHERE {selected_products(titles)} AND url IN ({placeholders})
        ORDER BY rowid
    """, (feed, *titles, *products))
    for entry in entries:
        validate_collector_row("entries", entry)
        _, title, url, attempted = entry
        item = {"title": title, "lastAttemptUnix": attempted or None}
        if args.retry_times:
            item["lastAttemptJst"] = retry_time_jst(attempted or None)
        products[url].append(item)
    for row in rows:
        row["products"] = products[row["url"]]
    return rows


def pending_backlog(db, feed, titles, selected, previous=()):
    # A URL may cover multiple products or be saved by the other feed. Count
    # once per product and once per feed, including work beyond the batch limit.
    placeholders = ",".join("?" for _ in selected)
    remaining = f"e.url NOT IN ({placeholders})" if selected else "1"
    rows = db.execute(f"""
        WITH pending AS (
            SELECT e.title, e.url, {remaining} AS remains {pending_entries(titles, previous)}
        )
        SELECT title, COUNT(DISTINCT url), COUNT(DISTINCT CASE WHEN remains THEN url END)
        FROM pending GROUP BY title
        UNION ALL
        SELECT NULL, COUNT(DISTINCT url), COUNT(DISTINCT CASE WHEN remains THEN url END)
        FROM pending
    """, (*selected, feed, *titles, *previous))
    counts = {title: {"pending": current, "remainingIfSaved": after} for title, current, after in rows}
    empty = {"pending": 0, "remainingIfSaved": 0}
    return {**counts[None], "products": [{"title": title, **counts.get(title, empty)} for title in titles]}


def hazard_total(db, selected, previous):
    # Group across feed boundaries too. An unselected URL can still occur in
    # both queues, so counting the displayed batches alone is insufficient.
    queries, params = [], []
    for feed, titles in HAZARD_TITLES.items():
        queries.append("SELECT e.url, e.feed " + pending_entries(titles, previous))
        params.extend((feed, *titles, *previous))
    pending, shared = db.execute(f"""
        WITH pending AS ({" UNION ALL ".join(queries)}),
             urls AS (SELECT url, COUNT(DISTINCT feed) AS feeds FROM pending GROUP BY url)
        SELECT COUNT(*), COUNT(CASE WHEN feeds > 1 THEN 1 END) FROM urls
    """, params).fetchone()
    planned = len(set(selected))
    return {"pending": pending, "sharedAcrossFeeds": shared,
            "selected": planned, "remainingIfSaved": pending - planned}


def validate_preview_times(db, feed, titles):
    # Check each outstanding entry before MAX combines titles for a shared URL.
    # Only return numeric values to Python, even if a damaged row contains text.
    invalid, latest = db.execute(f"""
        SELECT COUNT(CASE WHEN typeof(e.attempted) NOT IN ('integer', 'real') OR e.attempted < 0
                          THEN 1 END),
               MAX(CASE WHEN typeof(e.attempted) IN ('integer', 'real') THEN e.attempted END)
        {pending_entries(titles)}
    """, (feed, *titles)).fetchone()
    if invalid:
        raise ValueError("Invalid retry timestamp in the local archive")
    # Nonnegative Unix seconds are representable if the largest is valid in JST.
    if latest is not None:
        retry_time_jst(latest)


def preview_hazards(db, args):
    # One read-only snapshot, with no discoveries or failures between rounds.
    db.execute("BEGIN")
    for feed, titles in HAZARD_TITLES.items():
        validate_preview_times(db, feed, titles)
    if args.compare_retries:
        return (project_hazards(db, args, reserve_retry=False),
                project_hazards(db, args, reserve_retry=True))
    rounds = project_hazards(db, args, reserve_retry=args.reserve_retry)
    return {"rounds": rounds} if args.rounds else rounds[0]


def selection_timing(db, new_first, reserved):
    """Partition the starting queues by selection round, regardless of which feed gets a URL."""
    def by_round(plan):
        return {row["url"]: number for number, step in enumerate(plan, 1)
                for feed in step["feeds"] for row in feed["batch"]}

    new, retry = by_round(new_first), by_round(reserved)
    selected = new.keys() | retry.keys()

    def counts(urls, pending):
        both = urls & new.keys() & retry.keys()
        return {
            "newEarlier": sum(new[url] < retry[url] for url in both),
            "reserveEarlier": sum(retry[url] < new[url] for url in both),
            "same": sum(new[url] == retry[url] for url in both),
            "newOnly": len(urls - retry.keys()),
            "reserveOnly": len(urls - new.keys()),
            "neither": pending - len(urls),
        }

    first = new_first[0]
    total = counts(selected, first["total"]["pending"])
    attempted = set()
    products = {}
    by_feed = {feed["feed"]: set() for feed in first["feeds"]}
    if selected:
        # A batch lists only its own feed. Recover all product memberships for
        # the selected URLs from the same snapshot, including the other feed.
        slots = ",".join("?" for _ in selected)
        for feed in first["feeds"]:
            titles = HAZARD_TITLES[feed["feed"]]
            members = {title: set() for title in titles}
            rows = db.execute(f"""
                SELECT title, url, attempted FROM entries WHERE {selected_products(titles)} AND url IN ({slots})
            """, (feed["feed"], *titles, *selected))
            for title, url, timestamp in rows:
                if timestamp > 0:
                    attempted.add(url)
                members[title].add(url)
                by_feed[feed["feed"]].add(url)
            for item in feed["backlog"]["products"]:
                title = item["title"]
                products[title] = counts(members[title], item["pending"])
    # Count shared URLs by original membership, even if a different feed
    # selects them under each policy. Include work beyond the last round.
    weather, volcano = by_feed["weather"], by_feed["volcano"]
    pending = {feed["feed"]: feed["backlog"]["pending"] for feed in first["feeds"]}
    shared = first["total"]["sharedAcrossFeeds"]
    coverage = {
        "weatherOnly": counts(weather - volcano, pending["weather"] - shared),
        "volcanoOnly": counts(volcano - weather, pending["volcano"] - shared),
        "bothFeeds": counts(weather & volcano, shared),
    }
    # A shared URL may be new to the selecting feed but already attempted
    # in another. Include unselected reports without loading the full queue.
    predicates = " OR ".join(f"({selected_products(titles)})" for titles in HAZARD_TITLES.values())
    params = [value for feed, titles in HAZARD_TITLES.items() for value in (feed, *titles)]
    attempted_count, = db.execute(f"""
        SELECT COUNT(DISTINCT e.url) FROM entries e
        WHERE ({predicates}) AND e.attempted > 0
          AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.url=e.url)
    """, params).fetchone()
    history = {
        "unattempted": counts(selected - attempted, first["total"]["pending"] - attempted_count),
        "attempted": counts(attempted, attempted_count),
    }
    def remaining_attempts(plan):
        # Each projected URL is saved once, even across different feeds.
        left = attempted_count
        remaining = []
        for step in plan:
            left -= sum(row["url"] in attempted for feed in step["feeds"] for row in feed["batch"])
            remaining.append(left)
        return remaining

    return total, products, coverage, history, remaining_attempts(new_first), remaining_attempts(reserved)


def project_hazards(db, args, *, reserve_retry):
    previous = []
    rounds = []
    for _ in range(args.rounds or 1):
        plan, selected = preview_round(db, args, previous, reserve_retry=reserve_retry)
        if not selected and rounds:
            break
        rounds.append(plan)
        if not selected:
            break
        previous.extend(selected)
    return rounds


def preview_round(db, args, previous, *, reserve_retry):
    # A successful weather download also frees a slot in the volcano batch.
    selected = []
    plans = []
    for feed, titles in HAZARD_TITLES.items():
        queue = next_downloads(db, feed, titles, args.limit,
                               reserve_retry=reserve_retry, exclude=previous + selected)
        plans.append({"feed": feed, "batch": preview_rows(db, args, feed, titles, queue)})
        selected.extend(url for url, _ in queue)
    if args.show_backlog:
        for plan in plans:
            feed = plan["feed"]
            plan["backlog"] = pending_backlog(db, feed, HAZARD_TITLES[feed], selected, previous)
    if args.show_total:
        return {"feeds": plans, "total": hazard_total(db, selected, previous)}, selected
    return plans, selected


def preview_pending(db, args):
    # Keep the optional totals and the selected batch on the same read-only snapshot and clock.
    now = time.time() if args.min_retry_age is not None else None
    db.execute("BEGIN")
    validate_preview_times(db, args.feed, args.title)
    queue = next_downloads(db, args.feed, args.title, args.limit, retries_only=args.retries_only,
                           reserve_retry=args.reserve_retry, min_retry_age=args.min_retry_age, now=now)
    rows = preview_rows(db, args, args.feed, args.title, queue)
    if not args.retry_summary and not args.show_backlog:
        return rows
    plan = {"batch": rows}
    if args.show_backlog:
        titles = list(dict.fromkeys(args.title))
        plan["backlog"] = pending_backlog(db, args.feed, titles, [url for url, _ in queue])
    if not args.retry_summary:
        return plan
    cutoff = now - args.min_retry_age
    untried, ready, waiting, earliest = db.execute(f"""
        WITH queue AS ({grouped_pending(args.title)})
        SELECT COUNT(*) - COUNT(last_attempt),
               COUNT(CASE WHEN last_attempt > 0 AND last_attempt <= ? THEN 1 END),
               COUNT(CASE WHEN last_attempt > ? THEN 1 END),
               MIN(CASE WHEN last_attempt > ? THEN last_attempt END)
        FROM queue
    """, (args.feed, *args.title, cutoff, cutoff, cutoff)).fetchone()
    return {**plan, "ready": ready, "waiting": waiting, "untried": untried,
            "nextReadyInSeconds": math.ceil(earliest - cutoff) if waiting else None}


def capture(db, feed, title, limit=1, request=fetch, *, backfill=False, reserve_retry=False):
    titles = frozenset([title] if isinstance(title, str) else title)
    if not titles or not all(isinstance(item, str) and item.strip() for item in titles):
        raise ValueError("Provide at least one nonempty Atom entry title")
    errors = []
    feed_urls = [FEEDS[feed]]
    if backfill:
        feed_urls.append(LONG_FEEDS[feed])
    for url in feed_urls:
        try:
            errors.extend(remember_feed(db, feed, titles, url, request))
        except (OSError, HTTPException, ValueError, ET.ParseError) as exc:
            errors.append({"url": url, "message": str(exc)})

    result = download_pending(db, feed, titles, limit, request, reserve_retry=reserve_retry)
    result["errors"] = errors + result["errors"]
    return result


def validate_report(body):
    if not isinstance(body, bytes) or not body:
        raise ValueError("Expected JMA report bytes")
    if len(body) > MAX_BYTES:
        raise ValueError("XML exceeds archive input limit")
    kind = inspect_document(parse_xml(body))["kind"]
    if kind != "report":
        raise ValueError("Expected a JMA report")


def require_collector_tables(db):
    tables = {name for (name,) in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
    if not {"feeds", "entries", "reports"}.issubset(tables):
        raise ValueError("Source is not a JMA collector archive")


def backup_archive(db, destination, *, verify=False, expected=None, collector_state=False):
    destination = Path(destination)
    if destination.name.lower().endswith(SQLITE_SIDECARS):
        raise ValueError("Choose a backup name other than a SQLite sidecar")
    if os.path.lexists(destination):
        raise FileExistsError(f"Backup destination already exists: {destination}")
    for suffix in SQLITE_SIDECARS:
        if os.path.lexists(str(destination) + suffix):
            raise FileExistsError(f"Backup destination has a SQLite sidecar: {destination}{suffix}")

    require_collector_tables(db)
    verification = None
    with TemporaryDirectory(dir=destination.parent) as staging:
        snapshot = Path(staging) / "archive.sqlite"
        snapshot.touch(mode=0o600)
        with closing(sqlite3.connect(snapshot)) as target:
            db.backup(target, pages=256)
            # Publish one self-contained file even when the collector uses WAL.
            target.execute("PRAGMA journal_mode=DELETE").fetchone()
            if verify or expected is not None or collector_state:
                verification = verify_reports(
                    target, sha256=True, expected=expected, collector_state=collector_state,
                )
                if verification_failed(verification):
                    return {"published": False, **verification}
        # An exclusive hard link also protects against another backup winning the race.
        os.link(snapshot, destination)
    if verification is not None:
        return {"published": True, **verification}


def validate_collector_row(table, row):
    # Historical feed URLs are validator keys only. Pending downloads from
    # both feeds use the short feed name and an exact, plain Atom title.
    feed, title = row[:2]
    if not isinstance(title, str) or not title.strip() or "\x00" in title:
        raise ValueError("Invalid product title")
    if table == "feeds":
        modified = row[2]
        if feed not in FEEDS and feed not in LONG_FEEDS.values():
            raise ValueError("Unknown feed")
        if modified is not None:
            if not isinstance(modified, str) or any(char in modified for char in "\r\n\x00"):
                raise ValueError("Invalid feed validator")
            # urllib has to send this value back as an HTTP header.
            modified.encode("latin-1")
        return
    url, attempted = row[2:]
    if feed not in FEEDS or not isinstance(url, str) or not REPORT_URL.fullmatch(url):
        raise ValueError("Invalid report location")
    if not isinstance(attempted, (int, float)) or attempted < 0:
        raise ValueError("Invalid retry time")
    if attempted:
        retry_time_jst(attempted)


def collector_checksums(db):
    # Equal retry times are resolved by first discovery (rowid). Preserve the
    # relative order, without tying a logical backup to physical row numbers.
    queries = {
        "feeds": "SELECT feed,title,modified FROM feeds ORDER BY feed,title",
        "entries": "SELECT feed,title,url,attempted FROM entries ORDER BY rowid",
    }
    groups = {}
    for name, query in queries.items():
        digest = hashlib.sha256()
        count = 0
        for row in db.execute(query):
            try:
                validate_collector_row(name, row)
                encoded = json.dumps(row, separators=(",", ":"), allow_nan=False).encode("ascii")
            except (ValueError, TypeError) as exc:
                raise ValueError(f"Invalid collector data in {name}") from exc
            digest.update(encoded + b"\n")
            count += 1
        groups[name] = {"rows": count, "sha256": digest.hexdigest()}
    return groups


def verify_reports(db, *, sha256=False, expected=None, collector_state=False):
    require_collector_tables(db)
    required = {
        "feeds": {"feed", "title", "modified"},
        "entries": {"feed", "title", "url", "attempted"},
        "reports": {"url", "body"},
    }
    for table, columns in required.items():
        fields = db.execute("SELECT name FROM pragma_table_info(?)", (table,))
        available = {name.lower() for (name,) in fields}
        missing = columns - available
        if missing:
            raise ValueError(f"Collector table {table} is missing required columns: {', '.join(sorted(missing))}")
    if expected is not None:
        if collector_state and "collectorState" not in expected:
            raise ValueError("Expected a manifest including collector state")
        collector_state = "collectorState" in expected
    # Capture the queue and saved URL set together. Reports are immutable, so
    # release the snapshot before parsing XML to let the collector append.
    db.execute("SAVEPOINT verify_collector")
    try:
        reports = db.execute("SELECT url, COUNT(*) FROM reports GROUP BY url ORDER BY url").fetchall()
        state = collector_checksums(db) if collector_state else None
    finally:
        db.execute("RELEASE verify_collector")
    sha256 = sha256 or collector_state
    errors = []
    checksums = {}
    for url, count in reports:
        try:
            if not isinstance(url, str) or not REPORT_URL.fullmatch(url):
                raise ValueError("Expected an official JMA report URL")
            if count > 1:
                raise ValueError("Multiple saved reports share this URL")
            row = db.execute(
                "SELECT CASE WHEN typeof(body)='blob' THEN substr(body, 1, ?) END FROM reports WHERE url=?",
                (MAX_BYTES + 1, url),
            ).fetchone()
            body = row[0] if row else None
            validate_report(body)
            if sha256 or expected is not None:
                checksums[url] = hashlib.sha256(body).hexdigest()
        except (ValueError, ET.ParseError) as exc:
            errors.append({"url": url if isinstance(url, str) else None, "message": str(exc)})
    result = {"checked": sum(count for _, count in reports), "errors": errors}
    if expected is not None:
        result["comparison"] = compare_reports(expected["sha256ByUrl"], checksums, errors)
    if state is not None:
        result["collectorState"] = state
        if expected is not None:
            result["comparison"]["collectorChanged"] = [
                name for name, group in state.items() if group != expected["collectorState"][name]
            ]
    if sha256:
        result["sha256ByUrl"] = checksums
    return result


def verification_failed(result):
    return bool(result["errors"]) or any(result.get("comparison", {}).values())


def publish_json_bytes(destination, contents):
    if destination.name.lower().endswith(SQLITE_SIDECARS):
        raise ValueError("Choose a file name other than a SQLite sidecar")
    with TemporaryDirectory(dir=destination.parent) as staging:
        staged = Path(staging) / "export.json"
        staged.touch(mode=0o600)
        staged.write_bytes(contents)
        # As with backup publication, an existing destination always wins.
        os.link(staged, destination)


def unique_json_keys(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate key in JSON file")
    return result


def read_manifest(path):
    with open(path, encoding="utf-8") as source:
        manifest = json.load(source, object_pairs_hook=unique_json_keys)
    if not isinstance(manifest, dict) or manifest.get("errors") != [] or manifest.get("published", True) is not True:
        raise ValueError("Expected a successful verification or published backup manifest")
    matched = {"added": [], "missing": [], "changed": []}
    if "collectorState" in manifest:
        state = manifest["collectorState"]
        if not isinstance(state, dict) or set(state) != {"feeds", "entries"}:
            raise ValueError("Expected both collector state groups")
        for group in state.values():
            if (not isinstance(group, dict) or set(group) != {"rows", "sha256"}
                    or type(group["rows"]) is not int or group["rows"] < 0
                    or not isinstance(group["sha256"], str)
                    or not re.fullmatch(r"[0-9a-f]{64}", group["sha256"])):
                raise ValueError("Invalid collector state group")
        matched["collectorChanged"] = []
    if "comparison" in manifest and manifest["comparison"] != matched:
        raise ValueError("Expected a matching comparison in the checksum manifest")
    hashes = manifest.get("sha256ByUrl")
    if (not isinstance(hashes, dict) or type(manifest.get("checked")) is not int
            or manifest["checked"] != len(hashes)):
        raise ValueError("Checksum manifest must include a SHA-256 digest for every checked report")
    for url, digest in hashes.items():
        if not REPORT_URL.fullmatch(url) or not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
            raise ValueError("Invalid report URL or SHA-256 digest in checksum manifest")
    return manifest


def compare_reports(expected, hashes, errors):
    # A saved report with invalid XML is present. Its validation error explains why it has no digest.
    present = hashes.keys() | {e["url"] for e in errors if isinstance(e["url"], str)}
    return {
        "added": sorted(present - expected.keys()),
        "missing": sorted(expected.keys() - present),
        "changed": sorted(url for url in hashes.keys() & expected.keys() if hashes[url] != expected[url]),
    }


def download_pending(db, feed, titles, limit, request, *, retries_only=False, reserve_retry=False,
                     min_retry_age=None):
    errors, saved = [], []
    params = (feed, *titles)
    batch = next_downloads(db, feed, titles, limit, retries_only=retries_only,
                           reserve_retry=reserve_retry, min_retry_age=min_retry_age)
    for url, last_attempt in batch:
        with db:
            db.execute("BEGIN IMMEDIATE")
            # A different collector can finish this attempt after we select the batch.
            eligible = db.execute(
                "SELECT 1 " + pending_entries(titles)
                + " AND e.url=? GROUP BY e.url HAVING MAX(attempted)=?",
                (*params, url, last_attempt if last_attempt is not None else 0),
            ).fetchone()
            if eligible is None:
                continue
            try:
                if not REPORT_URL.fullmatch(url):
                    raise ValueError("Expected an official JMA report URL")
                body, _ = request(url)
                validate_report(body)
            except (OSError, HTTPException, ValueError, ET.ParseError) as exc:
                errors.append({"url": url, "message": str(exc)})
                db.execute(
                    f"UPDATE entries SET attempted=? WHERE {selected_products(titles)} AND url=?",
                    (time.time(), *params, url),
                )
                continue
            db.execute("INSERT INTO reports VALUES(?,?)", (url, body))
            saved.append(url)
    remaining = db.execute("SELECT count(DISTINCT e.url) " + pending_entries(titles), params).fetchone()[0]
    return {"saved": saved, "pending": remaining, "errors": errors}


def run_capture(db, feed, title, limit, watch, *, backfill=False, stop_event=None, reserve_retry=False,
                show_backlog=False):
    return run_captures(db, {feed: title}, limit, watch, backfill=backfill,
                        stop_event=stop_event, reserve_retry=reserve_retry, show_backlog=show_backlog)


def captured_backlog(db, feed, titles):
    """Read feed and product counts together after this feed's download attempts."""
    # A title can be added to a URL after another title already had a failed
    # attempt. Count the retry once across the feed and only on attempted rows
    # within each product. Never include a URL already saved through another feed.
    rows = db.execute(f"""
        WITH pending AS (
            SELECT e.title, e.url,
                   CASE WHEN typeof(e.attempted) IN ('integer', 'real') AND e.attempted > 0
                        THEN e.attempted END AS retry
            {pending_entries(titles)}
        ), by_url AS (
            SELECT url, MAX(retry) AS retry FROM pending GROUP BY url
        )
        SELECT title, COUNT(*), COUNT(retry), MIN(retry) FROM pending GROUP BY title
        UNION ALL SELECT NULL, COUNT(*), COUNT(retry), MIN(retry) FROM by_url
    """, (feed, *titles))
    counts = {title: {"pending": pending, "retryPending": retries,
                      "oldestRetryAttemptJst": history_retry_time(oldest)}
              for title, pending, retries, oldest in rows}
    empty = {"pending": 0, "retryPending": 0, "oldestRetryAttemptJst": None}
    return {**counts[None], "products": [{"title": title, **counts.get(title, empty)} for title in titles]}


def archive_busy(exc):
    # Older Python versions only expose the SQLite error text.
    code = getattr(exc, "sqlite_errorcode", None)
    return str(exc) == "database is locked" if code is None else (code & 0xff) == sqlite3.SQLITE_BUSY


def add_backlog(db, feed, titles, result):
    selected = [titles] if isinstance(titles, str) else list(dict.fromkeys(titles))
    try:
        backlog = captured_backlog(db, feed, selected)
    except sqlite3.OperationalError as exc:
        if not archive_busy(exc):
            raise
        # The batch has already committed. Preserve its outcome even if the
        # optional snapshot cannot be read.
        result["backlog"] = None
        result["errors"].append({"message": str(exc)})
    else:
        result.update(pending=backlog["pending"], backlog=backlog)


def run_captures(db, selections, limit, watch, *, backfill=False, stop_event=None,
                 reserve_retry=False, show_backlog=False):
    """Share an archive, with an independent clock and download budget per feed."""
    if not selections:
        raise ValueError("Select at least one feed")
    multiple_feeds = len(selections) > 1
    next_poll, next_backfill = {}, {}
    while True:
        failed = False
        for feed, titles in selections.items():
            delay = max(0, next_poll[feed] - time.monotonic()) if feed in next_poll else 0
            # The municipal console expects the first poll after its ready signal.
            if stop_event is not None and next_poll:
                if stop_event.wait(delay):
                    return 0
            elif delay:
                time.sleep(delay)
            started = time.monotonic()
            next_poll[feed] = started + POLL_SECONDS
            include_history = backfill and (feed not in next_backfill or started >= next_backfill[feed])
            result = None
            try:
                result = capture(db, feed, titles, limit, backfill=include_history,
                                 reserve_retry=reserve_retry)
                if include_history:
                    next_backfill[feed] = started + BACKFILL_SECONDS
                if show_backlog:
                    add_backlog(db, feed, titles, result)
            except sqlite3.OperationalError as exc:
                if not archive_busy(exc) or not (watch or multiple_feeds):
                    raise
                # Earlier transactions in this poll may already have committed.
                if result is None:
                    result = {"saved": None, "pending": None, "errors": []}
                if show_backlog:
                    result["backlog"] = None
                result["errors"].append({"message": str(exc)})
            if multiple_feeds:
                result = {"feed": feed, **result}
            print(json.dumps(result, ensure_ascii=False), flush=True)
            if result["errors"]:
                failed = True
        if not watch:
            return int(failed)


def product_queue_snapshot(db, feed, title):
    # Read saved URLs, counts and the oldest outstanding attempt together.
    # Immutable report bodies can then be read lazily while capture continues.
    urls = []
    pending = retries = 0
    oldest = None
    for url, attempted in db.execute(
        """SELECT r.url, e.attempted FROM entries e LEFT JOIN reports r ON e.url=r.url
           WHERE e.feed=? AND e.title=? ORDER BY e.url""", (feed, title)
    ):
        if url is None:
            pending += 1
            if isinstance(attempted, (int, float)) and attempted > 0:
                retries += 1
                if oldest is None or attempted < oldest:
                    oldest = attempted
        else:
            urls.append(url)

    def documents():
        for url in urls:
            body, = db.execute("SELECT body FROM reports WHERE url=?", (url,)).fetchone()
            yield url, body

    return documents(), pending, retries, oldest


def weather_queue_snapshot(db, title):
    return product_queue_snapshot(db, "weather", title)


def weather_snapshot(db, title):
    documents, pending, _, _ = weather_queue_snapshot(db, title)
    return documents, pending


def history_retry_time(timestamp):
    """Keep saved bulletins readable even when a pending download has a bad timestamp."""
    try:
        return retry_time_jst(timestamp)
    except ValueError:
        return None


def retry_time_jst(timestamp):
    if timestamp is None:
        return None
    try:
        return datetime.fromtimestamp(timestamp, timezone(timedelta(hours=9))).isoformat(timespec="milliseconds")
    except (OSError, OverflowError, TypeError, ValueError) as exc:
        raise ValueError("Invalid retry timestamp in the local archive") from exc


def archive_inventory(db, *, feed_versions=False, retry_times=False):
    # Backfill validators use a feed URL while current-feed validators use the short name.
    feed_keys = [(feed, LONG_FEEDS[feed]) for feed in FEEDS]
    placeholders = ", ".join("(?, ?)" for _ in feed_keys)
    # Validate per product in the same snapshot as the counts. A later attempt on
    # another title can hide a damaged row in the archive-wide MAX by URL.
    retry = "saved_url IS NULL AND typeof(attempted) IN ('integer', 'real') AND attempted > 0"
    counts = f"""count(DISTINCT saved_url),
                count(DISTINCT CASE WHEN saved_url IS NULL THEN url END),
                count(DISTINCT CASE WHEN {retry} THEN url END),
                count(CASE WHEN url IS NOT NULL AND saved_url IS NULL AND
                           (typeof(attempted) NOT IN ('integer', 'real') OR attempted < 0
                            OR attempted > {sys.float_info.max}) THEN 1 END)"""
    # For shared URLs use the same most recent attempt as the multi-title download queue.
    # Skip grouping by URL for the default inventory, which only needs distinct counts.
    total_source = "inventory"
    if retry_times:
        total_source = "by_url"
        counts += f""",
                MIN(CASE WHEN {retry} THEN attempted END),
                MAX(CASE WHEN {retry} THEN attempted END)"""
    else:
        counts += ", NULL, NULL"
    # One read snapshot for both the per-title and unique archive-wide counts.
    rows = db.execute(f"""
        WITH known_feeds(feed, backfill) AS (VALUES {placeholders}),
        products(feed, title) AS (
            SELECT k.feed, f.title FROM feeds f JOIN known_feeds k ON f.feed IN (k.feed, k.backfill)
            UNION SELECT feed, title FROM entries
        ), inventory AS (
            SELECT p.feed, p.title, e.url, e.attempted, r.url AS saved_url
            FROM products p LEFT JOIN entries e ON e.feed=p.feed AND e.title=p.title
            LEFT JOIN reports r ON r.url=e.url
        ), by_url AS (
            SELECT url, saved_url, MAX(attempted) AS attempted
            FROM inventory GROUP BY url, saved_url
        ), counts_by_product AS (
            SELECT feed, title, {counts} FROM inventory GROUP BY feed, title
            UNION ALL SELECT NULL, NULL, {counts} FROM {total_source}
        )
        SELECT c.*, fast.title, fast.modified, retained.title, retained.modified
        FROM counts_by_product c
        LEFT JOIN known_feeds k ON k.feed=c.feed
        LEFT JOIN feeds fast ON fast.feed=k.feed AND fast.title=c.title
        LEFT JOIN feeds retained ON retained.feed=k.backfill AND retained.title=c.title
        ORDER BY c.feed, c.title
    """, [value for pair in feed_keys for value in pair])
    products = []
    for (feed, title, saved, pending, retries, invalid, oldest, latest,
         fast_title, fast_modified, retained_title, retained_modified) in rows:
        if invalid:
            raise ValueError("Invalid retry timestamp in the local archive")
        summary = {"saved": saved, "pending": pending, "retryPending": retries}
        if retry_times:
            summary["oldestRetryAttemptJst"] = retry_time_jst(oldest)
            summary["latestRetryAttemptJst"] = retry_time_jst(latest)
        if feed is None:
            totals = summary
        else:
            if feed_versions:
                versions = {}
                if fast_title is not None:
                    versions["current"] = fast_modified
                if retained_title is not None:
                    versions["backfill"] = retained_modified
                summary["feedLastModified"] = versions
            products.append({"feed": feed, "title": title, **summary})
    return {"products": products, "totals": totals}


def archived_municipal_history(db, title, area_code, *, issued_from=None, issued_through=None):
    documents, pending = weather_snapshot(db, title)
    result = municipal_history(documents, area_code, issued_from=issued_from, issued_through=issued_through)
    result["pendingDownloads"] = pending
    return result


def reported_change(row):
    """Use only the evidence in one validated bulletin, never its neighbors."""
    if row["status"] == "解除":
        return "cancellation"
    before, after = row["previousLevel"], row["level"]
    if type(before) is not int or type(after) is not int or before == after:
        return None
    return "escalation" if after > before else "downgrade"


def drill_queue(snapshot):
    return {k: snapshot[k] for k in ("pendingDownloads", "retryPending", "oldestRetryAttemptMs")
            if k in snapshot}


def previous_level_mismatch(earlier, current):
    """None means the two explicit levels cannot be compared."""
    if earlier is None:
        return None
    saved, reported = earlier["level"], current["previousLevel"]
    if type(saved) is not int or type(reported) is not int:
        return None
    return saved != reported


def bulletin_instant(row):
    return datetime.fromisoformat(row["issuedAt"].replace("Z", "+00:00"))


def municipal_days(snapshot, hazard, area_code):
    """Summarize one validated drill window without inferring changes between reports."""
    jst = timezone(timedelta(hours=9))
    days = {}
    listed = set()

    def day_for(instant):
        key = instant.astimezone(jst).date().isoformat()
        if key not in days:
            days[key] = {
                "dateJst": key, "bulletinCount": 0,
                "firstPosition": None, "lastPosition": None,
                "reportedChanges": {"escalation": 0, "downgrade": 0, "cancellation": 0},
                "unlistedReports": 0, "omissionTimes": 0, "omissionTimesWithBulletin": 0,
            }
        return days[key]

    for position, row in enumerate(snapshot["bulletins"], 1):
        issued = bulletin_instant(row)
        listed.add(issued)
        day = day_for(issued)
        if not day["bulletinCount"]:
            day["firstPosition"] = position
        day["lastPosition"] = position
        day["bulletinCount"] += 1
        change = reported_change(row)
        if change:
            day["reportedChanges"][change] += 1

    # Omission times are already grouped, but the number of reports can be larger.
    for row in snapshot["omissionTimes"]:
        issued = bulletin_instant(row)
        day = day_for(issued)
        day["unlistedReports"] += row["count"]
        day["omissionTimes"] += 1
        if issued in listed:
            day["omissionTimesWithBulletin"] += 1

    return {"hazard": hazard, "areaCode": area_code, **drill_queue(snapshot),
            "days": [days[key] for key in sorted(days)]}


def trace_municipal_updates(snapshot, *, product_times=None, with_issuance=False):
    """Link only adjacent, validated municipal rows back to a saved issuance."""
    if product_times is None:
        times = sorted(bulletin_instant(row) for row in snapshot["omissionTimes"])
        expected = 0
    else:
        # The full product index includes both endpoints. Any extra report in
        # this closed interval omitted this area because its rows are adjacent.
        times = product_times
        expected = 2
    trace = []
    issuance = previous = None
    for row in snapshot["bulletins"]:
        status = row["status"]
        if status == "発表":
            issuance = row["id"]
            link = "issuance"
        elif status == "発表警報・注意報はなし":
            issuance = None
            link = "no_warning"
        elif issuance is None:
            link = "no_linked_issuance"
        else:
            # An omission tied with either endpoint has no known ordering.
            count = bisect_right(times, bulletin_instant(row)) - bisect_left(times, bulletin_instant(previous))
            mismatch = previous_level_mismatch(previous, row)
            if count > expected:
                link = "area_omitted"
            elif mismatch is None:
                link = "unknown_previous_level"
            elif mismatch:
                link = "previous_level_mismatch"
            else:
                link = "linked"
            if link != "linked":
                issuance = None
        trace.append({"bulletinId": row["id"], "issuanceId": issuance,
                      "link": link, "reportedChange": reported_change(row)})
        if status == "解除":
            issuance = None
        previous = row
    if with_issuance:
        rows = snapshot["bulletins"]
        positions = {row["id"]: i for i, row in enumerate(rows)}
        for index, gap in enumerate(issuance_gaps(trace)):
            step = trace[index]
            step["issuanceEvidence"] = issuance_evidence(rows, positions, index, step["issuanceId"])
            if gap is not None:
                step["issuanceGap"] = gap
    return trace


def find_previous_mismatches(snapshot):
    """Compare explicit levels within each saved timeline without inferring an alert change."""
    groups = []
    scanned = comparable = matched = 0
    for timeline in snapshot["municipalTimelines"]:
        areas = timeline["areas"]
        scanned += len(areas)
        rows = timeline["bulletins"]
        matches = []
        has_pair = False
        for index in range(1, len(rows)):
            earlier, current = rows[index - 1], rows[index]
            mismatch = previous_level_mismatch(earlier, current)
            if mismatch is None:
                continue
            has_pair = True
            if mismatch:
                matches.append({"position": index + 1, "precedingBulletin": earlier, "bulletin": current})
        if has_pair:
            comparable += len(areas)
        if matches:
            matched += len(areas)
            groups.append({"areas": areas, "matches": matches})
    return {"scannedMunicipalities": scanned, "comparableMunicipalities": comparable,
            "matchingMunicipalities": matched, "matchingTimelines": groups, **drill_queue(snapshot)}


def issuance_evidence(rows, positions, index, linked):
    """Resolve the origin within this municipality, including unchanged updates."""
    if linked is None:
        return None
    origin = positions[linked]
    start = rows[origin]
    elapsed = bulletin_instant(rows[index]) - bulletin_instant(start)
    return {"position": origin + 1, "bulletin": start, "elapsedSeconds": elapsed.total_seconds(),
            "interveningBulletins": max(0, index - origin - 1)}


def issuance_gaps(trace):
    """Point unresolved rows to the last boundary or the first broken link after an issuance."""
    gap = None
    for position, step in enumerate(trace, 1):
        if step["issuanceId"] is not None:
            gap = None
        elif step["link"] != "no_linked_issuance" or gap is None:
            reason = "no_initial_issuance" if step["link"] == "no_linked_issuance" else step["link"]
            gap = {"reason": reason, "position": position, "bulletinId": step["bulletinId"]}
        yield gap
        # A cancellation can itself be traced or unresolved. Only later
        # changes are separated from earlier evidence by this cancellation.
        if step["reportedChange"] == "cancellation":
            gap = {"reason": "after_cancellation", "position": position, "bulletinId": step["bulletinId"]}


def comparison_bulletin(row):
    return {k: row[k] for k in ("id", "issuedAt", "status", "level", "previousLevel")}


def check_comparison_file(path, snapshot, hazard, area_code):
    """Find the saved pair by ID. A position in an older window is only a hint."""
    if not path.is_file():
        raise ValueError("Expected a local comparison file")
    with path.open("rb") as source:
        content = source.read(65537)
    if len(content) > 65536:
        raise ValueError("Comparison exceeds 64 KiB")
    try:
        saved = json.loads(content.decode("utf-8"), object_pairs_hook=unique_json_keys)
    except (ValueError, RecursionError):
        raise ValueError("Cannot read the comparison file") from None
    if (not isinstance(saved, dict) or saved.get("kind") != "municipal-drill-comparison"
            or type(saved.get("version")) is not int or saved["version"] != 1
            or type(saved.get("position")) is not int or not 1 <= saved["position"] <= 2**53 - 1
            or not isinstance(saved.get("bulletin"), dict) or not isinstance(saved["bulletin"].get("id"), str)):
        raise ValueError("Expected a version 1 drill comparison")
    if saved.get("hazard") != hazard or saved.get("areaCode") != area_code:
        raise ValueError("Different hazard or municipality")
    rows = snapshot["bulletins"]
    index = next((i for i, row in enumerate(rows) if row["id"] == saved["bulletin"]["id"]), None)
    if index is None:
        raise ValueError("Selected bulletin is absent from this window")
    earlier = rows[index - 1] if index else None
    for key, row in (("bulletin", rows[index]), ("precedingBulletin", earlier)):
        expected = comparison_bulletin(row) if row else None
        actual = saved.get(key)
        # Python considers True == 1 and False == 0. Match field types too.
        if key not in saved or actual != expected or (row and any(
                type(actual[field]) is not type(value) for field, value in expected.items())):
            raise ValueError(f"Different {key} in the current archive")
    mismatch = previous_level_mismatch(earlier, rows[index])
    if "previousLevelMismatch" not in saved or saved["previousLevelMismatch"] is not mismatch:
        raise ValueError("Different previous-level comparison result")
    if set(saved) != {"kind", "version", "hazard", "areaCode", "position",
                     "bulletin", "precedingBulletin", "previousLevelMismatch"}:
        raise ValueError("Unexpected comparison fields")
    return {"match": True, "version": 1, "position": index + 1, "positionChanged": saved["position"] != index + 1}


def municipal_changes(snapshot, hazard, area_code, *, with_issuance=False):
    """Rebuild the local console download, including its JSON field order."""
    rows = snapshot["bulletins"]
    trace = trace_municipal_updates(snapshot, with_issuance=True) if with_issuance else None
    counts = {"escalation": 0, "downgrade": 0, "cancellation": 0}
    changes = []
    for index, row in enumerate(rows):
        kind = reported_change(row)
        if not kind:
            continue
        counts[kind] += 1
        previous = rows[index - 1] if index else None
        change = {
            "position": index + 1, "type": kind,
            "bulletin": comparison_bulletin(row),
            "previousLevelMismatch": previous_level_mismatch(previous, row),
        }
        if trace is not None:
            step = trace[index]
            change["issuanceId"] = step["issuanceId"]
            if step["issuanceId"] is not None:
                change["issuancePosition"] = step["issuanceEvidence"]["position"]
            else:
                gap = step["issuanceGap"]
                change["issuanceGap"] = {k: gap[k] for k in ("position", "bulletinId", "reason")}
        changes.append(change)
    if not changes:
        raise ValueError("No reported changes to download in this drill window")
    return {
        "kind": "municipal-drill-changes", "version": 2 if with_issuance else 1,
        "hazard": hazard, "areaCode": area_code, "savedBulletins": len(rows),
        "counts": counts, "changes": changes,
    }


def check_changes_file(path, snapshot, hazard, area_code, *, with_issuance=False):
    # Match the browser's byte comparison. Never parse or print the supplied file.
    def export(traced):
        report = municipal_changes(snapshot, hazard, area_code, with_issuance=traced)
        data = (json.dumps(report, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
        return data, len(report["changes"])

    expected, count = export(with_issuance)
    if not path.is_file():
        raise ValueError("Expected a local changes file")
    with path.open("rb") as saved:
        actual = saved.read(len(expected) + 1)
        if actual == expected:
            return {"match": True, "version": 2 if with_issuance else 1, "changes": count}
        # Version 2 always adds issuance fields to at least one change. Length
        # can rule an alternative out, but only complete bytes can confirm it.
        if (len(actual) < len(expected) if with_issuance else len(actual) > len(expected)):
            other, _ = export(not with_issuance)
            if len(other) > len(actual):
                actual += saved.read(len(other) + 1 - len(actual))
            if actual == other:
                hint = ("Matches version 1. Remove --with-issuance and check again."
                        if with_issuance else "Matches version 2. Add --with-issuance and check again.")
                raise ValueError("Different from the current changes export. " + hint)
    raise ValueError("Different from the current changes export")


def municipal_sequences(rows, trace):
    """Partition an existing history by its saved issuance or first unresolved boundary."""
    if len(rows) != len(trace):
        raise ValueError("Municipal trace is incomplete")
    sequences = []
    for index, (row, step, gap) in enumerate(zip(rows, trace, issuance_gaps(trace))):
        if row["id"] != step["bulletinId"]:
            raise ValueError("Municipal trace is out of order")
        previous = sequences[-1] if sequences else None
        if (previous is None or previous["issuanceId"] != step["issuanceId"]
                or previous.get("issuanceGap") != gap):
            sequence = {"firstPosition": index + 1, "firstBulletinId": row["id"],
                        "issuanceId": step["issuanceId"],
                        "reportedChanges": {"escalation": 0, "downgrade": 0, "cancellation": 0}}
            if gap is not None:
                sequence["issuanceGap"] = gap
            sequences.append(sequence)
        current = sequences[-1]
        first = current["firstPosition"] - 1
        current.update(lastPosition=index + 1, lastBulletinId=row["id"], bulletinCount=index - first + 1,
                       observedSpanSeconds=(bulletin_instant(row) - bulletin_instant(rows[first])).total_seconds())
        if step["reportedChange"] is not None:
            current["reportedChanges"][step["reportedChange"]] += 1
    return sequences


GAP_REASONS = ("no_initial_issuance", "no_warning", "after_cancellation",
               "area_omitted", "unknown_previous_level", "previous_level_mismatch")


def summarize_gaps(groups):
    """Every timeline represents a disjoint set of municipalities sharing the same matches."""
    summary = {reason: {"municipalities": 0, "escalation": 0, "downgrade": 0, "cancellation": 0}
               for reason in GAP_REASONS}
    for group in groups:
        size = len(group["areas"])
        seen = set()
        for match in group["matches"]:
            reason = match["issuanceGap"]["reason"]
            summary[reason][match["change"]] += size
            if reason not in seen:
                summary[reason]["municipalities"] += size
                seen.add(reason)
    return summary


def find_drill_changes(snapshot, wanted, *, with_previous=False, trace_updates=False, issuance=None,
                       match_from=None, with_issuance=False, issuance_id=None, gap_reason=None, gap_summary=False):
    """Keep the same municipality groups, report identities and product queue snapshot."""
    if gap_summary:
        if gap_reason is not None or issuance_id is not None or issuance not in (None, "unresolved"):
            raise ValueError("Gap summary requires all unresolved reasons")
        issuance = "unresolved"
    if gap_reason is not None:
        if gap_reason not in GAP_REASONS or issuance not in (None, "unresolved") or issuance_id is not None:
            raise ValueError("Expected one unresolved issuance gap reason")
        issuance = "unresolved"
    trace_updates = trace_updates or issuance is not None or with_issuance or issuance_id is not None
    cutoff = (datetime.combine(match_from, datetime.min.time(), timezone(timedelta(hours=9)))
              if match_from is not None else None)
    if trace_updates:
        # Every accepted document has a nonempty municipal group. Index each
        # document once, even when it contributed to several distinct groups.
        sources = {row["id"]: row for group in snapshot["municipalTimelines"] for row in group["bulletins"]}
        times = sorted(map(bulletin_instant, sources.values()))
    groups = []
    scanned = matched = 0
    for timeline in snapshot["municipalTimelines"]:
        areas = timeline["areas"]
        scanned += len(areas)
        changes = []
        rows = timeline["bulletins"]
        if trace_updates:
            trace = trace_municipal_updates(timeline, product_times=times)
        if issuance == "unresolved" or with_issuance:
            gaps = issuance_gaps(trace)
        if with_issuance:
            # A shared XML report can describe different levels in different areas.
            positions = {entry["id"]: i for i, entry in enumerate(rows)}
        for index, row in enumerate(rows):
            # An unchanged update can be the first broken link.
            gap = next(gaps) if issuance == "unresolved" or with_issuance else None
            # Advance the full gap history before narrowing displayed matches.
            if cutoff is not None and bulletin_instant(row) < cutoff:
                continue
            change = reported_change(row)
            if change and wanted in ("any", change):
                match = {"change": change, "bulletin": row}
                if trace_updates:
                    # Filter only after tracing the complete product window. An
                    # unchanged or omitted municipality can break a later link.
                    if issuance_id is not None and trace[index]["issuanceId"] != issuance_id:
                        continue
                    if issuance is not None:
                        state = "unresolved" if trace[index]["issuanceId"] is None else "traced"
                        if state != issuance:
                            continue
                    if gap_reason is not None and (gap is None or gap["reason"] != gap_reason):
                        continue
                    match["updateTrace"] = trace[index]
                    if gap is not None:
                        match["issuanceGap"] = gap
                    if with_issuance:
                        match["issuanceEvidence"] = issuance_evidence(rows, positions, index, trace[index]["issuanceId"])
                if with_previous:
                    earlier = rows[index - 1] if index else None
                    match.update(position=index + 1, precedingBulletin=earlier,
                                 previousLevelMismatch=previous_level_mismatch(earlier, row))
                changes.append(match)
        if changes:
            matched += len(areas)
            groups.append({"areas": areas, "matches": changes})
    return {"change": wanted, **({"matchFromJst": match_from.isoformat()} if match_from else {}),
            **({"gapSummary": summarize_gaps(groups)} if gap_summary else {}),
            **({"gapReason": gap_reason} if gap_reason is not None else {}),
            **({"issuanceFilter": issuance} if issuance is not None else {}),
            **({"issuanceId": issuance_id} if issuance_id is not None else {}),
            "scannedMunicipalities": scanned, "matchingMunicipalities": matched,
            "matchingTimelines": groups, **drill_queue(snapshot)}


def validate_drill_window(area_code, start, end):
    if area_code is not None and not re.fullmatch(r"[0-9]{7}", area_code):
        raise ValueError("Expected a seven-digit JMA municipal area code")
    if end < start:
        raise ValueError("End date precedes start date")


def drill_history(db, hazard, area_code, start, end, *, allow_empty=False, omission_times=False):
    validate_drill_window(area_code, start, end)
    source = weather_queue_snapshot(db, PRODUCTS[hazard][0])
    return project_drill_queue(source, hazard, area_code, start, end,
                               allow_empty=allow_empty, omission_times=omission_times)


def project_drill_queue(source, hazard, area_code, start, end, *, allow_empty, omission_times):
    documents, pending, retries, oldest = source
    queue = {"pendingDownloads": pending, "retryPending": retries}
    # JavaScript dates support up to 100 million days from the Unix epoch.
    if oldest is not None and oldest <= 8_640_000_000_000:
        queue["oldestRetryAttemptMs"] = int(oldest * 1000)
    try:
        if area_code is None:
            histories, _ = project_histories(documents, hazard, (start, end))
            timelines = group_timelines((h["municipality"], h["bulletins"]) for h in histories)
            return {"municipalTimelines": timelines, **queue}
        # Count each saved report, including reports from different sources at one instant.
        omissions = Counter() if omission_times else None
        histories, unlisted = project_histories(documents, hazard, (start, end), area_code,
                                                allow_empty=allow_empty, omissions=omissions)
        history = histories[0] if histories else {"municipality": None, "bulletins": []}
        history["unlistedReports"] = unlisted
        if omissions is not None:
            history["omissionTimes"] = [{"issuedAt": issued.isoformat(), "count": count}
                                        for issued, count in sorted(omissions.items())]
    except (ValueError, ET.ParseError) as exc:
        raise ValueError(f"{exc} ({pending} pending downloads for this product)") from exc
    return {**history, **queue}


def drill_timeline(db, area_code, start, end):
    """Group saved municipal evidence at equal instants without carrying any level forward."""
    validate_drill_window(area_code, start, end)
    if area_code is None:
        raise ValueError("Expected a seven-digit JMA municipal area code")
    # Hold one SQLite snapshot only while reading both URL and queue indexes.
    # Report bodies are immutable. Release the reader before parsing their XML.
    db.execute("SAVEPOINT municipal_indexes")
    try:
        sources = {hazard: weather_queue_snapshot(db, PRODUCTS[hazard][0])
                   for hazard in ("rain", "landslide")}
    finally:
        db.execute("RELEASE municipal_indexes")

    jst = timezone(timedelta(hours=9))
    municipality = None
    products = {}
    timeline = {}
    for hazard, source in sources.items():
        try:
            history = project_drill_queue(source, hazard, area_code, start, end,
                                          allow_empty=True, omission_times=True)
        except ValueError as exc:
            raise ValueError(f"{hazard}: {exc}") from exc
        area = history["municipality"]
        if area is not None:
            if municipality is not None and municipality != area:
                raise ValueError(f"Inconsistent municipality for {area_code} across products")
            municipality = area
        products[hazard] = {
            **drill_queue(history), "bulletinCount": len(history["bulletins"]),
            "unlistedReports": history["unlistedReports"],
        }
        # An omission breaks links only within its own product.
        trace = trace_municipal_updates(history)
        for position, row in enumerate(history["bulletins"], 1):
            step = trace[position - 1]
            instant = bulletin_instant(row).astimezone(jst)
            timeline.setdefault(instant, {})[hazard] = {
                "bulletin": {"position": position, "status": row["status"],
                             "previousLevel": row["previousLevel"], "level": row["level"], **step},
                "unlistedReports": 0,
            }
        for omission in history["omissionTimes"]:
            instant = bulletin_instant(omission).astimezone(jst)
            entry = timeline.setdefault(instant, {}).setdefault(hazard, {"bulletin": None})
            entry["unlistedReports"] = omission["count"]
    return {
        "areaCode": area_code, "municipality": municipality, "products": products,
        "timeline": [{"issuedAt": instant.isoformat(), **timeline[instant]} for instant in sorted(timeline)],
    }


def linked_pair(row):
    """Both products must have their own linked issuance at this exact time."""
    reports = {}
    for hazard in ("rain", "landslide"):
        report = row.get(hazard, {}).get("bulletin")
        if not report or report["issuanceId"] is None:
            return None
        reports[hazard] = report
    return reports


def list_pairs(snapshot, start, end):
    pairs = []
    totals = Counter()
    shared = Counter()
    for row in snapshot["timeline"]:
        for hazard in ("rain", "landslide"):
            report = row.get(hazard, {}).get("bulletin")
            if report and report["issuanceId"] is not None:
                totals[hazard, report["issuanceId"]] += 1
        reports = linked_pair(row)
        if reports:
            # Each trace spans both issuance histories up to this cutoff.
            # Count joint times only once, and only for this exact pair.
            rain = reports["rain"]["issuanceId"]
            slide = reports["landslide"]["issuanceId"]
            shared[rain, slide] += 1
            count = totals["rain", rain] + totals["landslide", slide] - shared[rain, slide]
            pairs.append({"through": row["issuedAt"], "rainPosition": reports["rain"]["position"],
                          "landslidePosition": reports["landslide"]["position"], "issueTimes": count})
    return {"kind": "municipal-drill-pair-list", "version": 1, "drill": True,
            "currentWarningStatus": "unknown", "areaCode": snapshot["areaCode"],
            "start": start.isoformat(), "end": end.isoformat(), "pairs": pairs}


def paired_trace(snapshot, start, end, through):
    """Rebuild a browser download using only the archive and the requested cutoff."""
    rows = snapshot["timeline"]
    stop = next((i for i, row in enumerate(rows) if row["issuedAt"] == through), None)
    if stop is None:
        raise ValueError("Expected an exact saved JST issue time in this window")
    reports = linked_pair(rows[stop])
    if not reports:
        raise ValueError("Both selected reports need a linked issuance")
    origins = {hazard: report["issuanceId"] for hazard, report in reports.items()}

    timeline = []
    for row in rows[:stop + 1]:
        entry = {"issuedAt": row["issuedAt"]}
        for hazard, origin in origins.items():
            report = row.get(hazard, {}).get("bulletin")
            if report and report["issuanceId"] == origin:
                entry[hazard] = row[hazard]
        if len(entry) > 1:
            timeline.append(entry)
    result = {"kind": "municipal-drill-paired-trace", "version": 1, "drill": True,
              "currentWarningStatus": "unknown", "areaCode": snapshot["areaCode"],
              "start": start.isoformat(), "end": end.isoformat(), "through": through, "timeline": timeline}
    return (json.dumps(result, ensure_ascii=False, indent=2) + "\n").encode("utf-8"), len(timeline)


def check_pair_file(path, expected):
    if not path.is_file():
        raise ValueError("Expected a local paired trace file")
    # Match the exact download, including formatting and the final newline.
    with path.open("rb") as source:
        if source.read(len(expected) + 1) != expected:
            raise ValueError("Paired trace does not match this archive, date window and cutoff")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    poll = commands.add_parser("capture", help="refresh a feed and archive selected reports")
    hazards = commands.add_parser("capture-hazards",
                                  help="archive rain, landslide, typhoon and volcanic reports from both feeds")
    for command in (poll, hazards):
        command.add_argument("--watch", action="store_true", help="repeat each feed at most once per minute")
        command.add_argument("--backfill", action="store_true",
                             help="also discover retained reports from each long-term feed (hourly in watch mode)")
    pending = commands.add_parser("pending", help="preview the next queued downloads from the local archive")
    pending_hazards = commands.add_parser("pending-hazards",
                                          help="preview both hazard feeds offline assuming successful downloads")
    pending.add_argument("--show-backlog", action="store_true",
                         help="count all pending URLs for selected titles before and after the projected batch")
    pending_hazards.add_argument("--show-backlog", action="store_true",
                                 help="count pending URLs by feed and product before and after both projected batches")
    pending_hazards.add_argument("--rounds", type=int, choices=range(1, 11), metavar="1..10",
                                 help="preview up to this many successive pairs of successful batches")
    pending_hazards.add_argument("--html", action="store_true",
                                 help="print a standalone HTML summary with counts only instead of JSON")
    pending_hazards.add_argument("--compare-retries", action="store_true",
                                 help="compare retry policies as counts-only JSON or HTML with --limit of at least two")
    pending_hazards.add_argument("--show-total", action="store_true",
                                 help="wrap both feed previews with a distinct download total across all four products")
    download = commands.add_parser("download", help="fetch a batch of queued reports without polling the feed")
    retry = commands.add_parser("retry", help="retry earlier failed downloads from an existing archive")
    pending.add_argument("--retries-only", action="store_true", help="preview only earlier failed downloads")
    pending.add_argument("--retry-summary", action="store_true",
                         help="with --min-retry-age, count ready and waiting retries and show the next wait")
    for command in (poll, hazards, download, retry):
        command.add_argument("--show-backlog", action="store_true",
                             help="report remaining downloads and retries by product after each batch")
    for command in (pending, pending_hazards):
        command.add_argument("--retry-times", action="store_true",
                             help="also show each URL's last attempt in Japan time")
        command.add_argument("--show-products", action="store_true",
                             help="list selected Atom titles and their own retry times under each URL")
    for command in (pending, retry):
        command.add_argument("--min-retry-age", type=int, metavar="SECONDS",
                             help="retry-only batches: skip failures newer than this many seconds")
    for command in (poll, hazards, pending, pending_hazards, download):
        command.add_argument("--reserve-retry", action="store_true",
                             help="reserve one slot for the oldest failure when --limit is at least 2")
    for command in (poll, hazards, pending, pending_hazards, download, retry):
        command.add_argument("database")
        if command not in (hazards, pending_hazards):
            command.add_argument("feed", choices=FEEDS)
            command.add_argument("title", nargs="+", help="one or more exact Atom entry titles from inspect_jma.py")
        command.add_argument("--limit", type=int, default=1, choices=range(1, 21), metavar="1..20",
                             help="maximum reports per feed per batch (default 1)")
    municipal = commands.add_parser("watch-municipal", help="collect one municipal warning product for the drill console")
    municipal.set_defaults(limit=5)
    municipal.add_argument("--reserve-retry", action="store_true",
                           help="reserve one of five slots for the oldest failed download")
    municipal.add_argument("--parent-pipe", action="store_true", help="stop after the owning console closes stdin")
    municipal.add_argument("database")
    municipal.add_argument("hazard", choices=PRODUCTS)
    read = commands.add_parser(
        "read", help="write previously saved report bytes to stdout"
    )
    read.add_argument("database")
    read.add_argument("url")
    backup = commands.add_parser("backup", help="copy a consistent collector snapshot to a new file offline")
    backup.add_argument("--verify", action="store_true", help="validate saved reports before publishing and print their SHA-256 manifest")
    backup.add_argument("--against", type=Path, metavar="MANIFEST", help="only publish a snapshot whose saved reports match a trusted manifest")
    backup.add_argument("database")
    backup.add_argument("destination")
    backup.add_argument("--collector-state", action="store_true",
                        help="verify saved reports, queue order, retry times and feed revisions before publication")
    verify = commands.add_parser("verify", help="check the XML of each saved report offline")
    verify.add_argument("database")
    verify.add_argument("--collector-state", action="store_true",
                        help="include the download queue and feed revisions in the checksum manifest")
    verify.add_argument("--sha256", action="store_true", help="include SHA-256 hashes of valid report bytes by URL")
    verify.add_argument("--write-manifest", type=Path, metavar="NEW_FILE",
                        help="publish a new SHA-256 manifest only if verification succeeds")
    verify.add_argument("--against", type=Path, metavar="MANIFEST", help="compare saved report bytes with a trusted SHA-256 manifest")
    inventory = commands.add_parser("inventory", help="inspect saved and pending downloads for every archived product")
    inventory.add_argument("database")
    inventory.add_argument("--retry-times", action="store_true",
                           help="show the oldest and latest outstanding download attempts in Japan time")
    inventory.add_argument("--feed-versions", action="store_true", help="include the stored HTTP Last-Modified for each observed feed")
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
    municipal_date_options(history)
    for command, description in (
        ("typhoon-history", "inspect typhoon wind forecasts for one area by JST issue date"),
        ("typhoon-areas", "list area codes in validated typhoon forecasts by JST issue date"),
    ):
        wind = commands.add_parser(command, help=description)
        wind.add_argument("database")
        if command == "typhoon-history":
            wind.add_argument("area", help="six-digit forecast area code")
            wind.add_argument("--by-event", action="store_true",
                              help="separate event IDs and publication statuses, retaining archive positions")
            wind.add_argument("--compare-previous", action="store_true",
                              help="compare successive saved issuances with --period-start or --list-periods")
            wind.add_argument("--min-change-points", type=int, metavar="N",
                              help="show only compared windows with a rise or fall of at least N points (1 to 100)")
            window = wind.add_mutually_exclusive_group()
            window.add_argument("--list-periods", action="store_true", help="list three-hour forecast windows for this area")
            window.add_argument("--period-start", help="select one three-hour window by exact ISO start with UTC offset")
        wind.add_argument("start", type=date.fromisoformat)
        wind.add_argument("end", type=date.fromisoformat, nargs="?")
    town = commands.add_parser("volcano-town", help="trace one municipality across archived volcanoes by JST issue date")
    town.add_argument("--compare-previous", action="store_true",
                      help="check reported previous codes against adjacent saved reports for each volcano")
    town.add_argument("database")
    town.add_argument("municipality", help="seven-digit JMA municipality code")
    town.add_argument("start", type=date.fromisoformat)
    town.add_argument("end", type=date.fromisoformat, nargs="?")
    codes = commands.add_parser("volcano-codes", help="find archived volcano codes by JST issue date")
    codes.add_argument("database")
    codes.add_argument("start", type=date.fromisoformat)
    codes.add_argument("end", type=date.fromisoformat, nargs="?")
    volcano = commands.add_parser("volcano-history", help="inspect volcanic reports by volcano code and JST issue date")
    volcano.add_argument("database")
    volcano.add_argument("volcano_code", help="three-digit JMA volcano code")
    volcano.add_argument("start", type=date.fromisoformat)
    volcano.add_argument("end", type=date.fromisoformat, nargs="?")
    combined = commands.add_parser("drill-timeline", help="align saved rain and landslide evidence by JST issue time")
    combined.add_argument("database")
    combined.add_argument("area_code", help="seven-digit JMA municipal area code")
    combined.add_argument("start", type=date.fromisoformat, help="first JST issue date (YYYY-MM-DD)")
    combined.add_argument("end", type=date.fromisoformat, nargs="?", help="last JST issue date (inclusive)")
    pair = combined.add_mutually_exclusive_group()
    pair.add_argument("--list-pairs", action="store_true",
                      help="list JST cutoffs, report positions and issue time counts for paired drill export")
    pair.add_argument("--check-pair", nargs=2, metavar=("THROUGH", "FILE"),
                      help="check the exact paired drill download at a saved JST issue time offline")
    pair.add_argument("--export-pair", nargs=2, metavar=("THROUGH", "FILE"),
                      help="save the complete paired drill at a saved JST issue time to a new file")
    flashes = commands.add_parser("weather-flashes", help="show prefectural weather flashes and legacy record-rain reports")
    flashes.add_argument("database")
    flashes.add_argument("start", type=date.fromisoformat, help="first JST issue date (YYYY-MM-DD)")
    flashes.add_argument("end", type=date.fromisoformat, nargs="?", help="last JST issue date (inclusive)")
    for command, help_text in (
        ("drill-history", "project one archived municipality for a local drill"),
        ("drill-areas", "project all archived municipalities for the local drill area selector"),
    ):
        drill = commands.add_parser(command, help=help_text)
        drill.add_argument("database")
        drill.add_argument("hazard", choices=PRODUCTS)
        drill.add_argument("--with-issuance", action="store_true",
                           help="include the linked municipal issuance and elapsed time, or the trace gap")
        if command == "drill-history":
            drill.add_argument("--trace-updates", action="store_true",
                               help="trace saved updates and cancellations to a municipal issuance, including omission times")
            checks = drill.add_mutually_exclusive_group()
            checks.add_argument("--daily-summary", action="store_true",
                                help="summarize saved municipal bulletins, changes and omissions by JST issue date")
            checks.add_argument("--check-comparison", type=Path, metavar="FILE",
                                help="locate a downloaded bulletin pair in this window and verify its fields")
            checks.add_argument("--check-changes", type=Path, metavar="FILE",
                                help="check a console changes download against this window (add --with-issuance for v2)")
            drill.add_argument("--sequence-summary", action="store_true",
                               help="group the update trace by saved issuance or gap and count reported changes")
            drill.add_argument("--omission-times", action="store_true",
                               help="group saved reports omitting this municipality by issue time in JST")
            drill.add_argument("--allow-empty", action="store_true", help="return an empty timeline while awaiting a matching saved bulletin")
            drill.add_argument("area_code")
        else:
            search = drill.add_mutually_exclusive_group()
            search.add_argument("--find-previous-mismatch", action="store_true",
                                help="compare each reported previous level with the preceding saved numeric level for that area")
            search.add_argument("--find-change", choices=("any", "escalation", "downgrade", "cancellation"),
                               help="list only explicitly reported level changes or cancellations for drill selection")
            drill.add_argument("--trace-updates", action="store_true",
                               help="trace each --find-change match to a saved municipal issuance")
            drill.add_argument("--match-from", type=date.fromisoformat,
                               help="first JST change date to return, retaining earlier reports for context")
            drill.add_argument("--issuance", action="append", choices=("traced", "unresolved"),
                               help="filter changes by saved issuance evidence and include the update trace")
            drill.add_argument("--gap-summary", action="store_true",
                               help="group unresolved changes and municipality counts by issuance gap reason")
            drill.add_argument("--gap-reason", action="append", choices=GAP_REASONS,
                               help="find unresolved changes by the first break in their issuance trace")
            drill.add_argument("--issuance-id", action="append", metavar="ID",
                               help="follow changes traced to one exact saved issuance ID across municipalities")
            drill.add_argument("--with-previous", action="store_true",
                               help="include the preceding saved bulletin and level comparison for each --find-change match")
        drill.add_argument("start", type=date.fromisoformat, help="first JST date (YYYY-MM-DD)")
        drill.add_argument("end", type=date.fromisoformat, nargs="?", help="last JST date (inclusive, defaults to first)")
    args = parser.parse_args()
    if args.command == "typhoon-history" and args.min_change_points is not None:
        try:
            validate_change_filter(args.min_change_points, args.list_periods, args.compare_previous)
        except ValueError as exc:
            parser.error(str(exc))
    if args.command == "typhoon-history" and args.compare_previous and not args.list_periods and args.period_start is None:
        parser.error("--compare-previous requires --period-start or --list-periods")
    if args.command == "drill-areas" and args.issuance:
        if len(args.issuance) != 1:
            parser.error("provide --issuance only once")
        args.issuance = args.issuance[0]
    if args.command == "drill-areas" and args.gap_summary:
        if not args.find_change:
            parser.error("--gap-summary requires --find-change")
        if args.gap_reason or args.issuance_id or args.issuance == "traced":
            parser.error("--gap-summary cannot combine with --gap-reason, --issuance-id or --issuance traced")
    if args.command == "drill-areas" and args.gap_reason:
        if not args.find_change:
            parser.error("--gap-reason requires --find-change")
        if len(args.gap_reason) != 1 or args.issuance_id or args.issuance == "traced":
            parser.error("provide one --gap-reason without --issuance-id or --issuance traced")
    if args.command == "drill-areas" and args.issuance_id:
        if not args.find_change:
            parser.error("--issuance-id requires --find-change")
        if len(args.issuance_id) != 1 or not re.fullmatch(r"[0-9a-f]{64}", args.issuance_id[0]):
            parser.error("provide one --issuance-id with 64 lowercase hexadecimal digits")
        if args.issuance == "unresolved":
            parser.error("--issuance-id cannot select unresolved changes")
    if args.command == "drill-history" and args.daily_summary and (
            args.with_issuance or args.sequence_summary or args.trace_updates or args.omission_times):
        parser.error("--daily-summary accepts only --allow-empty and the archive selection")
    if args.command == "drill-history" and args.check_comparison and (
            args.with_issuance or args.sequence_summary or args.trace_updates or args.omission_times or args.allow_empty):
        parser.error("--check-comparison accepts only the file and archive selection")
    if args.command == "drill-history" and args.check_changes and (
            args.sequence_summary or args.trace_updates or args.omission_times or args.allow_empty):
        parser.error("--check-changes supports only --with-issuance and the archive selection")
    if args.command == "drill-areas" and args.with_issuance and not args.find_change:
        parser.error("--with-issuance requires --find-change")
    if args.command == "drill-areas" and args.with_previous and not args.find_change:
        parser.error("--with-previous requires --find-change")
    if args.command == "drill-areas" and args.match_from is not None:
        if not args.find_change:
            parser.error("--match-from requires --find-change")
        if not args.start <= args.match_from <= (args.end or args.start):
            parser.error("--match-from must be inside the selected JST date range")
    if args.command == "drill-areas" and args.issuance and not args.find_change:
        parser.error("--issuance requires --find-change")
    if args.command == "drill-areas" and args.trace_updates and not args.find_change:
        parser.error("--trace-updates requires --find-change")
    min_retry_age = getattr(args, "min_retry_age", None)
    if args.command == "pending" and args.retry_summary and min_retry_age is None:
        parser.error("--retry-summary requires --retries-only and --min-retry-age")
    if min_retry_age is not None:
        if args.command == "pending" and not args.retries_only:
            parser.error("--min-retry-age requires --retries-only for pending")
        if min_retry_age < 1 or min_retry_age > sys.maxsize:
            parser.error("--min-retry-age requires a positive whole number of seconds within platform limits")
    if args.command == "pending-hazards" and args.compare_retries:
        if args.limit < 2 or args.reserve_retry:
            parser.error("--compare-retries requires --limit of at least 2 without --reserve-retry")
    if args.command == "pending-hazards" and (args.html or args.compare_retries):
        if args.show_products or args.retry_times:
            parser.error("Counts only. Omit --html and --compare-retries for --show-products or --retry-times")
        args.rounds = args.rounds or 1
        args.show_backlog = args.show_total = True
    reserve_retry = getattr(args, "reserve_retry", False)
    if reserve_retry and (args.limit < 2 or getattr(args, "retries_only", False)):
        parser.error("--reserve-retry requires --limit of at least 2 and cannot use --retries-only")
    if args.command in ("retry", "download"):
        with closing(sqlite3.connect(Path(args.database).resolve().as_uri() + "?mode=rw", uri=True, timeout=30)) as db:
            result = download_pending(db, args.feed, args.title, args.limit, fetch,
                                      retries_only=args.command == "retry", reserve_retry=reserve_retry,
                                      min_retry_age=min_retry_age)
            if args.show_backlog:
                add_backlog(db, args.feed, args.title, result)
        print(json.dumps(result, ensure_ascii=False))
        return int(bool(result["errors"]))
    if args.command in ("backup", "verify", "pending", "pending-hazards", "inventory", "read", "list", "municipal-history",
                        "drill-history", "drill-areas", "drill-timeline", "volcano-town", "volcano-codes", "volcano-history", "weather-flashes", "typhoon-history", "typhoon-areas"):
        with closing(
            sqlite3.connect(
                Path(args.database).resolve().as_uri() + "?mode=ro", uri=True
            )
        ) as db:
            if args.command == "backup":
                expected = read_manifest(args.against) if args.against is not None else None
                verified = backup_archive(db, args.destination, verify=args.verify,
                                          expected=expected, collector_state=args.collector_state)
                if verified is not None:
                    print(json.dumps(verified, ensure_ascii=False, indent=2))
                    return int(not verified["published"])
                return 0
            if args.command == "verify":
                expected = read_manifest(args.against) if args.against is not None else None
                include_hashes = args.sha256 or args.collector_state or args.write_manifest is not None
                result = verify_reports(db, sha256=include_hashes, expected=expected,
                                        collector_state=args.collector_state)
                contents = json.dumps(result, ensure_ascii=False, indent=2 if include_hashes or expected is not None else None)
                failed = verification_failed(result)
                if args.write_manifest is not None and not failed:
                    publish_json_bytes(args.write_manifest, (contents + "\n").encode("utf-8"))
                print(contents)
                return int(failed)
            if args.command == "pending-hazards" and (args.html or args.compare_retries):
                names = {PRODUCTS["rain"][0]: "Heavy rain", PRODUCTS["landslide"][0]: "Landslide",
                         WIND_TITLE: "Typhoon wind", VOLCANO_TITLE: "Volcano"}
                plan = preview_hazards(db, args)
                if args.compare_retries:
                    timing = selection_timing(db, *plan)
                    report = comparison_report(*plan, args.limit, names, timing)
                    print(render_comparison(report, names) if args.html else
                          json.dumps(report, indent=2, ensure_ascii=False))
                else:
                    print(render_plan(plan["rounds"], args.limit, args.reserve_retry, names))
                return 0
            if args.command in ("pending", "pending-hazards"):
                preview = preview_hazards if args.command == "pending-hazards" else preview_pending
                labels = args.show_products or args.show_backlog
                print(json.dumps(preview(db, args), indent=2, ensure_ascii=not labels))
                return 0
            if args.command == "inventory":
                report = archive_inventory(db, feed_versions=args.feed_versions, retry_times=args.retry_times)
                print(json.dumps(report, ensure_ascii=False, indent=2))
                return 0
            if args.command in ("volcano-town", "volcano-codes", "volcano-history"):
                docs, pending, retries, oldest = product_queue_snapshot(db, "volcano", VOLCANO_TITLE)
                end = args.end or args.start
                if args.command == "volcano-town":
                    result = municipal_volcano_history(docs, args.municipality, args.start, end,
                                                       compare_previous=args.compare_previous)
                elif args.command == "volcano-codes":
                    result = {"volcanoes": volcano_codes(docs, args.start, end)}
                else:
                    result = {"volcanoCode": args.volcano_code,
                              "reports": volcano_history(docs, args.volcano_code, args.start, end)}
                print(json.dumps({**result, "start": args.start.isoformat(),
                                  "end": end.isoformat(), "pendingDownloads": pending,
                                  "retryPending": retries, "oldestRetryAttemptJst": history_retry_time(oldest)},
                                 ensure_ascii=False, indent=2))
                return 0
            if args.command in ("typhoon-history", "typhoon-areas"):
                docs, pending, retries, oldest = weather_queue_snapshot(db, WIND_TITLE)
                retry_time = history_retry_time(oldest)
                if args.command == "typhoon-areas":
                    result = forecast_areas(docs, args.start, args.end or args.start)
                else:
                    reports = forecast_history(docs, args.area, args.start, args.end or args.start)
                    selection = forecast_selection(reports, list_periods=args.list_periods,
                                                   period_start=args.period_start, by_event=args.by_event,
                                                   compare_previous=args.compare_previous,
                                                   min_change_points=args.min_change_points)
                    result = {"areaCode": args.area, **selection}
                print(json.dumps({**result, "pendingDownloads": pending, "retryPending": retries,
                                  "oldestRetryAttemptJst": retry_time}, ensure_ascii=False))
                return 0
            if args.command == "weather-flashes":
                # Snapshot both products together; release the reader before projecting immutable reports.
                db.execute("BEGIN")
                snapshots = {title: weather_snapshot(db, title) for title in FLASH_PRODUCTS}
                db.commit()
                documents = ((url, title, xml) for title, (saved, _) in snapshots.items() for url, xml in saved)
                reports = weather_flash_history(documents, args.start, args.end or args.start)
                pending = {title: count for title, (_, count) in snapshots.items()}
                print(json.dumps({"reports": reports, "pendingDownloadsByProduct": pending}, ensure_ascii=False, indent=2))
                return 0
            if args.command == "drill-timeline":
                end = args.end or args.start
                result = drill_timeline(db, args.area_code, args.start, end)
                if args.list_pairs:
                    result = list_pairs(result, args.start, end)
                elif args.check_pair or args.export_pair:
                    through, filename = args.check_pair or args.export_pair
                    contents, count = paired_trace(result, args.start, end, through)
                    if args.export_pair:
                        publish_json_bytes(Path(filename), contents)
                    else:
                        check_pair_file(Path(filename), contents)
                    result = {"exported" if args.export_pair else "match": True, "version": 1,
                              "drill": True, "currentWarningStatus": "unknown", "areaCode": args.area_code,
                              "through": through, "issueTimes": count}
                print(json.dumps(result, ensure_ascii=False))
                return 0
            if args.command in ("drill-history", "drill-areas"):
                trace_history = args.command == "drill-history" and (
                    args.trace_updates or args.with_issuance or args.sequence_summary)
                result = drill_history(db, args.hazard, getattr(args, "area_code", None), args.start, args.end or args.start,
                                       allow_empty=getattr(args, "allow_empty", False),
                                       omission_times=args.command == "drill-history" and
                                       (args.omission_times or args.daily_summary or trace_history
                                        or args.check_changes is not None))
                if args.command == "drill-history" and args.daily_summary:
                    print(json.dumps(municipal_days(result, args.hazard, args.area_code)))
                    return 0
                if args.command == "drill-history" and args.check_comparison:
                    checked = check_comparison_file(args.check_comparison, result, args.hazard, args.area_code)
                    print(json.dumps(checked))
                    return 0
                if args.command == "drill-history" and args.check_changes:
                    checked = check_changes_file(args.check_changes, result, args.hazard, args.area_code,
                                                 with_issuance=args.with_issuance)
                    print(json.dumps(checked))
                    return 0
                if trace_history:
                    result["updateTrace"] = trace_municipal_updates(result, with_issuance=args.with_issuance)
                    if args.sequence_summary:
                        result["updateSequences"] = municipal_sequences(result["bulletins"], result["updateTrace"])
                if args.command == "drill-areas" and args.find_change:
                    result = find_drill_changes(result, args.find_change, with_previous=args.with_previous,
                                                trace_updates=args.trace_updates, issuance=args.issuance,
                                                match_from=args.match_from, with_issuance=args.with_issuance,
                                                issuance_id=args.issuance_id[0] if args.issuance_id else None,
                                                gap_reason=args.gap_reason[0] if args.gap_reason else None,
                                                gap_summary=args.gap_summary)
                elif args.command == "drill-areas" and args.find_previous_mismatch:
                    result = find_previous_mismatches(result)
                print(json.dumps(result, ensure_ascii=False))
                return 0
            if args.command == "municipal-history":
                result = archived_municipal_history(db, args.title, args.area_code,
                                                    issued_from=args.issued_from, issued_through=args.issued_through)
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
    if args.command == "watch-municipal":
        if args.database in ("", ":memory:"):
            parser.error("The municipal console needs a named SQLite archive file")
        # Use the same literal filesystem path as the separate read-only projection.
        args.database = Path(args.database).resolve()
    with closing(open_archive(args.database)) as db:
        if args.command == "watch-municipal":
            # The console can begin reading the initialized archive before the network responds.
            print(json.dumps({"ready": True}), flush=True)
            stopped = None
            if args.parent_pipe:
                stopped = Event()
                def until_parent_exits():
                    # The console writes no data. EOF wakes an idle collector after a crash.
                    os.read(sys.stdin.fileno(), 1)
                    stopped.set()
                Thread(target=until_parent_exits, daemon=True).start()
            return run_capture(db, "weather", PRODUCTS[args.hazard][0], args.limit, True,
                               backfill=True, stop_event=stopped, reserve_retry=reserve_retry)
        if args.command == "capture-hazards":
            return run_captures(db, HAZARD_TITLES, args.limit, args.watch,
                                backfill=args.backfill, reserve_retry=reserve_retry,
                                show_backlog=args.show_backlog)
        return run_capture(db, args.feed, args.title, args.limit, args.watch,
                           backfill=args.backfill, reserve_retry=reserve_retry, show_backlog=args.show_backlog)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
    except (OSError, ValueError, sqlite3.Error) as exc:
        sys.exit(str(exc))
