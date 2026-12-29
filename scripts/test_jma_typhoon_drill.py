from contextlib import closing
import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
import zipfile
from datetime import date
from pathlib import Path
from xml.etree import ElementTree as ET

from archive_jma import open_archive, weather_snapshot
from build_jma_typhoon_drill import MEMBER, TITLE, W, build_sample, decode_report, forecast_areas, forecast_history, forecast_period, forecast_periods, forecast_selection, render

ROOT = Path(__file__).resolve().parents[1]
FIXTURE = ROOT / "test/fixtures/jma/typhoon-vpta50.zip"


class TyphoonForecastTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with zipfile.ZipFile(FIXTURE) as archive:
            cls.raw = archive.read(MEMBER)

    def test_bundled_replay_matches_entire_official_sample(self):
        sample = build_sample(FIXTURE)
        self.assertEqual(render(sample), (ROOT / "api/_lib/jma-typhoon-sample.json").read_text())
        self.assertEqual(len(sample["areas"]), 375)
        self.assertEqual(sample["issuedAt"], "2021-03-19T16:55:00+09:00")
        self.assertEqual(sample["forecastStart"], "2020-09-30T15:00:00+09:00")
        self.assertEqual(len({area["code"] for area in sample["areas"]}), 375)
        for area in sample["areas"]:
            self.assertEqual((len(area["cumulative"]), len(area["threeHourly"])), (5, 40))

    def test_periods_join_by_time_reference_and_areas_by_code(self):
        root = ET.fromstring(self.raw)
        series = root.find(f".//{W}TimeSeriesInfo")
        times = series.find(W + "TimeDefines")
        times[:] = list(reversed(times))
        for item in series.findall(W + "Item"):
            part = item.find(f".//{W}FiftyKtWindProbabilityPart")
            part[:] = list(reversed(part))
        series[:] = list(reversed(series))
        result = decode_report(ET.tostring(root), "archived.xml")
        source = json.loads((ROOT / "api/_lib/jma-typhoon-sample.json").read_text())
        self.assertEqual({a["code"]: a for a in result["areas"]}, {a["code"]: a for a in source["areas"]})

    def test_archive_history_uses_jst_issue_date_and_keeps_other_report_types(self):
        root = ET.fromstring(self.raw)
        head = root.find("{*}Head")
        head.find("{*}ReportDateTime").text = "2020-09-29T15:05:00Z"
        source = ET.tostring(root)
        head.find("{*}InfoType").text = "取消"
        cancellation = ET.tostring(root)
        head.find("{*}ReportDateTime").text = "2020-09-29T14:59:59Z"
        previous_day = ET.tostring(root)
        day = date(2020, 9, 30)
        with closing(open_archive(":memory:")) as db, db:
            for url, raw in (("a.xml", source), ("b.xml", cancellation), ("c.xml", previous_day), ("d.xml", None)):
                db.execute("INSERT INTO entries(feed,title,url) VALUES ('weather',?,?)", (TITLE, url))
                if raw:
                    db.execute("INSERT INTO reports VALUES (?,?)", (url, raw))
            documents, pending = weather_snapshot(db, TITLE)
            rows = forecast_history(documents, "460031", day, day)
        self.assertEqual(pending, 1)
        self.assertEqual([r["source"] for r in rows], ["a.xml", "b.xml"])
        self.assertEqual(rows[0]["area"]["cumulative"], [0, 93, 99, 99, 99])
        self.assertEqual(len(rows[0]["area"]["threeHourly"]), 40)
        self.assertEqual([row["sourceSha256"] for row in rows],
                         [hashlib.sha256(raw).hexdigest() for raw in (source, cancellation)])
        self.assertEqual(rows[1]["infoType"], "取消")
        self.assertIn("notice", rows[1])
        self.assertNotIn("area", rows[1])

    def test_area_index_matches_history_and_counts_unusable_reports_separately(self):
        day = date(2021, 3, 19)
        root = ET.fromstring(self.raw)
        head = root.find("{*}Head")
        head.find("{*}ReportDateTime").text = "2021-03-18T15:00:00Z"
        docs = [("normal", self.raw), ("midnight", ET.tostring(root)),
                ("damaged", self.raw.replace(b'refID="1"', b'refID="2"', 1))]
        for kind in ("取消", "訂正"):
            head.find("{*}InfoType").text = kind
            docs.append((kind, ET.tostring(root)))
        head.find("{*}ReportDateTime").text = "2021-03-19T15:00:00Z"
        docs.append(("tomorrow", ET.tostring(root)))
        result = forecast_areas(iter(docs), day, day)
        self.assertEqual((result["validatedReports"], result["metadataOnlyReports"]), (2, 3))
        areas = result["areas"]
        self.assertEqual(len(areas), 375)
        self.assertEqual([a["code"] for a in areas], sorted({a["code"] for a in areas}))
        selected, = [a for a in areas if a["code"] == "460031"]
        rows = forecast_history(docs, "460031", day, day)
        self.assertEqual(selected, {"code": "460031", "name": "種子島地方",
                                    "districtCode": "460100", "district": "鹿児島県（奄美地方除く）",
                                    "reports": sum("area" in row for row in rows)})

    def test_area_index_does_not_merge_changed_names_or_infer_missing_coverage(self):
        renamed = self.raw.replace("種子島地方".encode(), b"renamed")
        docs = [("old", self.raw), ("new", renamed)]
        areas = forecast_areas(docs, date.min, date.max)["areas"]
        self.assertEqual([(a["name"], a["reports"]) for a in areas if a["code"] == "460031"],
                         [("renamed", 1), ("種子島地方", 1)])
        self.assertEqual(forecast_areas(docs, date.min, date.min),
                         {"areas": [], "validatedReports": 0, "metadataOnlyReports": 0})
        with self.assertRaisesRegex(ValueError, "End date"):
            forecast_areas([], date.max, date.min)
        with self.assertRaisesRegex(ValueError, "broken.xml"):
            forecast_areas([("broken.xml", b"<")], date.min, date.max)

    def test_period_index_counts_exact_windows_and_preserves_availability(self):
        day = date(2021, 3, 19)
        valid = forecast_history([("original", self.raw)], "460031", day, day)[0]
        equivalent = dict(valid, forecastStart="2020-09-30T06:00:00Z")
        shifted = dict(valid, forecastStart="2020-09-30T09:00:00Z")
        shifted["area"] = dict(valid["area"], threeHourly=[0] * 40)
        omitted = forecast_history([("elsewhere", self.raw)], "000000", day, day)[0]
        reports = [shifted, omitted, equivalent, {"infoType": "取消"}, valid]
        index = forecast_periods(reports)
        self.assertEqual(index["unavailableReports"], 2)
        periods = index["periodsJst"]
        self.assertEqual([row["reports"] for row in periods], [2] + [3] * 39 + [1])
        self.assertEqual(periods[0]["start"], "2020-09-30T15:00:00+09:00")
        self.assertEqual(periods[-1]["end"], "2020-10-05T18:00:00+09:00")
        for row in periods:
            result = forecast_period(reports, row["start"])
            self.assertEqual(result["periodJst"]["end"], row["end"])
            self.assertEqual(sum(r["periodStatus"] == "reported" for r in result["reports"]), row["reports"])
        self.assertEqual(forecast_periods([]), {"periodsJst": [], "unavailableReports": 0})
        self.assertEqual(forecast_periods([omitted]), {"periodsJst": [], "unavailableReports": 1})
        for invalid in ("9999-12-31T12:00Z", "2020-09-30T06:00:00.1Z"):
            with self.assertRaises(ValueError):
                forecast_periods([dict(valid, forecastStart=invalid)])

    def test_one_window_across_shifted_forecasts_notices_and_omissions(self):
        day = date(2021, 3, 19)
        valid = forecast_history([("original", self.raw)], "460031", day, day)[0]
        shifted = dict(valid, forecastStart="2020-09-30T09:00:00Z", source="shifted")
        shifted["area"] = dict(valid["area"], threeHourly=[0] + [77] * 39)
        cancellation = self.raw.replace("<InfoType>発表".encode(), "<InfoType>取消".encode())
        notice = forecast_history([("cancel", cancellation)], "460031", day, day)[0]
        omitted = forecast_history([("other", self.raw)], "000000", day, day)[0]
        selected = forecast_period([valid, shifted, notice, omitted], "2020-09-30T09:00Z")
        self.assertEqual(selected["periodJst"], {"start": "2020-09-30T18:00:00+09:00",
                                                "end": "2020-09-30T21:00:00+09:00"})
        first, second, third, last = selected["reports"]
        self.assertEqual(first["probabilityPercent"], valid["area"]["threeHourly"][1])
        self.assertEqual(second["probabilityPercent"], 0)
        self.assertEqual(second["periodStatus"], "reported")
        self.assertEqual(first["sourceSha256"], valid["sourceSha256"])
        self.assertNotIn("threeHourly", first["area"])
        self.assertNotIn("cumulative", first["area"])
        self.assertEqual(third["infoType"], "取消")
        for row in (third, last):
            self.assertEqual(row["periodStatus"], "unavailable")
            self.assertNotIn("probabilityPercent", row)
            self.assertIn("notice", row)
        for value in ("2020-09-30T14:59+09:00", "2020-09-30T16:00+09:00", "2020-10-05T15:00+09:00"):
            row = forecast_period([valid], value)["reports"][0]
            self.assertEqual(row["periodStatus"], "no_exact_window")
            self.assertNotIn("probabilityPercent", row)
        final = forecast_period([valid], "2020-10-05T12:00+09:00")["reports"][0]
        self.assertEqual(final["probabilityPercent"], valid["area"]["threeHourly"][39])
        for invalid in ("2020-09-30", "2020-09-30T15:00", "2020-09-30T15:00+08:60",
                        "2020-09-30T15:00:00.0000001Z", "9999-12-31T23:59Z"):
            with self.assertRaises(ValueError):
                forecast_period([], invalid)

    def test_window_index_reconciles_shifted_tables_and_respects_cross_group_barriers(self):
        day = date(2021, 3, 19)
        row = forecast_history([("one", self.raw)], "460031", day, day)[0]
        def saved(i, start, values):
            area = dict(row["area"], threeHourly=values)
            return dict(row, source=str(i), issuedAt=f"2021-03-19T10:0{i}:00Z", area=area,
                        forecastStart="2020-09-30T" + start)
        a = saved(1, "06:00Z", [5, 10, 20])
        b = saved(2, "18:00+09:00", [0, 20, 30])
        c = saved(3, "12:00Z", [40, 20, 0])
        notice = {"eventId": None, "status": "通常", "notice": "unknown"}
        rows = [a, dict(a, eventId="other"), b, c, notice, saved(4, "12:00Z", [25, 25, 25])]
        plain = forecast_selection(rows, list_periods=True)
        changes = forecast_selection(rows, list_periods=True, compare_previous=True)
        self.assertEqual(changes["unavailableReports"], 1)
        self.assertEqual([r["comparisons"] for r in changes["periodsJst"]], [
            dict(higher=0, lower=0, unchanged=0, uncompared=2),
            dict(higher=0, lower=1, unchanged=0, uncompared=2),
            dict(higher=1, lower=0, unchanged=1, uncompared=3),
            dict(higher=0, lower=1, unchanged=0, uncompared=2),
            dict(higher=0, lower=0, unchanged=0, uncompared=2)])
        grouped = forecast_selection(rows, list_periods=True, compare_previous=True, by_event=True)
        for index, window in enumerate(changes["periodsJst"]):
            largest = window.pop("largestChanges")
            totals = window.pop("comparisons")
            self.assertEqual(window, plain["periodsJst"][index])
            self.assertEqual(sum(totals.values()), window["reports"])
            exact = forecast_selection(rows, period_start=window["start"], compare_previous=True)
            self.assertEqual(largest, exact["comparisonSummary"]["largestChanges"])
            for field in ("higher", "lower", "unchanged"):
                self.assertEqual(totals[field], exact["comparisonSummary"][field])
                self.assertEqual(totals[field], sum(p["comparisons"][field] for group in grouped["eventGroups"]
                                                   for p in group["periodsJst"] if p["start"] == window["start"]))
        self.assertEqual(grouped["eventGroups"][0]["periodsJst"][2]["comparisons"]["uncompared"], 2)
        self.assertEqual(grouped["eventGroups"][-1]["unavailableReports"], 1)
        self.assertEqual(forecast_selection([], list_periods=True, compare_previous=True), forecast_periods([]))
        for start in ("07:00Z", "06:00Z"):
            previous = saved(1, "09:00Z", [10, 20])
            newer = saved(2, start, [0, 15])
            windows = forecast_selection([previous, newer], list_periods=True, compare_previous=True)["periodsJst"]
            self.assertEqual(sum(r["comparisons"]["higher"] for r in windows), int(start == "06:00Z"))
            self.assertEqual(sum(r["comparisons"]["lower"] for r in windows), 0)

    def test_index_keeps_signed_ties_and_original_positions_per_event(self):
        day = date(2021, 3, 19)
        row = forecast_history([("one", self.raw)], "460031", day, day)[0]
        def sample(i, event, value):
            return dict(row, eventId=event, source=str(i), issuedAt=f"2021-03-19T10:0{i}:00Z",
                        area=dict(row["area"], threeHourly=[value, 0]))
        rows = [sample(1, "a", 20), sample(2, "b", 30), sample(3, "a", 15),
                sample(4, "b", 24), sample(5, "a", 25), sample(6, "a", 15)]
        windows = forecast_selection(rows, list_periods=True, compare_previous=True)["periodsJst"]
        ties = [dict(archivePosition=5, previousArchivePosition=3, changePoints=10),
                dict(archivePosition=6, previousArchivePosition=5, changePoints=-10)]
        self.assertEqual(windows[0]["largestChanges"], ties)
        self.assertEqual(windows[1]["largestChanges"], [])
        groups = forecast_selection(rows, list_periods=True, compare_previous=True, by_event=True)["eventGroups"]
        self.assertEqual(groups[0]["periodsJst"][0]["largestChanges"], ties)
        self.assertEqual(groups[1]["periodsJst"][0]["largestChanges"],
                         [dict(archivePosition=4, previousArchivePosition=2, changePoints=-6)])
        for window in windows:
            detail = forecast_selection(rows, period_start=window["start"], by_event=True, compare_previous=True)
            for group, selected in zip(groups, detail["eventGroups"]):
                period = next(p for p in group["periodsJst"] if p["start"] == window["start"])
                self.assertEqual(period["largestChanges"], selected["comparisonSummary"]["largestChanges"])

    def test_filter_compares_absolute_changes_and_preserves_groups(self):
        day = date(2021, 3, 19)
        row = forecast_history([("one", self.raw)], "460031", day, day)[0]
        def sample(i, event, values):
            return dict(row, eventId=event, source=str(i), issuedAt=f"2021-03-19T10:0{i}:00Z",
                        area=dict(row["area"], threeHourly=values))
        rows = [sample(1, "a", [10, 20, 0, 0, 2]), sample(2, "b", [12]),
                sample(3, "a", [0, 29, 10, 100, 2]), {"eventId": "a", "status": "通常", "notice": "cancel"}]
        options = dict(list_periods=True, compare_previous=True)
        full = forecast_selection(rows, **options)["periodsJst"]
        result = forecast_selection(rows, min_change_points=10, **options)
        self.assertEqual(result, dict(periodsJst=[full[0], full[2], full[3]], unavailableReports=1,
                                      minChangePoints=10, omittedPeriods=2))
        groups = forecast_selection(rows, by_event=True, min_change_points=100, **options)["eventGroups"]
        self.assertEqual(groups[0]["archivePositions"], [1, 3, 4])
        self.assertEqual(groups[0]["periodsJst"], [full[3]])
        self.assertEqual(groups[0]["unavailableReports"], 1)
        self.assertEqual(groups[1]["periodsJst"], [])
        self.assertEqual(groups[1]["omittedPeriods"], 1)
        for invalid in (True, 0, -1, 101, 1.2):
            with self.assertRaises(ValueError):
                forecast_selection([], min_change_points=invalid, **options)
        with self.assertRaises(ValueError):
            forecast_selection([], min_change_points=1, list_periods=True)
        with self.assertRaises(ValueError):
            forecast_periods([], min_change_points=1)

    def test_exact_period_deltas_preserve_archive_positions_and_do_not_bridge_notices(self):
        day = date(2021, 3, 19)
        row = forecast_history([("one", self.raw)], "460031", day, day)[0]
        start = "2020-09-30T06:00Z"

        def sample(i, probability):
            area = dict(row["area"], threeHourly=[probability] * 40)
            return dict(row, source=str(i), issuedAt=f"2021-03-19T10:0{i}:00Z", area=area)

        a, b, c, d = sample(1, 0), sample(2, 25), sample(3, 25), sample(4, 0)
        reports = [a, dict(a, eventId="another"), dict(a, status="試験"), b, c, d]
        groups = forecast_selection(reports, period_start=start, by_event=True, compare_previous=True)["eventGroups"]
        self.assertEqual([r["comparison"] for r in groups[0]["reports"]], [
            {"reason": "no_baseline"}, {"previousArchivePosition": 1, "changePoints": 25},
            {"previousArchivePosition": 4, "changePoints": 0}, {"previousArchivePosition": 5, "changePoints": -25}])
        self.assertEqual(groups[2]["reports"][0]["comparison"], {"reason": "non_routine"})
        self.assertEqual(groups[0]["comparisonSummary"], {
            "higher": 1, "lower": 1, "unchanged": 1, "skippedByReason": {"no_baseline": 1},
            "largestChanges": [{"archivePosition": 4, "previousArchivePosition": 1, "changePoints": 25},
                               {"archivePosition": 6, "previousArchivePosition": 5, "changePoints": -25}]})
        self.assertEqual(groups[2]["comparisonSummary"]["skippedByReason"], {"non_routine": 1})
        summary = forecast_selection([a, sample(2, 1), c, sample(4, 23)], period_start=start,
                                     compare_previous=True)["comparisonSummary"]
        self.assertEqual(summary["largestChanges"],
                         [{"archivePosition": 3, "previousArchivePosition": 2, "changePoints": 24}])
        self.assertEqual(summary["higher"], 2)
        for series in ([], [b, c]):
            summary = forecast_selection(series, period_start=start, compare_previous=True)["comparisonSummary"]
            self.assertEqual(summary["largestChanges"], [])
            self.assertEqual(summary["unchanged"], int(bool(series)))
        self.assertNotIn("comparison", a)
        notice = {k: v for k, v in b.items() if k != "area"}
        for barrier, reason in (
                (dict(notice, eventId=" "), "no_baseline"), (dict(notice, status=None), "no_baseline"),
                (dict(notice, infoType="取消"), "previous_unreported"),
                (dict(b, forecastStart="2020-09-30T07:00Z"), "previous_unreported"),
                (dict(b, storm="other"), "identity_changed"),
                (dict(b, area=dict(b["area"], district="other")), "identity_changed"),
                (dict(b, issuedAt="2021-03-19T19:03:00+09:00"), "not_distinct_issuances"),
                (dict(b, source=c["source"]), "not_distinct_issuances")):
            with self.subTest(reason=reason):
                rows = forecast_selection([a, barrier, c, d], period_start=start, compare_previous=True)["reports"]
                self.assertEqual(rows[2]["comparison"], {"reason": reason})
                self.assertEqual(rows[3]["comparison"], {"previousArchivePosition": 3, "changePoints": -25})
        with self.assertRaisesRegex(ValueError, "requires --period-start"):
            forecast_selection([], compare_previous=True)

    def test_grouped_windows_isolate_events_statuses_and_unidentified_notices(self):
        day = date(2021, 3, 19)
        row = forecast_history([("one", self.raw)], "460031", day, day)[0]
        row = dict(row, eventId="001", status="通常", area=dict(row["area"], threeHourly=[0] * 40))
        notice = {"eventId": "001", "status": "通常", "infoType": "取消", "notice": "metadata only"}
        reports = [row, dict(row, eventId="1"), dict(row, status="試験"), notice,
                   dict(notice, eventId=" "), dict(notice, eventId=" "), dict(notice, status=None),
                   dict(row, forecastStart="2020-09-30T18:00:00+09:00")]
        groups = forecast_selection(reports, by_event=True)["eventGroups"]
        self.assertEqual([g["archivePositions"] for g in groups], [[1, 4, 8], [2], [3], [5], [6], [7]])
        self.assertEqual(groups[0]["reports"], [row, notice, reports[-1]])
        index = forecast_selection(reports, list_periods=True, by_event=True)["eventGroups"]
        self.assertEqual(len(index[0]["periodsJst"]), 41)
        self.assertEqual(index[0]["unavailableReports"], 1)
        self.assertEqual([r["reports"] for r in index[0]["periodsJst"][:2]], [1, 2])
        self.assertEqual(index[3]["periodsJst"], [])
        self.assertEqual(index[3]["unavailableReports"], 1)
        result = forecast_selection(reports, period_start="2020-09-30T06:00Z", by_event=True)
        self.assertEqual(result["periodJst"]["start"], row["forecastStart"])
        selected = result["eventGroups"][0]["reports"]
        self.assertEqual([r["periodStatus"] for r in selected], ["reported", "unavailable", "no_exact_window"])
        self.assertEqual(selected[0]["probabilityPercent"], 0)
        self.assertTrue(all("probabilityPercent" not in r for r in selected[1:]))
        self.assertEqual(forecast_selection([], by_event=True), {"eventGroups": []})
        with self.assertRaises(ValueError):
            forecast_selection([], period_start="invalid", by_event=True)

    def test_area_command_uses_read_only_product_snapshot_and_single_day(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "test archive.sqlite"
            with closing(open_archive(path)) as db, db:
                for url, title in (("source", TITLE), ("pending", TITLE), ("other", "other")):
                    db.execute("INSERT INTO entries(feed,title,url) VALUES ('weather',?,?)", (title, url))
                db.execute("INSERT INTO reports VALUES ('source',?)", (self.raw,))
            original = path.read_bytes()

            def run(*args):
                return json.loads(subprocess.check_output(
                    [sys.executable, str(ROOT / "scripts/archive_jma.py"), args[0], str(path), *args[1:]],
                    stderr=subprocess.PIPE))

            empty = run("typhoon-areas", "2021-03-18")
            self.assertEqual(empty, {"areas": [], "validatedReports": 0, "metadataOnlyReports": 0,
                                     "pendingDownloads": 1, "retryPending": 0, "oldestRetryAttemptJst": None})
            index = run("typhoon-areas", "2021-03-18", "2021-03-19")
            self.assertEqual(len(index["areas"]), 375)
            self.assertEqual(index["pendingDownloads"], 1)
            first = index["areas"][0]
            history = run("typhoon-history", first["code"], "2021-03-19")
            self.assertEqual(history["reports"][0]["area"]["name"], first["name"])
            self.assertEqual(history["pendingDownloads"], 1)
            windows = run("typhoon-history", first["code"], "2021-03-19", "--list-periods")
            self.assertEqual(windows["areaCode"], first["code"])
            self.assertEqual(windows["pendingDownloads"], 1)
            self.assertEqual(len(windows["periodsJst"]), 40)
            self.assertNotIn("reports", windows)
            compared = run("typhoon-history", first["code"], "2021-03-19", "--list-periods", "--compare-previous")
            for window in compared["periodsJst"]:
                self.assertEqual(window.pop("largestChanges"), [])
                self.assertEqual(window.pop("comparisons"), dict(higher=0, lower=0, unchanged=0, uncompared=1))
            self.assertEqual(compared, windows)
            filtered = run("typhoon-history", first["code"], "2021-03-19", "--list-periods",
                           "--compare-previous", "--min-change-points", "1")
            self.assertEqual(filtered, dict(windows, periodsJst=[], minChangePoints=1, omittedPeriods=40))
            for flags in (["--min-change-points", "1"], ["--list-periods", "--min-change-points", "2"],
                          ["--list-periods", "--compare-previous", "--min-change-points", "101"]):
                with self.assertRaises(subprocess.CalledProcessError) as error:
                    run("typhoon-history", first["code"], "2021-03-19", *flags)
                self.assertEqual(error.exception.returncode, 2)
                self.assertIn(b"--min-change-points", error.exception.stderr)
            start = windows["periodsJst"][0]["start"]
            with self.assertRaises(subprocess.CalledProcessError) as error:
                subprocess.check_output([sys.executable, str(ROOT / "scripts/archive_jma.py"), "typhoon-history",
                                         str(path), first["code"], "2021-03-19", "--list-periods",
                                         "--period-start", start], stderr=subprocess.PIPE)
            self.assertEqual(error.exception.returncode, 2)
            self.assertIn(b"--list-periods", error.exception.stderr)
            single = run("typhoon-history", first["code"], "2021-03-19", "--period-start", start)
            self.assertEqual(single["pendingDownloads"], 1)
            self.assertNotIn("comparison", single["reports"][0])
            compared = run("typhoon-history", first["code"], "2021-03-19", "--period-start", start, "--compare-previous")
            self.assertEqual(compared["reports"][0].pop("comparison"), {"reason": "no_baseline"})
            self.assertEqual(compared.pop("comparisonSummary"), {
                "higher": 0, "lower": 0, "unchanged": 0, "skippedByReason": {"no_baseline": 1},
                "largestChanges": []})
            self.assertEqual(compared, single)
            with self.assertRaises(subprocess.CalledProcessError) as error:
                subprocess.check_output([sys.executable, str(ROOT / "scripts/archive_jma.py"), "typhoon-history",
                                         str(path), first["code"], "2021-03-19", "--compare-previous"], stderr=subprocess.PIPE)
            self.assertEqual(error.exception.returncode, 2)
            self.assertIn(b"requires --period-start", error.exception.stderr)
            for flags, baseline in (([], history), (["--list-periods"], windows), (["--period-start", start], single)):
                grouped = run("typhoon-history", first["code"], "2021-03-19", "--by-event", *flags)
                group, = grouped.pop("eventGroups")
                self.assertEqual(group.pop("archivePositions"), [1])
                for field in ("status", "eventId"):
                    self.assertEqual(group.pop(field), history["reports"][0][field])
                self.assertEqual({**grouped, **group}, baseline)
            self.assertEqual(single["reports"][0]["probabilityPercent"],
                             history["reports"][0]["area"]["threeHourly"][0])
            self.assertEqual(path.read_bytes(), original)

    def test_typhoon_retry_counts_are_product_wide_and_exclude_saved_or_unrelated_entries(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "archive.sqlite"
            with closing(open_archive(path)) as db, db:
                db.executemany("INSERT INTO entries VALUES (?,?,?,?)", [
                    ("weather", TITLE, "waiting", 0), ("weather", TITLE, "later", 120),
                    ("weather", TITLE, "earlier", 60), ("weather", TITLE, "saved", 20),
                    ("weather", "other", "unrelated", 10), ("volcano", TITLE, "another feed", 1),
                ])
                db.execute("INSERT INTO reports VALUES ('saved',?)", (self.raw,))

            def run(*args):
                return json.loads(subprocess.check_output(
                    [sys.executable, str(ROOT / "scripts/archive_jma.py"), args[0], str(path),
                     *args[1:], "2021-03-18"]))

            original = path.read_bytes()
            for result in (run("typhoon-areas"), run("typhoon-history", "460031")):
                self.assertEqual(result["pendingDownloads"], 3)
                self.assertEqual(result["retryPending"], 2)
                self.assertEqual(result["oldestRetryAttemptJst"], "1970-01-01T09:01:00.000+09:00")
            self.assertEqual(path.read_bytes(), original)

            with closing(open_archive(path)) as db, db:
                db.execute("UPDATE entries SET attempted=1e30 WHERE url IN ('earlier','later')")
            result = run("typhoon-history", "460031")
            self.assertEqual(result["retryPending"], 2)
            self.assertIsNone(result["oldestRetryAttemptJst"])

    def test_archive_never_substitutes_a_different_area_or_an_invalid_table(self):
        docs = [("sample", self.raw)]
        row, = forecast_history(docs, "999999", date.min, date.max)
        self.assertIn("absent", row["notice"])
        self.assertEqual(row["sourceSha256"], hashlib.sha256(self.raw).hexdigest())
        damaged = self.raw.replace(b'refID="1"', b'refID="2"', 1)
        row, = forecast_history([("bad-values", damaged)], "460031", date.min, date.max)
        self.assertIn("No validated forecast table", row["notice"])
        self.assertEqual(row["sourceSha256"], hashlib.sha256(damaged).hexdigest())
        self.assertNotIn("area", row)
        with self.assertRaisesRegex(ValueError, "six-digit"):
            forecast_history(docs, "46", date.min, date.max)
        with self.assertRaisesRegex(ValueError, "End date"):
            forecast_history(docs, "460031", date.max, date.min)

    def test_equivalent_offsets_and_invalid_local_times(self):
        root = ET.fromstring(self.raw)
        cumulative = root.find(f".//{W}MeteorologicalInfo[@type='台風の暴風域に入る確率（1日積算）']/{W}DateTime")
        cumulative.text = "2020-09-30T06:00:00+00:00"
        result = decode_report(ET.tostring(root), "archived.xml")
        self.assertEqual(result["areas"], build_sample(FIXTURE)["areas"])
        first = root.find(f".//{W}TimeDefine/{W}DateTime")
        first.text = "2020-09-30T15:00:00"
        with self.assertRaisesRegex(ValueError, "timezone offset"):
            decode_report(ET.tostring(root), "invalid.xml")

    def test_rejects_cancellations_unknown_formats_and_incomplete_periods(self):
        for original, replacement in [
            (b"1.4_0", b"2.0_0"), ("<InfoType>発表", "<InfoType>取消"),
            (b'refID="1"', b'refID="2"'), (b'unit="%"', b'unit="m/s"'),
            (b"PT24H", b"PT48H"), (b"PT3H", b"PT6H"),
            (b"<Code>011011", b"<Code>999999"),
        ]:
            with self.subTest(original=original):
                if isinstance(original, str):
                    original, replacement = original.encode(), replacement.encode()
                changed = self.raw.replace(original, replacement, 1)
                self.assertNotEqual(changed, self.raw)
                with self.assertRaises(ValueError):
                    decode_report(changed, "invalid.xml")
