"""Exercise the collector-to-drill path with the archived JMA XML fixtures."""
import hashlib
import json
import re
import sqlite3
import subprocess
import sys
import tempfile
import unittest
import zipfile
from contextlib import closing
from datetime import date
from pathlib import Path
from unittest.mock import patch

from archive_jma import (BASE, FEEDS, GAP_REASONS, capture, check_comparison_file, drill_history, drill_timeline, find_drill_changes, find_previous_mismatches, open_archive,
                         list_pairs, municipal_changes, municipal_days, municipal_sequences, paired_trace, trace_municipal_updates, weather_queue_snapshot)
from build_jma_rain_drill import PRODUCTS

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "test/fixtures/jma"
RAIN = "20261126170037_0_VPWW55_471000.xml"
CODE = "4720900"
DAY = date(2026, 11, 27)


class ArchiveDrillTests(unittest.TestCase):
    def test_history_evidence_preserves_unchanged_updates_and_first_omission(self):
        rows = [{"id": str(i), "issuedAt": f"2026-11-27T0{i}:30:00+09:00", "status": status,
                 "level": None if status == "解除" else 3, "previousLevel": 3}
                for i, status in enumerate(("発表", "継続", "継続", "解除", "継続", "発表"))]
        snapshot = {"bulletins": rows, "omissionTimes": [{"issuedAt": "2026-11-27T02:00:00+09:00", "count": 1}]}
        trace = trace_municipal_updates(snapshot, with_issuance=True)
        self.assertEqual(trace[1]["issuanceEvidence"], {"bulletin": rows[0], "position": 1,
                                                        "elapsedSeconds": 3600, "interveningBulletins": 0})
        for step in trace[2:4]:
            self.assertIsNone(step["issuanceEvidence"])
            self.assertEqual(step["issuanceGap"], {"position": 3, "bulletinId": "2", "reason": "area_omitted"})
        self.assertEqual(trace[4]["issuanceGap"]["reason"], "after_cancellation")
        self.assertEqual(trace[5]["issuanceEvidence"]["position"], 6)
        self.assertNotIn("issuanceGap", trace[5])

    def test_update_trace_never_reconnects_across_a_gap_or_terminal_row(self):
        def row(hour, status, before, level):
            return {"issuedAt": f"2026-11-27T{hour:02d}:00:00+09:00", "id": str(hour),
                    "status": status, "previousLevel": before, "level": level}

        rows = [row(1, "継続", 3, 3), row(2, "発表", 3, 4), row(3, "継続", 4, 4),
                row(4, "危険警報から注意報", 4, 2), row(5, "解除", 2, None),
                row(6, "継続", 2, 2), row(7, "発表", 2, 3),
                row(8, "発表警報・注意報はなし", None, None), row(9, "解除", 3, None)]
        snapshot = {"bulletins": rows, "omissionTimes": []}
        trace = trace_municipal_updates(snapshot)
        self.assertEqual([r["issuanceId"] for r in trace], [None, "2", "2", "2", "2", None, "7", None, None])
        self.assertEqual([r["reportedChange"] for r in trace],
                         [None, "escalation", None, "downgrade", "cancellation", None, "escalation", None, "cancellation"])
        for before, reason in ((None, "unknown_previous_level"), (3, "previous_level_mismatch")):
            changed = [*rows[:2], {**rows[2], "previousLevel": before}, *rows[3:]]
            trace = trace_municipal_updates({**snapshot, "bulletins": changed})
            self.assertEqual(trace[2]["link"], reason)
            self.assertIsNone(trace[2]["issuanceId"])
            self.assertIsNone(trace[4]["issuanceId"])
            self.assertEqual(trace[6]["issuanceId"], "7")
        for utc in ("17:00:00", "17:59:59.999999", "18:00:00"):
            omissions = [{"issuedAt": f"2026-11-26T{utc}Z", "count": 2}]
            trace = trace_municipal_updates({**snapshot, "omissionTimes": omissions})
            self.assertEqual(trace[2]["link"], "area_omitted")
            self.assertIsNone(trace[4]["issuanceId"])
            self.assertEqual(trace[4]["reportedChange"], "cancellation")
        self.assertEqual(trace_municipal_updates({"bulletins": [], "omissionTimes": []}), [])


    def test_sequence_summary_keeps_the_first_gap_and_splits_after_cancellation(self):
        statuses = ["発表", "継続", "継続", "解除", "継続", "発表", "発表"]
        rows = [{"id": str(i), "issuedAt": f"2026-11-27T0{i}:00:00+09:00", "status": status,
                 "level": None if status == "解除" else 3, "previousLevel": 3}
                for i, status in enumerate(statuses)]
        rows[0].update(issuedAt="2026-11-26T15:00:00.500000Z", previousLevel=2)
        snapshot = {"bulletins": rows, "omissionTimes": [{"issuedAt": rows[2]["issuedAt"], "count": 1}]}
        trace = trace_municipal_updates(snapshot)
        groups = municipal_sequences(rows, trace)
        self.assertEqual(groups, municipal_sequences(rows, trace_municipal_updates(snapshot, with_issuance=True)))
        self.assertEqual([(s["firstPosition"], s["lastPosition"], s["issuanceId"]) for s in groups],
                         [(1, 2, "0"), (3, 4, None), (5, 5, None), (6, 6, "5"), (7, 7, "6")])
        self.assertEqual(groups[0]["observedSpanSeconds"], 3599.5)
        self.assertEqual(groups[0]["reportedChanges"], {"escalation": 1, "downgrade": 0, "cancellation": 0})
        self.assertEqual(groups[1]["issuanceGap"], {"position": 3, "bulletinId": "2", "reason": "area_omitted"})
        self.assertEqual(groups[1]["reportedChanges"]["cancellation"], 1)
        self.assertEqual(groups[2]["issuanceGap"], {"position": 4, "bulletinId": "3", "reason": "after_cancellation"})
        self.assertEqual(groups[2]["observedSpanSeconds"], 0)
        self.assertEqual(municipal_sequences([], []), [])
        for invalid in [trace[:-1], trace[::-1]]:
            with self.assertRaises(ValueError):
                municipal_sequences(rows, invalid)

    def test_change_search_counts_areas_and_never_infers_changes_from_adjacent_rows(self):
        rows = [
            {"status": "発表", "previousLevel": None, "level": 2},
            {"status": "発表", "previousLevel": None, "level": 4},
            {"status": "継続", "previousLevel": 4, "level": 4},
            {"status": "発表警報・注意報はなし", "previousLevel": None, "level": None},
        ]
        cancelled = {"status": "解除", "previousLevel": None, "level": None}
        queue = {"pendingDownloads": 3, "retryPending": 1, "oldestRetryAttemptMs": 12345}
        snapshot = {"municipalTimelines": [
            {"areas": ["A", "B"], "bulletins": [*rows, cancelled]},
            {"areas": ["C"], "bulletins": rows},
        ], **queue}
        for wanted in ("escalation", "downgrade"):
            self.assertEqual(find_drill_changes(snapshot, wanted),
                             {"change": wanted, "scannedMunicipalities": 3, "matchingMunicipalities": 0,
                              "matchingTimelines": [], **queue})
        for wanted in ("any", "cancellation"):
            result = find_drill_changes(snapshot, wanted)
            self.assertEqual(result["matchingMunicipalities"], 2)
            self.assertEqual(result["matchingTimelines"], [
                {"areas": ["A", "B"], "matches": [{"change": "cancellation", "bulletin": cancelled}]},
            ])

    def test_change_context_uses_unfiltered_neighbors_and_resets_at_each_area_group(self):
        first = {"status": "発表", "previousLevel": 2, "level": 3}
        same = {"status": "継続", "previousLevel": 4, "level": 4, "sourceSha256": "a" * 64}
        reduced = {"status": "発表", "previousLevel": 3, "level": 2}
        cancelled = {"status": "解除", "previousLevel": 2, "level": None}
        unknown = {"status": "継続", "previousLevel": None, "level": None}
        snapshot = {"municipalTimelines": [
            {"areas": ["A", "B"], "bulletins": [first, same, reduced, cancelled, unknown, reduced]},
            {"areas": ["C"], "bulletins": [cancelled]},
        ], "pendingDownloads": 5, "retryPending": 2, "oldestRetryAttemptMs": 123}
        before = json.dumps(snapshot)
        result = find_drill_changes(snapshot, "any", with_previous=True)
        a, c = result["matchingTimelines"]
        self.assertEqual([(m["position"], m["precedingBulletin"], m["previousLevelMismatch"])
                          for m in a["matches"]], [
            (1, None, None), (3, same, True), (4, reduced, False), (6, unknown, None),
        ])
        self.assertEqual(c["matches"], [{"change": "cancellation", "position": 1,
                                         "precedingBulletin": None, "bulletin": cancelled,
                                         "previousLevelMismatch": None}])
        filtered = find_drill_changes(snapshot, "downgrade", with_previous=True)
        self.assertEqual(filtered["matchingTimelines"], [
            {"areas": ["A", "B"], "matches": [a["matches"][1], a["matches"][3]]},
        ])
        self.assertEqual(filtered["matchingMunicipalities"], 2)
        self.assertEqual(filtered["oldestRetryAttemptMs"], 123)
        self.assertEqual(json.dumps(snapshot), before)

    def test_area_trace_counts_shared_reports_once_and_omissions_even_at_endpoints(self):
        def row(hour, name, status="継続", level=3):
            return {"issuedAt": f"2026-11-27T{hour:02d}:00:00+09:00", "id": name,
                    "status": status, "previousLevel": 3, "level": level}
        rows = [row(1, "start", "発表"), row(2, "same"), row(4, "end", "解除", None)]
        shared = {"areas": ["A", "B"], "bulletins": rows}

        def cancellation(others):
            snapshot = {"municipalTimelines": [shared, {"areas": ["C"], "bulletins": others}]}
            result = find_drill_changes(snapshot, "cancellation", trace_updates=True)
            self.assertEqual(result["matchingMunicipalities"], 2)
            return result["matchingTimelines"][0]["matches"][0]["updateTrace"]

        self.assertEqual(cancellation(rows[:2])["issuanceId"], "start")
        for hour in (2, 3, 4):
            other = row(hour, "other")
            other["issuedAt"] = f"2026-11-26T{hour+15}:00:00Z"
            trace = cancellation([other])
            self.assertEqual(trace, {"bulletinId": "end", "issuanceId": None,
                                     "link": "no_linked_issuance" if hour == 2 else "area_omitted",
                                     "reportedChange": "cancellation"})

    def test_issuance_search_keeps_full_positions_after_a_gap_and_restarts_on_a_new_issuance(self):
        def row(hour, status, before, level):
            return {"issuedAt": f"2026-11-27T{hour:02d}:00:00+09:00", "id": str(hour),
                    "status": status, "previousLevel": before, "level": level}
        rows = [row(1, "発表", None, 2), row(2, "継続", 2, 2), row(4, "解除", 2, None),
                row(5, "発表", None, 3), row(6, "継続", 3, 3), row(7, "解除", 3, None)]
        snapshot = {"municipalTimelines": [
            {"areas": ["A", "B"], "bulletins": rows},
            {"areas": ["C"], "bulletins": [row(3, "発表", None, 2)]}
        ], "pendingDownloads": 2, "retryPending": 1}
        for state, index, source in (("traced", 5, "5"), ("unresolved", 2, None)):
            result = find_drill_changes(snapshot, "cancellation", with_previous=True, issuance=state)
            self.assertEqual(result["issuanceFilter"], state)
            self.assertEqual(result["scannedMunicipalities"], 3)
            self.assertEqual(result["matchingMunicipalities"], 2)
            self.assertEqual((result["pendingDownloads"], result["retryPending"]), (2, 1))
            group, = result["matchingTimelines"]
            match, = group["matches"]
            self.assertEqual(match["position"], index + 1)
            self.assertEqual(match["precedingBulletin"], rows[index - 1])
            self.assertEqual(match["updateTrace"]["issuanceId"], source)
        self.assertEqual(match["updateTrace"]["link"], "area_omitted")
        self.assertEqual(match["issuanceGap"], {"reason": "area_omitted", "position": 3, "bulletinId": "4"})

    def test_unresolved_changes_identify_the_boundary_even_when_it_did_not_match_the_search(self):
        def row(i, status, before, level):
            return {"issuedAt": f"2026-11-27T{i:02d}:00:00+09:00", "id": str(i),
                    "status": status, "previousLevel": before, "level": level}
        rows = [row(1, "継続", 2, 2), row(2, "解除", 2, None),
                row(3, "継続", 3, 4), row(4, "発表警報・注意報はなし", None, None),
                row(5, "継続", 3, 4), row(6, "発表", None, 2),
                row(7, "継続", 3, 3), row(8, "解除", 3, None),
                row(9, "発表", None, 2), row(10, "解除", 2, None),
                row(11, "継続", 2, 3), row(12, "発表", None, 2),
                row(13, "継続", None, 2), row(14, "解除", 2, None)]
        snapshot = {"municipalTimelines": [{"areas": ["A"], "bulletins": rows},
                                          {"areas": ["B"], "bulletins": [rows[1]]}]}
        a, b = find_drill_changes(snapshot, "any", issuance="unresolved")["matchingTimelines"]
        gaps = [(m["bulletin"]["id"], m["issuanceGap"]["position"], m["issuanceGap"]["reason"])
                for m in a["matches"]]
        self.assertEqual(gaps, [("2", 1, "no_initial_issuance"), ("3", 2, "after_cancellation"),
                                ("5", 4, "no_warning"), ("8", 7, "previous_level_mismatch"),
                                ("11", 10, "after_cancellation"), ("14", 13, "unknown_previous_level")])
        self.assertEqual(b["matches"][0]["issuanceGap"],
                         {"position": 1, "reason": "no_initial_issuance", "bulletinId": "2"})
        group, = find_drill_changes(snapshot, "cancellation", issuance="traced")["matchingTimelines"]
        linked, = group["matches"]
        self.assertEqual(linked["bulletin"]["id"], "10")
        self.assertNotIn("issuanceGap", linked)

        for reason in {reason for _, _, reason in gaps}:
            filtered = find_drill_changes(snapshot, "any", gap_reason=reason)
            self.assertEqual(filtered["gapReason"], reason)
            self.assertEqual(filtered["issuanceFilter"], "unresolved")
            self.assertEqual(filtered["matchingMunicipalities"], 2 if reason == "no_initial_issuance" else 1)
            self.assertEqual(filtered["matchingTimelines"][0]["matches"],
                             [m for m in a["matches"] if m["issuanceGap"]["reason"] == reason])

    def test_gap_search_retains_context_before_midnight_and_filters_after_tracing(self):
        rows = [dict(id="a", issuedAt="2026-11-26T21:00:00+09:00", status="発表", previousLevel=2, level=3),
                dict(id="c", issuedAt="2026-11-26T23:00:00+09:00", status="継続", previousLevel=3, level=3),
                dict(id="d", issuedAt="2026-11-27T00:00:00+09:00", status="解除", previousLevel=3, level=None)]
        other = dict(rows[0], id="b", issuedAt="2026-11-26T22:00:00+09:00")
        snapshot = {"municipalTimelines": [{"areas": ["A", "B"], "bulletins": rows},
                                          {"areas": ["C"], "bulletins": [other]}], "pendingDownloads": 4}
        result = find_drill_changes(snapshot, "cancellation", match_from=DAY, gap_reason="area_omitted",
                                    with_previous=True, with_issuance=True)
        self.assertEqual((result["scannedMunicipalities"], result["matchingMunicipalities"]), (3, 2))
        self.assertEqual(result["pendingDownloads"], 4)
        match, = result["matchingTimelines"][0]["matches"]
        self.assertEqual(match["issuanceGap"], {"position": 2, "reason": "area_omitted", "bulletinId": "c"})
        self.assertEqual(match["precedingBulletin"], rows[1])
        self.assertIsNone(match["issuanceEvidence"])
        self.assertEqual(match["position"], 3)
        self.assertEqual(find_drill_changes(snapshot, "any", gap_reason="no_warning")["matchingTimelines"], [])

        summary = find_drill_changes(snapshot, "cancellation", match_from=DAY, gap_summary=True)
        self.assertEqual(summary["gapSummary"]["area_omitted"],
                         {"municipalities": 2, "escalation": 0, "downgrade": 0, "cancellation": 2})
        self.assertEqual(summary["pendingDownloads"], 4)

    def test_summary_counts_shared_and_repeated_changes_and_distinct_municipalities(self):
        rows = [dict(id=str(i), issuedAt=f"2026-11-27T0{i}:00:00+09:00", status=status,
                     previousLevel=before, level=level)
                for i, (status, before, level) in enumerate([
                    ("継続", 2, 3), ("継続", 3, 4), ("継続", 4, 3), ("解除", 3, None),
                    ("継続", 2, 3), ("発表", None, 2), ("解除", 2, None)])]
        snapshot = {"municipalTimelines": [{"areas": ["A", "B"], "bulletins": rows},
                                          {"areas": ["C"], "bulletins": rows[:1]}]}
        result = find_drill_changes(snapshot, "any", gap_summary=True)
        summary = result.pop("gapSummary")
        self.assertEqual(result, find_drill_changes(snapshot, "any", issuance="unresolved"))
        self.assertEqual(result["matchingMunicipalities"], 3)
        self.assertEqual(tuple(summary), GAP_REASONS)
        self.assertEqual(summary["no_initial_issuance"],
                         {"municipalities": 3, "escalation": 5, "downgrade": 2, "cancellation": 2})
        self.assertEqual(summary["after_cancellation"],
                         {"municipalities": 2, "escalation": 2, "downgrade": 0, "cancellation": 0})
        empty = find_drill_changes({"municipalTimelines": []}, "any", gap_summary=True)
        self.assertFalse(any(value for entry in empty["gapSummary"].values() for value in entry.values()))
        for options in (dict(issuance="traced"), dict(gap_reason="no_warning"), dict(issuance_id="x")):
            with self.assertRaises(ValueError):
                find_drill_changes(snapshot, "any", gap_summary=True, **options)

    def test_reject_conflicting_gap_search_before_reading_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "missing.sqlite"
            for opts in ([], ["--find-previous-mismatch"], ["--find-change", "any", "--issuance", "traced"],
                         ["--find-change", "any", "--issuance-id", "a"*64],
                         ["--find-change", "any", "--gap-reason", "no_warning"]):
                result = subprocess.run([sys.executable, ROOT / "scripts/archive_jma.py", "drill-areas",
                                         path, "rain", DAY.isoformat(), "--gap-summary", *opts],
                                        capture_output=True, text=True)
                self.assertEqual(result.returncode, 2)
                self.assertIn("--gap-summary", result.stderr)
                self.assertFalse(path.exists())
            for first, last in (("traced", "unresolved"), ("unresolved", "traced"), ("unresolved", "unresolved")):
                result = subprocess.run([sys.executable, ROOT / "scripts/archive_jma.py", "drill-areas",
                                         path, "rain", DAY.isoformat(), "--find-change", "any",
                                         "--issuance", first, "--gap-reason", "no_warning", "--issuance", last],
                                        capture_output=True, text=True)
                self.assertEqual(result.returncode, 2)
                self.assertIn("provide --issuance only once", result.stderr)
                self.assertFalse(path.exists())
            for extra in [["--issuance", "traced"], ["--issuance-id", "a"*64],
                          ["--gap-reason", "area_omitted"], ["--gap-reason", "made_up"]]:
                result = subprocess.run([sys.executable, ROOT / "scripts/archive_jma.py", "drill-areas",
                                         path, "rain", DAY.isoformat(), "--find-change", "any",
                                         "--gap-reason", "no_warning", *extra], capture_output=True, text=True)
                self.assertEqual(result.returncode, 2)
                self.assertIn("--gap-reason", result.stderr)
                self.assertFalse(path.exists())

    def test_issuance_evidence_keeps_each_municipal_level_for_shared_reports(self):
        def timeline(area, level):
            return {"areas": [area], "bulletins": [
                dict(id="a", issuedAt="2026-11-26T14:45:00Z", status="発表", previousLevel=1, level=level),
                dict(id="b", issuedAt="2026-11-27T00:01:00+09:00", status="継続", previousLevel=level, level=level),
                dict(id="c", issuedAt="2026-11-27T00:05:30+09:00", status="解除", previousLevel=level, level=None),
            ]}
        timelines = [timeline("A", 2), timeline("B", 4)]
        snapshot = {"municipalTimelines": timelines}
        plain = find_drill_changes(snapshot, "any", trace_updates=True)
        expanded = find_drill_changes(snapshot, "any", with_issuance=True)
        for i, group in enumerate(expanded["matchingTimelines"]):
            first, end = group["matches"]
            self.assertEqual(first["issuanceEvidence"]["elapsedSeconds"], 0)
            self.assertEqual(first["issuanceEvidence"]["interveningBulletins"], 0)
            self.assertEqual(end["issuanceEvidence"], {"position": 1,
                             "bulletin": timelines[i]["bulletins"][0], "elapsedSeconds": 1230,
                             "interveningBulletins": 1})
            for match in group["matches"]:
                del match["issuanceEvidence"]
        self.assertEqual(plain, expanded)

    def test_match_from_includes_jst_midnight_and_keeps_earlier_links_and_gaps(self):
        def row(name, instant, status, before, level):
            return dict(id=name, issuedAt="2026-11-26T"+instant+"Z", status=status,
                        previousLevel=before, level=level)
        first = row("start", "14:56:00", "発表", None, 2)
        early = row("early", "14:59:59", "継続", 2, 3)
        end = row("end", "15:00:00", "解除", 3, None)
        snapshot = {"municipalTimelines": [{"areas": ["A"], "bulletins": [first, early, end]}],
                    "pendingDownloads": 1, "retryPending": 1, "oldestRetryAttemptMs": 42}
        def search(state):
            return find_drill_changes(snapshot, "any", with_previous=True, issuance=state, match_from=DAY)
        result = search("traced")
        self.assertEqual(result["matchFromJst"], "2026-11-27")
        self.assertEqual(result["oldestRetryAttemptMs"], 42)
        match, = result["matchingTimelines"][0]["matches"]
        self.assertEqual((match["position"], match["precedingBulletin"], match["bulletin"]), (3, early, end))
        self.assertEqual(match["updateTrace"]["issuanceId"], "start")
        def evidence():
            result = find_drill_changes(snapshot, "cancellation", with_issuance=True, match_from=DAY)
            return result["matchingTimelines"][0]["matches"][0]
        self.assertEqual(evidence()["issuanceEvidence"], {"position": 1, "bulletin": first,
                                                          "elapsedSeconds": 240, "interveningBulletins": 1})
        self.assertEqual(search("unresolved")["matchingMunicipalities"], 0)
        omitted = row("other", "14:58:00", "発表", None, 2)
        snapshot["municipalTimelines"].append({"areas": ["B"], "bulletins": [omitted]})
        self.assertEqual(search("traced")["matchingMunicipalities"], 0)
        result = search("unresolved")
        self.assertEqual((result["scannedMunicipalities"], result["matchingMunicipalities"]), (2, 1))
        match, = result["matchingTimelines"][0]["matches"]
        self.assertEqual(match["issuanceGap"], {"position": 2, "bulletinId": "early", "reason": "area_omitted"})
        self.assertIsNone(evidence()["issuanceEvidence"])
        self.assertEqual(evidence()["issuanceGap"], match["issuanceGap"])

    def test_rejects_outside_match_dates_before_opening_archive(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "unused.sqlite"
            for day in ("2026-11-26", "2026-11-28"):
                result = subprocess.run([sys.executable, ROOT / "scripts/archive_jma.py", "drill-areas",
                                         path, "rain", DAY.isoformat(), "--find-change", "any", "--match-from", day],
                                        capture_output=True, text=True)
                self.assertEqual(result.returncode, 2)
                self.assertIn("inside the selected JST date range", result.stderr)
                self.assertFalse(path.exists())

    def test_issuance_id_follows_only_the_matching_municipal_chain(self):
        def row(hour, status, before, level):
            return dict(id=str(hour)*64, issuedAt=f"2026-11-27T0{hour}:00:00+09:00",
                        status=status, previousLevel=before, level=level)
        start = row(1, "発表", None, 2)
        end = row(3, "解除", 4, None)
        histories = [{"areas": ["A", "B"], "bulletins": [start, row(2, "発表", 2, 4), end]},
                     {"areas": ["C"], "bulletins": [start, row(2, "継続", 2, 4), end]}]
        snapshot = {"municipalTimelines": histories, "pendingDownloads": 5}
        def search(digit):
            return find_drill_changes(snapshot, "any", issuance_id=digit*64, with_previous=True)
        for digit, areas in [("1", ["C"]), ("2", ["A", "B"])]:
            result = search(digit)
            self.assertEqual(result["issuanceId"], digit*64)
            self.assertEqual(result["scannedMunicipalities"], 3)
            self.assertEqual(result["matchingMunicipalities"], len(areas))
            self.assertEqual(result["pendingDownloads"], 5)
            group, = result["matchingTimelines"]
            self.assertEqual(group["areas"], areas)
            self.assertEqual([m["position"] for m in group["matches"]], [2, 3])
            self.assertTrue(all(m["updateTrace"]["issuanceId"] == digit*64 for m in group["matches"]))
        self.assertEqual(search("3")["matchingTimelines"], [])
        histories[1]["bulletins"][1]["previousLevel"] = 1
        self.assertEqual(search("1")["matchingTimelines"], [])

    def test_issuance_id_rejects_ambiguous_input_before_opening_archive(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "unused.sqlite"
            for args in [["f"*63], ["G"*64], ["a"*64, "--issuance-id", "b"*64],
                         ["b"*64, "--issuance", "unresolved"]]:
                result = subprocess.run([sys.executable, ROOT / "scripts/archive_jma.py", "drill-areas",
                                         path, "rain", DAY.isoformat(), "--find-change", "any",
                                         "--issuance-id", *args], capture_output=True, text=True)
                self.assertEqual(result.returncode, 2)
                self.assertIn("--issuance-id", result.stderr)
                self.assertFalse(path.exists())

    def test_previous_context_requires_change_search_before_opening_archive(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "unused.sqlite"
            for option in ("--with-previous", "--trace-updates", "--issuance", "--match-from", "--with-issuance", "--issuance-id", "--gap-reason"):
                value = {"--issuance": ["traced"], "--match-from": [DAY.isoformat()],
                         "--gap-reason": ["no_warning"], "--issuance-id": ["a"*64]}.get(option, [])
                for extra in ([], ["--find-previous-mismatch"]):
                    result = subprocess.run([sys.executable, ROOT / "scripts/archive_jma.py", "drill-areas",
                                             path, "rain", DAY.isoformat(), option, *value, *extra],
                                            capture_output=True, text=True)
                    self.assertEqual(result.returncode, 2)
                    self.assertIn(f"{option} requires --find-change", result.stderr)
                    self.assertFalse(path.exists())

    def test_previous_mismatch_requires_two_adjacent_numeric_levels_in_the_same_group(self):
        first = {"id": "1", "level": 3, "previousLevel": 2}
        same = {"id": "2", "level": 4, "previousLevel": 4, "status": "継続"}
        gap = {"id": "3", "level": None, "previousLevel": None}
        cancelled = {"id": "4", "level": None, "previousLevel": 2, "status": "解除"}
        queue = {"pendingDownloads": 2, "retryPending": 1, "oldestRetryAttemptMs": 123}
        snapshot = {"municipalTimelines": [
            {"areas": ["A", "B"], "bulletins": [first, same, gap, cancelled]},
            {"areas": ["C"], "bulletins": [same, {**first, "previousLevel": 4}]},
            {"areas": ["D"], "bulletins": [gap, first, {**same, "previousLevel": True}]},
            {"areas": ["E"], "bulletins": [first, cancelled]},
        ], **queue}
        before = json.dumps(snapshot)
        self.assertEqual(find_previous_mismatches(snapshot), {
            "scannedMunicipalities": 5, "comparableMunicipalities": 4, "matchingMunicipalities": 3,
            "matchingTimelines": [
                {"areas": ["A", "B"], "matches": [
                    {"position": 2, "precedingBulletin": first, "bulletin": same}]},
                {"areas": ["E"], "matches": [
                    {"position": 2, "precedingBulletin": first, "bulletin": cancelled}]},
            ], **queue,
        })
        self.assertEqual(json.dumps(snapshot), before)

    def test_scan_detects_a_missing_level_change_and_clears_after_local_recovery(self):
        for hazard, archive, index in [("rain", "nago-rain-followups.zip", 4),
                                       ("landslide", "nago-landslide.zip", 3)]:
            with self.subTest(hazard=hazard), tempfile.TemporaryDirectory() as folder:
                path = Path(folder) / "saved.sqlite"
                sample = ROOT / "api/_lib" / f"jma-nago-{hazard}-history.json"
                rows = json.loads(sample.read_text())["bulletins"][index - 1:index + 2]
                with zipfile.ZipFile(FIXTURES / archive) as files:
                    sources = {hashlib.sha256(files.read(n)).hexdigest():
                               (f"{BASE}/data/{n}", files.read(n)) for n in files.namelist()}
                records = [sources[row["sourceSha256"]] for row in rows]
                command = [sys.executable, ROOT / "scripts/archive_jma.py", "drill-areas",
                           path, hazard, DAY.isoformat(), "2026-11-28", "--find-previous-mismatch"]

                def scan():
                    saved = path.read_bytes()
                    report = json.loads(subprocess.check_output(command))
                    self.assertEqual(path.read_bytes(), saved)
                    matches = [m for group in report["matchingTimelines"]
                               if CODE in [a["code"] for a in group["areas"]] for m in group["matches"]]
                    return report["pendingDownloads"], matches

                with closing(open_archive(path)) as db:
                    db.executemany("INSERT INTO entries(feed,title,url,attempted) VALUES('weather',?,?,0)",
                                   [(PRODUCTS[hazard][0], url) for url, _ in records])
                    db.executemany("INSERT INTO reports VALUES(?,?)", records[::2])
                    db.commit()
                    pending, matches = scan()
                    self.assertEqual(pending, 1)
                    self.assertEqual(len(matches), 1)
                    self.assertEqual(matches[0]["position"], 2)
                    for field, i in [("precedingBulletin", 0), ("bulletin", 2)]:
                        self.assertEqual(matches[0][field]["sourceSha256"], rows[i]["sourceSha256"])
                        self.assertEqual(matches[0][field]["sourceUrl"], records[i][0])
                    db.execute("INSERT INTO reports VALUES(?,?)", records[1])
                    db.commit()
                    self.assertEqual(scan(), (0, []))
                mixed = subprocess.run([*command, "--find-change", "any"], capture_output=True)
                self.assertEqual((mixed.returncode, mixed.stdout), (2, b""))

    def test_retry_totals_and_documents_share_one_product_snapshot(self):
        rain = PRODUCTS["rain"][0]
        with closing(open_archive(":memory:")) as db:
            db.executemany("INSERT INTO entries(feed,title,url,attempted) VALUES('weather',?,?,?)", [
                (rain, "saved", 12), (rain, "retry", 34.25), (rain, "new", 0),
                (rain, "another", 68),
                (PRODUCTS["landslide"][0], "other", 1),
            ])
            db.execute("INSERT INTO reports VALUES('saved',?)", (b"saved",))
            documents, pending, retries, oldest = weather_queue_snapshot(db, rain)
            db.execute("INSERT INTO reports VALUES('retry',?)", (b"recovered",))
            self.assertEqual((pending, retries, oldest, list(documents)), (3, 2, 34.25, [("saved", b"saved")]))
            self.assertEqual(weather_queue_snapshot(db, rain)[1:], (2, 1, 68))
            db.execute("INSERT INTO reports VALUES('another',?)", (b"second",))
            documents, pending, retries, oldest = weather_queue_snapshot(db, rain)
            self.assertEqual((pending, retries, oldest, list(documents)),
                             (1, 0, None, [("another", b"second"), ("retry", b"recovered"), ("saved", b"saved")]))

    def collect_nago(self, path):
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

        with closing(open_archive(path)) as db:
            for _ in range(2):
                poll = capture(db, "weather", [p[0] for p in PRODUCTS.values()], 20, fetch)
                self.assertEqual(poll["errors"], [])
            self.assertEqual(poll["pending"], 0)
        return bodies

    def test_comparison_relocates_only_an_intact_pair_and_checks_types(self):
        first = {"id": "start", "issuedAt": "2026-11-27T02:00:00Z", "status": "発表",
                 "level": 3, "previousLevel": None}
        last = {"id": "stop", "issuedAt": "2026-11-27T03:00:00Z", "status": "解除",
                "level": None, "previousLevel": 3}
        extra = dict(first, id="older", issuedAt="2026-11-27T01:00:00Z")
        pair = {"kind": "municipal-drill-comparison", "version": 1, "hazard": "rain", "areaCode": CODE,
                "position": 2, "precedingBulletin": first, "bulletin": last, "previousLevelMismatch": False}
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "pair.json"

            def check(value=pair, rows=(first, last)):
                path.write_bytes(value if isinstance(value, bytes) else json.dumps(value).encode())
                return check_comparison_file(path, {"bulletins": rows}, "rain", CODE)

            self.assertEqual(check(rows=(extra, first, last)),
                             {"match": True, "version": 1, "position": 3, "positionChanged": True})
            self.assertFalse(check()["positionChanged"])
            self.assertEqual(check(dict(pair, position=1, bulletin=first, precedingBulletin=None,
                                        previousLevelMismatch=None))["position"], 1)
            for rows in [(last,), (first,), (extra, last), (first, dict(last, previousLevel=4))]:
                with self.assertRaises(ValueError):
                    check(rows=rows)
            for changed in [dict(pair, version=True), dict(pair, position=True), dict(pair, position=0),
                            dict(pair, hazard="landslide"), dict(pair, areaCode="0000000"),
                            dict(pair, previousLevelMismatch=0), dict(pair, previousLevelMismatch=True),
                            dict(pair, precedingBulletin=dict(first, level=3.0)), dict(pair, private="sensitive"),
                            dict(pair, bulletin=dict(last, id="sensitive")), b'{"x":1,"x":2}', b"\xff",
                            b"[" * 2048, b" " * 65537, b"null"]:
                with self.assertRaises(ValueError) as failure:
                    check(changed)
                self.assertNotIn("sensitive", str(failure.exception))
            with self.assertRaisesRegex(ValueError, "Cannot read"):
                check(json.dumps(pair).replace('"version": 1', '"version": 1, "version": 1').encode())

    def test_check_comparison_command_is_read_only_and_does_not_echo_untrusted_values(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "archive.sqlite"
            saved = Path(folder) / "comparison.json"
            self.collect_nago(path)
            original = path.read_bytes()
            cmd = [sys.executable, ROOT / "scripts/archive_jma.py", "drill-history", path,
                   "rain", CODE, DAY.isoformat(), "2026-11-28"]
            rows = json.loads(subprocess.check_output(cmd))["bulletins"]
            first = {k: rows[0][k] for k in ("id", "issuedAt", "status", "level", "previousLevel")}
            comparison = {"kind": "municipal-drill-comparison", "version": 1, "hazard": "rain",
                          "areaCode": CODE, "position": 1, "precedingBulletin": None,
                          "bulletin": first, "previousLevelMismatch": None}
            content = json.dumps(comparison).encode()
            saved.write_bytes(content)
            cmd.extend(["--check-comparison", saved])
            self.assertEqual(json.loads(subprocess.check_output(cmd)),
                             {"match": True, "version": 1, "position": 1, "positionChanged": False})
            self.assertEqual(saved.read_bytes(), content)
            saved.write_bytes(content.replace(first["id"].encode(), b"sensitive"))
            for options in ([], ["--with-issuance"], ["--check-changes", saved]):
                result = subprocess.run(cmd + options, capture_output=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, b"")
                self.assertNotIn(b"sensitive", result.stderr)
            self.assertEqual(path.read_bytes(), original)

    def test_changes_preserve_unfiltered_boundaries_and_explicit_levels(self):
        rows = [
            {"id": str(i), "issuedAt": f"2026-11-27T0{i}:00:00+09:00", "status": status,
             "previousLevel": before, "level": after, "sourceUrl": "private"}
            for i, (status, before, after) in enumerate([
                ("発表", None, 3), ("継続", 3, 3), ("継続", 2, 4), ("解除", 4, None), ("継続", 4, 3),
            ])
        ]
        snapshot = {"bulletins": rows, "omissionTimes": [{"issuedAt": rows[1]["issuedAt"], "count": 1}]}
        report = municipal_changes(snapshot, "rain", CODE, with_issuance=True)
        self.assertNotIn("private", json.dumps(report))
        rise, stop, fall = report["changes"]
        self.assertEqual([row["position"] for row in report["changes"]], [3, 4, 5])
        self.assertTrue(rise["previousLevelMismatch"])
        self.assertIsNone(rise["issuanceId"])
        self.assertEqual(rise["issuanceGap"], {"position": 2, "bulletinId": "1", "reason": "area_omitted"})
        self.assertEqual(stop["issuanceGap"], rise["issuanceGap"])
        self.assertEqual(fall["issuanceGap"], {"position": 4, "bulletinId": "3", "reason": "after_cancellation"})
        with self.assertRaisesRegex(ValueError, "No reported changes"):
            municipal_changes({"bulletins": rows[:2]}, "rain", CODE)

    def test_check_changes_matches_browser_downloads_without_writing_the_archive(self):
        # SHA-256 of the console downloads from the Nago fixtures, 27–28 November JST.
        downloads = {
            ("rain", 1): "8654e81987a48d7935a2ec67b789ef63769c66db456b46678264e832769de621",
            ("rain", 2): "14dc4be40ef16cf02b4e392c665573ed2fd362fbcb67a12b1766e0e09b01dbdd",
            ("landslide", 1): "5e27c34437250e2f0f54a01b9abdc18e056d01e66aa2bb54feced6f932df5a59",
            ("landslide", 2): "eaa74224a5a68b2cf4335fcda08e159bb0c6e6865c0bdf353e6b30cd50117dce",
        }
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "archive.sqlite"
            saved = Path(folder) / "changes.json"
            self.collect_nago(path)
            original = path.read_bytes()
            for (hazard, version), digest in downloads.items():
                with closing(sqlite3.connect(path)) as db:
                    snapshot = drill_history(db, hazard, CODE, DAY, date(2026, 11, 28), omission_times=True)
                report = municipal_changes(snapshot, hazard, CODE, with_issuance=version == 2)
                data = (json.dumps(report, ensure_ascii=False, indent=2) + "\n").encode()
                self.assertEqual(hashlib.sha256(data).hexdigest(), digest)
                saved.write_bytes(data)
                cmd = [sys.executable, ROOT / "scripts/archive_jma.py", "drill-history", path, hazard,
                       CODE, DAY.isoformat(), "2026-11-28", "--check-changes", saved]
                if version == 2:
                    cmd.append("--with-issuance")
                self.assertEqual(json.loads(subprocess.check_output(cmd)), {
                    "match": True, "version": version, "changes": 4 if hazard == "rain" else 3})
                self.assertEqual(saved.read_bytes(), data)
                opposite = cmd[:-1] if version == 2 else [*cmd, "--with-issuance"]
                result = subprocess.run(opposite, capture_output=True)
                hint = (b"Matches version 1. Remove --with-issuance and check again." if version == 1
                        else b"Matches version 2. Add --with-issuance and check again.")
                self.assertEqual(result.returncode, 1)
                self.assertEqual(result.stdout, b"")
                self.assertEqual(result.stderr.strip(), b"Different from the current changes export. " + hint)
                self.assertEqual(saved.read_bytes(), data)
                # A full prefix, a trailing byte and a last-byte substitution must never produce a hint.
                for bad in (data[:-1], data + b"x", data[:-1] + b"x"):
                    saved.write_bytes(bad)
                    result = subprocess.run(opposite, capture_output=True)
                    self.assertEqual(result.returncode, 1)
                    self.assertEqual(result.stdout, b"")
                    self.assertEqual(result.stderr.strip(), b"Different from the current changes export")
                for bad in (data[:-1], data + b"private", data.replace(b"4720900", b"4720901")):
                    saved.write_bytes(bad)
                    result = subprocess.run(cmd, capture_output=True)
                    self.assertEqual(result.returncode, 1)
                    self.assertEqual(result.stdout, b"")
                    self.assertEqual(result.stderr.strip(), b"Different from the current changes export")
            self.assertEqual(path.read_bytes(), original)

    def test_daily_drill_distinguishes_reports_times_and_shared_instants(self):
        rows = [
            {"issuedAt": "2026-11-26T14:59:59Z", "status": "発表", "level": 3, "previousLevel": None},
            {"issuedAt": "2026-11-26T15:00:00Z", "status": "継続", "level": 4, "previousLevel": 3},
            {"issuedAt": "2026-11-27T05:00:00+09:00", "status": "継続", "level": 2, "previousLevel": 4},
            {"issuedAt": "2026-11-27T06:00:00+09:00", "status": "解除", "level": None, "previousLevel": 2},
        ]
        snapshot = {"bulletins": rows, "pendingDownloads": 9, "retryPending": 2, "oldestRetryAttemptMs": 1,
                    "omissionTimes": [{"issuedAt": "2026-11-27T00:00:00+09:00", "count": 3},
                                      {"issuedAt": "2026-11-27T00:00:01+09:00", "count": 1},
                                      {"issuedAt": "2026-11-26T00:00:00+09:00", "count": 1},
                                      {"issuedAt": "2026-11-29T00:00:00+09:00", "count": 2}]}
        result = municipal_days(snapshot, "rain", CODE)
        first, second, last = result.pop("days")
        self.assertEqual(result, {"hazard": "rain", "areaCode": CODE, "pendingDownloads": 9,
                                  "retryPending": 2, "oldestRetryAttemptMs": 1})
        self.assertEqual(first, {
            "dateJst": "2026-11-26", "bulletinCount": 1, "firstPosition": 1, "lastPosition": 1,
            "reportedChanges": {"escalation": 0, "downgrade": 0, "cancellation": 0},
            "unlistedReports": 1, "omissionTimes": 1, "omissionTimesWithBulletin": 0})
        self.assertEqual(second, {
            "dateJst": "2026-11-27", "bulletinCount": 3, "firstPosition": 2, "lastPosition": 4,
            "reportedChanges": {"escalation": 1, "downgrade": 1, "cancellation": 1},
            "unlistedReports": 4, "omissionTimes": 2, "omissionTimesWithBulletin": 1})
        self.assertEqual(last, {**first, "dateJst": "2026-11-29", "bulletinCount": 0, "firstPosition": None,
                                "lastPosition": None, "unlistedReports": 2})
        self.assertEqual(municipal_days({"bulletins": [], "omissionTimes": []}, "rain", CODE)["days"], [])

    def test_daily_drill_is_a_separate_read_only_view(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "archive.sqlite"
            self.collect_nago(path)
            original = path.read_bytes()
            for hazard in PRODUCTS:
                cmd = [sys.executable, ROOT / "scripts/archive_jma.py", "drill-history", path, hazard]
                args = [CODE, DAY.isoformat(), "2026-11-28"]
                base = json.loads(subprocess.check_output(cmd + args))
                view = json.loads(subprocess.check_output(cmd + args + ["--daily-summary"]))
                self.assertEqual(sum(day["bulletinCount"] for day in view["days"]), len(base["bulletins"]))
                self.assertNotIn("bulletins", view)
                self.assertEqual(view["hazard"], hazard)
                self.assertEqual(view["days"][-1]["reportedChanges"]["cancellation"], 1)
                absent = json.loads(subprocess.check_output(cmd + ["0123456", *args[1:], "--allow-empty", "--daily-summary"]))
                self.assertTrue(absent["days"])
                self.assertTrue(all(day["firstPosition"] is None and day["unlistedReports"] > 0
                                    for day in absent["days"]))
            for extra in (["--trace-updates"], ["--omission-times"], ["--sequence-summary"], ["--with-issuance"],
                          ["--check-comparison", "private"], ["--check-changes", "private"]):
                run = subprocess.run(cmd + args + ["--daily-summary"] + extra, capture_output=True)
                self.assertEqual((run.returncode, run.stdout), (2, b""))
            self.assertEqual(path.read_bytes(), original)

    def test_joint_timeline_reconciles_both_products_without_crossing_issuances(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "archive.sqlite"
            self.collect_nago(path)
            before = path.read_bytes()
            cmd = [sys.executable, ROOT / "scripts/archive_jma.py", "drill-timeline", path, CODE, DAY.isoformat()]
            result = json.loads(subprocess.check_output(cmd + ["2026-11-28"]))
            self.assertEqual(result["municipality"], {"name": "名護市", "code": CODE})
            timeline = result["timeline"]
            self.assertEqual(len(timeline), 19)
            by_time = {row["issuedAt"]: row for row in timeline}
            self.assertEqual(list(by_time), sorted(by_time))
            self.assertEqual(len(by_time), 19)
            self.assertEqual(sum("rain" in r and "landslide" in r for r in timeline), 5)
            self.assertEqual(set(timeline[1]), {"issuedAt", "rain"})
            self.assertEqual(timeline[0]["rain"]["bulletin"]["link"], "issuance")
            self.assertEqual(timeline[0]["landslide"]["bulletin"]["link"], "no_linked_issuance")
            simultaneous = by_time["2026-11-27T13:47:00+09:00"]
            self.assertEqual(simultaneous["rain"]["bulletin"]["reportedChange"], "cancellation")
            self.assertEqual(simultaneous["landslide"]["bulletin"]["reportedChange"], "downgrade")
            self.assertEqual(timeline[-1]["landslide"]["bulletin"]["reportedChange"], "cancellation")
            self.assertNotIn("rain", timeline[-1])
            for hazard in ("rain", "landslide"):
                original = json.loads((ROOT / f"api/_lib/jma-nago-{hazard}-history.json").read_text())
                listed = [r[hazard]["bulletin"] for r in timeline if hazard in r]
                self.assertEqual(result["products"][hazard]["bulletinCount"], len(original["bulletins"]))
                self.assertEqual([r["bulletinId"] for r in listed], [r["id"] for r in original["bulletins"]])
                self.assertEqual([r["position"] for r in listed], list(range(1, len(listed) + 1)))
            single = json.loads(subprocess.check_output(cmd))
            self.assertEqual(single["timeline"], timeline[:-2])
            self.assertEqual(path.read_bytes(), before)

    def test_check_pair_download_uses_each_issuance_and_a_fixed_cutoff(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "archive.sqlite"
            self.collect_nago(path)
            before = path.read_bytes()
            cmd = [sys.executable, ROOT / "scripts/archive_jma.py", "drill-timeline", path,
                   CODE, DAY.isoformat(), "2026-11-28"]
            rows = json.loads(subprocess.check_output(cmd))["timeline"]
            receipt = Path(folder) / "pair.json"
            for clock, rain, slide, count in [("10:19:00", 12, 7, 10), ("13:47:00", 13, 8, 11)]:
                stamp = f"2026-11-27T{clock}+09:00"
                selected = []
                for row in rows:
                    entry = {"issuedAt": row["issuedAt"]}
                    for key, start, end in [("rain", 5, rain), ("landslide", 4, slide)]:
                        if key in row and start <= row[key]["bulletin"]["position"] <= end:
                            entry[key] = row[key]
                    if len(entry) > 1:
                        selected.append(entry)
                saved = dict(kind="municipal-drill-paired-trace", version=1, drill=True,
                             currentWarningStatus="unknown", areaCode=CODE, start=DAY.isoformat(),
                             end="2026-11-28", through=stamp, timeline=selected)
                data = (json.dumps(saved, ensure_ascii=False, indent=2) + "\n").encode()
                receipt.write_bytes(data)
                check = cmd + ["--check-pair", stamp, receipt]
                run = subprocess.run(check, capture_output=True)
                self.assertEqual(run.returncode, 0, run.stderr)
                self.assertEqual(json.loads(run.stdout), dict(match=True, version=1, drill=True,
                                 currentWarningStatus="unknown", areaCode=CODE, through=stamp, issueTimes=count))
                self.assertEqual(receipt.read_bytes(), data)
            for content in (data[:-1], data + b"private", data.replace(b'"version": 1', b'"version": true'),
                            data.replace(b'"position": 5', b'"position": 4'), data.replace(b'unknown', b'private'),
                            data.replace(b'2026-11-28', b'2026-11-29')):
                receipt.write_bytes(content)
                run = subprocess.run(check, capture_output=True)
                self.assertNotEqual(run.returncode, 0)
                self.assertEqual(run.stdout, b"")
                self.assertIn(b"does not match", run.stderr)
                self.assertNotIn(b"private", run.stderr)
            receipt.write_bytes(data)
            for bad in (cmd[:-1] + check[-3:], cmd + ["--check-pair", rows[0]["issuedAt"], receipt],
                        cmd + ["--check-pair", rows[-1]["issuedAt"], receipt],
                        cmd + ["--check-pair", "private", receipt], cmd + ["--check-pair", stamp, folder]):
                run = subprocess.run(bad, capture_output=True)
                self.assertNotEqual(run.returncode, 0)
                self.assertEqual(run.stdout, b"")
                self.assertNotIn(b"private", run.stderr)
                self.assertNotIn(b"Traceback", run.stderr)
            self.assertEqual(path.read_bytes(), before)

    def test_pair_counts_track_each_issuance_when_only_one_changes(self):
        timeline = []
        for index, (rain, slide) in enumerate([
                ("a", "b"), ("a", None), ("c", "b"), (None, "d"), ("c", "d"), ("c", "d")]):
            row = {"issuedAt": f"2026-11-27T00:0{index}:00+09:00"}
            for hazard, origin in (("rain", rain), ("landslide", slide)):
                row[hazard] = {"bulletin": {"position": index + 1, "issuanceId": origin} if origin else None}
            timeline.append(row)
        snapshot = {"areaCode": CODE, "timeline": timeline}
        pairs = list_pairs(snapshot, DAY, DAY)["pairs"]
        self.assertEqual([item["issueTimes"] for item in pairs], [1, 2, 3, 4])
        for item in pairs:
            _, count = paired_trace(snapshot, DAY, DAY, item["through"])
            self.assertEqual(item["issueTimes"], count)

    def test_list_pairs_only_offers_cutoffs_with_two_linked_reports(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "archive.sqlite"
            self.collect_nago(path)
            before = path.read_bytes()
            files = set(path.parent.iterdir())
            cmd = [sys.executable, ROOT / "scripts/archive_jma.py", "drill-timeline", path, CODE]
            args = cmd + [DAY.isoformat(), "2026-11-28", "--list-pairs"]
            listing = json.loads(subprocess.check_output(args))
            pairs = [
                dict(through=f"2026-11-27T{clock}:00+09:00", rainPosition=rain, landslidePosition=slide,
                     issueTimes=count)
                for clock, rain, slide, count in [("05:51", 9, 6, 7), ("10:19", 12, 7, 10), ("13:47", 13, 8, 11)]
            ]
            self.assertEqual(listing, dict(kind="municipal-drill-pair-list", version=1, drill=True,
                                           currentWarningStatus="unknown", areaCode=CODE,
                                           start=DAY.isoformat(), end="2026-11-28", pairs=pairs))
            empty = json.loads(subprocess.check_output(cmd + ["2026-11-28", "--list-pairs"]))
            self.assertEqual(empty["pairs"], [])
            self.assertEqual(empty["start"], empty["end"])
            self.assertEqual(empty["currentWarningStatus"], "unknown")
            for mode in ("--check-pair", "--export-pair"):
                bad = subprocess.run(args + [mode, pairs[0]["through"], path.parent / "pair.json"],
                                     capture_output=True)
                self.assertNotEqual(bad.returncode, 0)
                self.assertEqual(bad.stdout, b"")
            self.assertEqual(path.read_bytes(), before)
            self.assertEqual(set(path.parent.iterdir()), files)
            for pair in pairs:
                target = path.parent / f"pair-{pair['rainPosition']}.json"
                receipt = json.loads(subprocess.check_output(args[:-1] + ["--export-pair", pair["through"], target]))
                self.assertEqual(receipt["through"], pair["through"])
                self.assertEqual(receipt["issueTimes"], pair["issueTimes"])
                last = json.loads(target.read_bytes())["timeline"][-1]
                for hazard in ("rain", "landslide"):
                    self.assertEqual(last[hazard]["bulletin"]["position"], pair[hazard + "Position"])

    def test_export_pair_creates_only_a_new_complete_file_and_checks_offline(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "archive.sqlite"
            self.collect_nago(path)
            before = path.read_bytes()
            cmd = [sys.executable, ROOT / "scripts/archive_jma.py", "drill-timeline", path,
                   CODE, DAY.isoformat(), "2026-11-28"]
            stamp = "2026-11-27T13:47:00+09:00"
            target = Path(folder) / "saved pair.json"
            args = ["--export-pair", stamp, target]
            saved = subprocess.run(cmd + args, capture_output=True)
            self.assertEqual(saved.returncode, 0, saved.stderr)
            receipt = dict(version=1, drill=True, currentWarningStatus="unknown",
                           areaCode=CODE, through=stamp, issueTimes=11)
            self.assertEqual(json.loads(saved.stdout), dict(exported=True, **receipt))
            self.assertEqual(target.stat().st_mode & 0o077, 0)
            data = target.read_bytes()
            self.assertTrue(data.endswith(b"\n"))
            self.assertEqual(json.loads(subprocess.check_output(cmd + ["--check-pair", stamp, target])),
                             dict(match=True, **receipt))
            self.assertEqual(json.loads(data)["timeline"][-1]["issuedAt"], stamp)
            existing = Path(folder) / "existing.json"
            existing.write_bytes(b"retain")
            other = Path(folder) / "unused.json"
            for options in (args, ["--export-pair", stamp, path], ["--export-pair", stamp, existing],
                            ["--export-pair", stamp, str(path) + "-wal"],
                            ["--export-pair", "2026-11-27T02:00:00+09:00", other],
                            ["--export-pair", "2026-11-27T13:47:01+09:00", other],
                            ["--export-pair", stamp, other, "--check-pair", stamp, target]):
                run = subprocess.run(cmd + options, capture_output=True)
                self.assertNotEqual(run.returncode, 0)
                self.assertEqual(run.stdout, b"")
                self.assertNotIn(b"Traceback", run.stderr)
            self.assertEqual(path.read_bytes(), before)
            self.assertEqual(target.read_bytes(), data)
            self.assertEqual(existing.read_bytes(), b"retain")
            self.assertEqual(set(Path(folder).iterdir()), {path, target, existing})

    def test_joint_timeline_keeps_omissions_and_equal_instants_separate(self):
        rain = (FIXTURES / RAIN).read_bytes()
        utc = rain.replace(b"2026-11-27T02:00:00+09:00", b"2026-11-26T17:00:00Z")
        with closing(open_archive(":memory:")) as db:
            self.assertEqual(drill_timeline(db, CODE, DAY, DAY)["timeline"], [])
            for name, body in [("first", utc), ("same", utc), ("absent", rain.replace(CODE.encode(), b"4720999"))]:
                db.execute("INSERT INTO entries(feed,title,url) VALUES('weather',?,?)", (PRODUCTS["rain"][0], name))
                db.execute("INSERT INTO reports VALUES(?,?)", (name, body))
            row, = drill_timeline(db, CODE, DAY, DAY)["timeline"]
            self.assertEqual(row["issuedAt"], "2026-11-27T02:00:00+09:00")
            self.assertEqual(row["rain"]["bulletin"]["position"], 1)
            self.assertEqual(row["rain"]["unlistedReports"], 1)
            self.assertNotIn("landslide", row)
            absent = drill_timeline(db, "0123456", DAY, DAY)
            self.assertIsNone(absent["municipality"])
            self.assertEqual(absent["timeline"][0]["rain"], {"bulletin": None, "unlistedReports": 3})
            self.assertTrue(db.in_transaction)
            for code, end in [("123", DAY), (CODE, date(2026, 11, 26))]:
                with self.assertRaises(ValueError):
                    drill_timeline(db, code, DAY, end)

    def test_joint_timeline_rejects_conflicts_or_a_broken_second_product(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "archive.sqlite"
            with zipfile.ZipFile(FIXTURES / "nago-landslide.zip") as archive:
                landslide = archive.read("20261126170037_0_VPWW56_471000.xml")
            with closing(open_archive(path)) as db:
                for hazard in ("rain", "landslide"):
                    db.execute("INSERT INTO entries(feed,title,url) VALUES('weather',?,?)", (PRODUCTS[hazard][0], hazard))
                db.execute("INSERT INTO reports VALUES('rain',?)", ((FIXTURES / RAIN).read_bytes(),))
                for data, error in [(landslide.replace("名護市".encode(), b"other"), b"Inconsistent municipality"),
                                    (b"malformed", b"landslide:")]:
                    db.execute("INSERT OR REPLACE INTO reports VALUES('landslide',?)", (data,))
                    db.commit()
                    run = subprocess.run([sys.executable, ROOT / "scripts/archive_jma.py", "drill-timeline",
                                          path, CODE, DAY.isoformat()], capture_output=True)
                    self.assertEqual((run.returncode, run.stdout), (1, b""))
                    self.assertIn(error, run.stderr)

    def test_joint_timeline_reads_both_indexes_before_a_concurrent_commit_is_visible(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "archive.sqlite"
            with closing(open_archive(path)) as db, closing(sqlite3.connect(path)) as collector:
                db.execute("PRAGMA journal_mode=WAL")
                def capture_between_reads(conn, title):
                    result = weather_queue_snapshot(conn, title)
                    if title == PRODUCTS["rain"][0]:
                        collector.execute("INSERT INTO entries VALUES('weather', ?, 'later', 32)",
                                          (PRODUCTS["landslide"][0],))
                        collector.commit()
                    return result
                with patch("archive_jma.weather_queue_snapshot", side_effect=capture_between_reads):
                    result = drill_timeline(db, CODE, DAY, DAY)
                self.assertEqual(result["products"]["landslide"]["pendingDownloads"], 0)
                self.assertFalse(db.in_transaction)
                updated = drill_timeline(db, CODE, DAY, DAY)
                self.assertEqual(updated["products"]["landslide"]["retryPending"], 1)
                self.assertEqual(updated["products"]["rain"]["pendingDownloads"], 0)
                self.assertEqual(updated["timeline"], [])

    def test_collected_products_replay_the_published_lifecycles(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "archive.sqlite"
            bodies = self.collect_nago(path)
            for hazard in PRODUCTS:
                output = subprocess.check_output([sys.executable, ROOT / "scripts/archive_jma.py",
                    "drill-history", path, hazard, CODE, DAY.isoformat(), "2026-11-28"])
                result = json.loads(output)
                original = path.read_bytes()
                traced = json.loads(subprocess.check_output([sys.executable, ROOT / "scripts/archive_jma.py",
                    "drill-history", "--trace-updates", path, hazard, CODE, DAY.isoformat(), "2026-11-28"]))
                self.assertEqual(path.read_bytes(), original)
                expanded = json.loads(subprocess.check_output([sys.executable, ROOT / "scripts/archive_jma.py",
                    "drill-history", "--with-issuance", path, hazard, CODE, DAY.isoformat(), "2026-11-28"]))
                self.assertEqual(path.read_bytes(), original)
                summarized = json.loads(subprocess.check_output([sys.executable, ROOT / "scripts/archive_jma.py",
                    "drill-history", "--sequence-summary", path, hazard, CODE, DAY.isoformat(), "2026-11-28"]))
                self.assertEqual(path.read_bytes(), original)
                groups = summarized.pop("updateSequences")
                self.assertEqual(summarized, traced)
                cursor = 0
                for group in groups:
                    self.assertEqual(group["firstPosition"], cursor + 1)
                    chunk = traced["updateTrace"][cursor:group["lastPosition"]]
                    self.assertEqual(group["firstBulletinId"], chunk[0]["bulletinId"])
                    self.assertEqual(group["lastBulletinId"], chunk[-1]["bulletinId"])
                    self.assertEqual(group["bulletinCount"], len(chunk))
                    self.assertEqual({row["issuanceId"] for row in chunk}, {group["issuanceId"]})
                    for change, count in group["reportedChanges"].items():
                        self.assertEqual(count, sum(row["reportedChange"] == change for row in chunk))
                    cursor = group["lastPosition"]
                self.assertEqual(cursor, len(result["bulletins"]))
                self.assertEqual(groups[-1]["reportedChanges"]["cancellation"], 1)
                for index, step in enumerate(expanded["updateTrace"]):
                    evidence = step.pop("issuanceEvidence")
                    if evidence is not None:
                        origin = result["bulletins"][evidence["position"] - 1]
                        self.assertEqual(origin, evidence["bulletin"])
                        self.assertEqual(origin["id"], step["issuanceId"])
                        self.assertEqual(evidence["interveningBulletins"], max(0, index - evidence["position"]))
                    else:
                        self.assertIn("reason", step.pop("issuanceGap"))
                self.assertEqual(expanded, traced)
                trace = traced.pop("updateTrace")
                self.assertEqual(traced.pop("omissionTimes"), [])
                self.assertEqual(traced, result)
                rows = result["bulletins"]
                self.assertEqual([r["bulletinId"] for r in trace], [r["id"] for r in rows])
                issued = [r["id"] for r in rows if r["status"] == "発表"]
                self.assertEqual([r["issuanceId"] for r in trace if r["link"] == "issuance"], issued)
                self.assertEqual(trace[-1], {"bulletinId": rows[-1]["id"], "issuanceId": issued[-1],
                                             "link": "linked", "reportedChange": "cancellation"})
                details = json.loads(subprocess.check_output([sys.executable, ROOT / "scripts/archive_jma.py",
                    "drill-history", "--omission-times", "--allow-empty", "--", path, hazard,
                    "0123456", DAY.isoformat(), "2026-11-28"]))
                self.assertEqual(details["bulletins"], [])
                self.assertGreater(details["unlistedReports"], 0)
                self.assertEqual(sum(row["count"] for row in details["omissionTimes"]), details["unlistedReports"])
                self.assertEqual((result.pop("pendingDownloads"), result.pop("unlistedReports")), (0, 0))
                self.assertEqual(result.pop("retryPending"), 0)
                listing = json.loads(subprocess.check_output([sys.executable, ROOT / "scripts/archive_jma.py",
                    "drill-areas", path, hazard, DAY.isoformat(), "2026-11-28"]))
                self.assertEqual(listing["pendingDownloads"], 0)
                later = json.loads(subprocess.check_output([sys.executable, ROOT / "scripts/archive_jma.py",
                    "drill-areas", path, hazard, DAY.isoformat(), "2026-11-28", "--find-change", "any",
                    "--match-from", "2026-11-28", "--trace-updates", "--with-previous"]))
                self.assertEqual(later, find_drill_changes(listing, "any", trace_updates=True,
                                 with_previous=True, match_from=date(2026, 11, 28)))
                linked = json.loads(subprocess.check_output([sys.executable, ROOT / "scripts/archive_jma.py",
                    "drill-areas", path, hazard, DAY.isoformat(), "2026-11-28", "--find-change", "cancellation",
                    "--issuance", "traced", "--with-issuance"]))
                self.assertEqual(linked, find_drill_changes(listing, "cancellation", issuance="traced",
                                                           with_issuance=True))
                picked = json.loads(subprocess.check_output([sys.executable, ROOT / "scripts/archive_jma.py",
                    "drill-areas", path, hazard, DAY.isoformat(), "2026-11-28", "--find-change", "cancellation",
                    "--issuance-id", issued[-1], "--with-issuance"]))
                self.assertEqual(picked, find_drill_changes(listing, "cancellation", issuance_id=issued[-1],
                                                           with_issuance=True))
                self.assertGreater(picked["matchingMunicipalities"], 0)
                unresolved = json.loads(subprocess.check_output([sys.executable, ROOT / "scripts/archive_jma.py",
                    "drill-areas", path, hazard, DAY.isoformat(), "2026-11-28", "--find-change", "any",
                    "--gap-reason", "no_initial_issuance", "--issuance", "unresolved"]))
                self.assertEqual(unresolved, find_drill_changes(listing, "any", gap_reason="no_initial_issuance"))
                summary = json.loads(subprocess.check_output([sys.executable, ROOT / "scripts/archive_jma.py",
                    "drill-areas", path, hazard, DAY.isoformat(), "2026-11-28", "--find-change", "any",
                    "--gap-summary", "--issuance", "unresolved"]))
                self.assertEqual(summary["gapSummary"]["no_initial_issuance"]["municipalities"],
                                 unresolved["matchingMunicipalities"])
                groups = listing["municipalTimelines"]
                codes = [a["code"] for group in groups for a in group["areas"]]
                self.assertEqual(len(codes), len(set(codes)))
                self.assertGreater(len(codes), len(groups))
                self.assertGreater(len(groups), 1)
                self.assertNotIn("matchingTimelines", listing)
                for wanted in ("any", "escalation", "downgrade", "cancellation"):
                    search = json.loads(subprocess.check_output([
                        sys.executable, ROOT / "scripts/archive_jma.py", "drill-areas", path, hazard,
                        DAY.isoformat(), "2026-11-28", "--find-change", wanted,
                    ]))
                    self.assertEqual(search["scannedMunicipalities"], len(codes))
                    found = {a["code"]: group["matches"] for group in search["matchingTimelines"]
                             for a in group["areas"]}
                    self.assertEqual(search["matchingMunicipalities"], len(found))
                    self.assertEqual(search["pendingDownloads"], 0)
                    expected_changes = (["escalation"] * (2 if hazard == "rain" else 1)
                                        + ["downgrade", "cancellation"])
                    expected_changes = [c for c in expected_changes if wanted in ("any", c)]
                    self.assertEqual([m["change"] for m in found[CODE]], expected_changes)
                    for match in found[CODE]:
                        self.assertEqual(set(match), {"change", "bulletin"})
                        self.assertIn(match["bulletin"], result["bulletins"])
                    context = json.loads(subprocess.check_output([
                        sys.executable, ROOT / "scripts/archive_jma.py", "drill-areas", path, hazard,
                        DAY.isoformat(), "2026-11-28", "--find-change", wanted, "--with-previous", "--trace-updates",
                    ]))
                    self.assertEqual(path.read_bytes(), original)
                    if wanted == "any":
                        for state in ("traced", "unresolved"):
                            narrowed = json.loads(subprocess.check_output([
                                sys.executable, ROOT / "scripts/archive_jma.py", "drill-areas", path, hazard,
                                DAY.isoformat(), "2026-11-28", "--find-change", wanted, "--with-previous",
                                "--issuance", state]))
                            expected_groups = []
                            for group in context["matchingTimelines"]:
                                matches = [m for m in group["matches"] if
                                           (m["updateTrace"]["issuanceId"] is None) == (state == "unresolved")]
                                if matches:
                                    expected_groups.append(dict(group, matches=matches))
                            count = sum(len(g["areas"]) for g in expected_groups)
                            if state == "unresolved":
                                for group in narrowed["matchingTimelines"]:
                                    full = next(g for g in groups if g["areas"] == group["areas"])
                                    for match in group["matches"]:
                                        gap = match.pop("issuanceGap")
                                        self.assertTrue(1 <= gap["position"] <= match["position"])
                                        source = full["bulletins"][gap["position"] - 1]
                                        self.assertEqual(gap["bulletinId"], source["id"])
                            self.assertEqual(narrowed, dict(context, issuanceFilter=state, matchingMunicipalities=count,
                                                            matchingTimelines=expected_groups))
                            self.assertEqual(path.read_bytes(), original)
                    for group in context["matchingTimelines"]:
                        for match in group["matches"]:
                            update = match.pop("updateTrace")
                            self.assertEqual(update["bulletinId"], match["bulletin"]["id"])
                            if any(area["code"] == CODE for area in group["areas"]):
                                self.assertEqual(update, trace[match["position"] - 1])
                            self.assertIn("previousLevelMismatch", match)
                            rows = next(g["bulletins"] for g in groups if g["areas"] == group["areas"])
                            index = match.pop("position") - 1
                            self.assertEqual(match["bulletin"], rows[index])
                            self.assertEqual(match.pop("precedingBulletin"), rows[index - 1] if index else None)
                            match.pop("previousLevelMismatch")
                    self.assertEqual(search, context)
                if hazard == "landslide":
                    day_one = json.loads(subprocess.check_output([
                        sys.executable, ROOT / "scripts/archive_jma.py", "drill-areas", path, hazard,
                        DAY.isoformat(), "--find-change", "cancellation",
                    ]))
                    self.assertNotIn(CODE, [a["code"] for group in day_one["matchingTimelines"]
                                            for a in group["areas"]])
                with closing(open_archive(path)) as db:
                    for group in groups:
                        for area in group["areas"]:
                            scoped = drill_history(db, hazard, area["code"], DAY, date(2026, 11, 28))
                            self.assertEqual(area, scoped["municipality"])
                            self.assertEqual(group["bulletins"], scoped["bulletins"])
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
            self.assertNotIn("omissionTimes", result)
            detail = drill_history(db, "rain", CODE, DAY, DAY, omission_times=True)
            self.assertEqual(detail.pop("omissionTimes"), [
                {"issuedAt": "2026-11-27T02:00:00+09:00", "count": 1},
            ])
            self.assertEqual(detail, result)
            grouped = drill_history(db, "rain", "0123456", DAY, DAY, allow_empty=True, omission_times=True)
            self.assertEqual(grouped.pop("omissionTimes"), [
                {"issuedAt": "2026-11-27T00:00:00+09:00", "count": 2},
                {"issuedAt": "2026-11-27T02:00:00+09:00", "count": 1},
            ])
            empty = drill_history(db, "rain", "0123456", DAY, DAY, allow_empty=True)
            self.assertEqual(grouped, empty)
            self.assertEqual(empty, {"municipality": None, "bulletins": [], "unlistedReports": 3, "pendingDownloads": 1, "retryPending": 0})
            with self.assertRaisesRegex(ValueError, "No saved rain report.*1 pending"):
                drill_history(db, "rain", "0123456", DAY, DAY)
            with self.assertRaisesRegex(ValueError, "End date precedes"):
                drill_history(db, "rain", CODE, date(2026, 11, 28), DAY)
            all_areas = drill_history(db, "rain", None, DAY, DAY)
            timelines = {a["code"]: [r["issuedAt"] for r in group["bulletins"]]
                         for group in all_areas["municipalTimelines"] for a in group["areas"]}
            self.assertEqual(all_areas["pendingDownloads"], 1)
            self.assertEqual(timelines[CODE], ["2026-11-26T15:00:00Z"])
            self.assertEqual(timelines["4720999"], ["2026-11-27T02:00:00+09:00"])
            with self.assertRaisesRegex(ValueError, "No saved rain reports.*1 pending"):
                drill_history(db, "rain", None, date(2000, 1, 1), date(2000, 1, 1))
            db.execute("UPDATE reports SET body=? WHERE url='duplicate'", (early + b"\n",))
            with self.assertRaisesRegex(ValueError, "Conflicting municipal reports"):
                drill_history(db, "rain", None, DAY, DAY)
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
            with self.assertRaisesRegex(ValueError, "normally issued"):
                drill_history(db, "rain", None, DAY, DAY)
            for ambiguous in (correction, other.replace(b"<Code>181000</Code>", b"<Code>471000</Code>"),
                              other.replace(b"1820900", CODE.encode())):
                db.execute("UPDATE reports SET body=? WHERE url='correction'", (ambiguous,))
                with self.assertRaisesRegex(ValueError, "normally issued"):
                    drill_history(db, "rain", CODE, DAY, DAY)
