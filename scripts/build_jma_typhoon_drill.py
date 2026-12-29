"""Extract JMA's published VPTA50 probability sample for the offline drill console."""
import argparse
import hashlib
import json
import re
import sys
import zipfile
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path
from xml.etree import ElementTree as ET

from inspect_jma import HEAD, WEATHER as W, inspect_document, parse_xml

MEMBER = "76_01_01_200630_VPTA50.xml"
DIGEST = "28a3d4aebea47cf494f54b870facb808c87e62425cbb1dea0b39a293d498aa6e"
TITLE = "台風の暴風域に入る確率"
PROB = f"{W}Kind/{W}Property/{W}FiftyKtWindProbabilityPart/{W}FiftyKtWindProbability"


def child(parent, path):
    nodes = parent.findall(path)
    if len(nodes) != 1:
        raise ValueError(f"Expected one XML element {path}")
    return nodes[0]


def field(parent, name, namespace=W):
    text = child(parent, namespace + name).text
    if not text:
        raise ValueError(f"Missing {name} value")
    return text


def instant(value):
    parsed = datetime.fromisoformat(value)
    if parsed.tzinfo is None:
        raise ValueError(f"Expected a timezone offset on {value}")
    return parsed


def percent(node):
    if node.get("unit") != "%" or not (node.text or "").isdigit() or not 0 <= int(node.text) <= 100:
        raise ValueError("Expected an integer storm-zone probability in percent")
    return int(node.text)


def area_records(group):
    records = {}
    for item in group.findall(W + "Item"):
        area = child(item, W + "Area")
        code = field(area, "Code")
        if not re.fullmatch(r"[0-9]{6}", code):
            raise ValueError(f"Unexpected forecast area code {code}")
        if code in records:
            raise ValueError(f"Duplicate forecast area {code}")
        place = {"code": code, "name": field(area, "Name"),
                 "district": field(area, "Prefecture"), "districtCode": field(area, "PrefectureCode")}
        records[code] = place, item.findall(PROB)
    return records


def build_sample(archive):
    with zipfile.ZipFile(archive) as source:
        raw = source.read(MEMBER)
    if hashlib.sha256(raw).hexdigest() != DIGEST:
        raise ValueError(f"Unexpected source bytes for {MEMBER}")
    return decode_report(raw, MEMBER)


def decode_report(raw, filename):
    """Decode a complete, named-storm issuance. Correction/cancellation needs separate semantics."""
    return decode_forecast(parse_xml(raw), filename, hashlib.sha256(raw).hexdigest())


def decode_forecast(root, filename, digest):
    report = inspect_document(root)
    kind = (report.get("title"), report.get("infoKind"), report.get("infoKindVersion"), report.get("infoType"))
    if kind != (TITLE, TITLE, "1.4_0", "発表"):
        raise ValueError("Expected a VPTA50 1.4_0 issuance")
    head = child(root, HEAD + "Head")
    start = field(head, "TargetDateTime", HEAD)
    issued = field(head, "ReportDateTime", HEAD)
    instant(issued)
    forecast_start = instant(start)
    if head.findtext(HEAD + "TargetDuration") != "PT120H":
        raise ValueError("Expected a 120-hour forecast")

    group = child(root, f"{W}Body/{W}MeteorologicalInfos[@type='台風情報']")
    storm = child(group, f"{W}MeteorologicalInfo[@type='台風呼称']/"
                         f"{W}Item/{W}Kind/{W}Property/{W}TyphoonNamePart")
    series = child(group, W + "TimeSeriesInfo")
    definitions = child(series, W + "TimeDefines").findall(W + "TimeDefine")
    periods = [(instant(field(time, "DateTime")), time) for time in definitions]
    periods.sort(key=lambda period: period[0])
    refs = [time.get("timeId") for _, time in periods]
    if not all(refs) or len(set(refs)) != 40 or len(refs) != 40:
        raise ValueError("Expected 40 distinct three-hour windows")
    for i, (begins, time) in enumerate(periods):
        expected = forecast_start + timedelta(hours=3 * i)
        if time.findtext(W + "Duration") != "PT3H" or begins != expected:
            raise ValueError("Unexpected three-hour forecast window")

    areas = {}
    for code, (place, values) in area_records(series).items():
        by_ref = {v.get("refID"): percent(v) for v in values}
        if len(values) != len(refs) or set(by_ref) != set(refs):
            raise ValueError(f"Missing or duplicate forecast period for {code}")
        areas[code] = {**place, "cumulative": [], "threeHourly": [by_ref[r] for r in refs]}

    if not areas:
        raise ValueError("Missing regional forecast values")

    for days in range(1, 6):
        cumulative = child(group, f"{W}MeteorologicalInfo[@type='{TITLE}（{days}日積算）']")
        if instant(field(cumulative, "DateTime")) != forecast_start or cumulative.findtext(W + "Duration") != f"PT{24 * days}H":
            raise ValueError("Unexpected cumulative forecast period")
        records = area_records(cumulative)
        if records.keys() != areas.keys():
            raise ValueError("Inconsistent cumulative area coverage")
        for code, (place, values) in records.items():
            if any(areas[code][key] != val for key, val in place.items()) or len(values) != 1:
                raise ValueError(f"Unexpected cumulative forecast for {code}")
            areas[code]["cumulative"].append(percent(values[0]))
    return {
        "sourceFile": filename, "sourceSha256": digest,
        "status": report["status"], "infoKindVersion": report["infoKindVersion"],
        "issuedAt": issued, "forecastStart": start,
        "eventId": field(head, "EventID", HEAD), "serial": field(head, "Serial", HEAD),
        "storm": field(storm, "Name"), "areas": list(areas.values()),
    }


def _forecast_reports(documents, start, end):
    """Yield each in-range report with its validated table or a metadata-only notice."""
    if end < start:
        raise ValueError("End date precedes start date")
    for source, raw in documents:
        try:
            root = parse_xml(raw)
            report = inspect_document(root)
            if report.get("title") != TITLE or report.get("infoKind") != TITLE:
                raise ValueError("Archive title does not match the typhoon wind probability product")
            issued = instant(report["reportedAt"] or "")
            if not start <= issued.astimezone(timezone(timedelta(hours=9))).date() <= end:
                continue
            head = child(root, HEAD + "Head")
            row = {"source": source, "sourceSha256": hashlib.sha256(raw).hexdigest(),
                   "issuedAt": report["reportedAt"], "infoType": report["infoType"],
                   "status": report["status"], "infoKindVersion": report["infoKindVersion"],
                   "eventId": head.findtext(HEAD + "EventID"), "serial": head.findtext(HEAD + "Serial")}
            decoded = None
            if report["status"] != "通常" or report["infoType"] != "発表":
                row["notice"] = "Report metadata only. Area coverage and probabilities have not been evaluated."
            elif report["infoKindVersion"] != "1.4_0" or head.findtext(HEAD + "TargetDuration") != "PT120H":
                row["notice"] = "This forecast format is not supported. Area coverage is unknown."
            else:
                # Some products sharing this title have a different body (for example a final report).
                # Retain their issue metadata even when there is no usable probability table.
                try:
                    decoded = decode_forecast(root, source, row["sourceSha256"])
                except ValueError as exc:
                    row["notice"] = f"No validated forecast table: {exc}."
        except (ET.ParseError, ValueError) as exc:
            raise ValueError(f"{source}: {exc}") from exc
        yield issued, row, decoded


def forecast_areas(documents, start, end):
    """Count historical tables by area identity without retaining probability arrays."""
    counts = Counter()
    validated = metadata = 0
    for _, _, decoded in _forecast_reports(documents, start, end):
        if decoded is None:
            metadata += 1
            continue
        validated += 1
        for area in decoded["areas"]:
            counts[area["code"], area["name"], area["districtCode"], area["district"]] += 1
    areas = [{"code": code, "name": name, "districtCode": district_code,
              "district": district, "reports": count}
             for (code, name, district_code, district), count in sorted(counts.items())]
    return {"areas": areas, "validatedReports": validated, "metadataOnlyReports": metadata}


def forecast_history(documents, code, start, end):
    """Historical product log. Only project a matching area's fully validated issuance."""
    if not re.fullmatch(r"[0-9]{6}", code):
        raise ValueError("Expected a six-digit JMA forecast area code")
    rows = []
    for issued, row, decoded in _forecast_reports(documents, start, end):
        if decoded is not None:
            row["storm"] = decoded["storm"]
            area = next((a for a in decoded["areas"] if a["code"] == code), None)
            if area is None:
                row["notice"] = "The selected area is absent from this forecast."
            else:
                row.update(area=area, forecastStart=decoded["forecastStart"])
        rows.append((issued, row["source"], row))
    rows.sort(key=lambda item: (item[0], item[1]))
    return [row for _, _, row in rows]


def record_largest(largest, position, base, delta):
    """Keep all nonzero ties in archive order, including decreases."""
    if not delta:
        return
    peak = abs(largest[0]["changePoints"]) if largest else 0
    if abs(delta) > peak:
        largest.clear()
    if abs(delta) >= peak:
        largest.append({"archivePosition": position, "previousArchivePosition": base, "changePoints": delta})


def validate_change_filter(min_change_points, list_periods, compare_previous):
    if min_change_points is not None:
        if not (list_periods and compare_previous):
            raise ValueError("--min-change-points requires --list-periods and --compare-previous")
        if type(min_change_points) is not int or not 1 <= min_change_points <= 100:
            raise ValueError("--min-change-points must be an integer from 1 to 100")


def forecast_periods(reports, baselines=None, positions=None, min_change_points=None):
    """Index exact area windows across saved reports, irrespective of their published value."""
    validate_change_filter(min_change_points, True, baselines is not None)
    counts = Counter()
    changes = {}
    peaks = {}
    unavailable = 0
    step = timedelta(hours=3)
    jst = timezone(timedelta(hours=9))
    for index, report in enumerate(reports):
        if "area" not in report:
            unavailable += 1
            continue
        try:
            start = instant(report["forecastStart"]).astimezone(jst)
            if start.microsecond:
                raise ValueError("Expected a whole-second forecast period start")
            baseline = baselines[index] if baselines is not None else None
            earlier, offset = (), 0
            if baseline is not None:
                base, prior = baseline
                offset, remainder = divmod(start - instant(prior["forecastStart"]), step)
                if not remainder:
                    earlier = prior["area"]["threeHourly"]
            for i, value in enumerate(report["area"]["threeHourly"]):
                counts[start] += 1
                if 0 <= i + offset < len(earlier):
                    delta = value - earlier[i + offset]
                    position = positions[index] if positions is not None else index + 1
                    record_largest(peaks.setdefault(start, []), position, base, delta)
                    totals = changes.setdefault(start, {"higher": 0, "lower": 0, "unchanged": 0})
                    totals["higher" if delta > 0 else "lower" if delta < 0 else "unchanged"] += 1
                start += step
        except OverflowError as exc:
            raise ValueError("Invalid forecast period range") from exc
    periods = []
    for start, count in sorted(counts.items()):
        period = {"start": start.isoformat(), "end": (start + step).isoformat(), "reports": count}
        if baselines is not None:
            totals = changes.get(start, {"higher": 0, "lower": 0, "unchanged": 0})
            period["largestChanges"] = peaks.get(start, [])
            period["comparisons"] = {**totals, "uncompared": count - sum(totals.values())}
        periods.append(period)
    result = {"periodsJst": periods, "unavailableReports": unavailable}
    if min_change_points is not None:
        # Filter after all comparisons so hidden periods cannot change the baseline.
        kept = [p for p in periods if p["largestChanges"]
                and abs(p["largestChanges"][0]["changePoints"]) >= min_change_points]
        result.update(periodsJst=kept, minChangePoints=min_change_points, omittedPeriods=len(periods) - len(kept))
    return result


def forecast_period(reports, period_start):
    """Select one exact three-hour window from each saved area forecast, without interpolation."""
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(?::[0-9]{2})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])",
                        period_start):
        raise ValueError("Use an ISO forecast period start with a time zone, e.g. 2020-09-30T15:00:00+09:00")
    step = timedelta(hours=3)
    try:
        start = instant(period_start).astimezone(timezone(timedelta(hours=9)))
        end = start + step
    except (ValueError, OverflowError) as exc:
        raise ValueError("Invalid forecast period start") from exc

    rows = []
    for report in reports:
        row = dict(report)
        if "area" not in report:
            row["periodStatus"] = "unavailable"
        else:
            area = report["area"]
            row["area"] = {key: area[key] for key in AREA_FIELDS}
            index, remainder = divmod(start - instant(report["forecastStart"]), step)
            if not remainder and 0 <= index < len(area["threeHourly"]):
                row["periodStatus"] = "reported"
                row["probabilityPercent"] = area["threeHourly"][index]
            else:
                row["periodStatus"] = "no_exact_window"
        rows.append(row)
    return {"periodJst": {"start": start.isoformat(), "end": end.isoformat()}, "reports": rows}


AREA_FIELDS = ("code", "name", "districtCode", "district")


def comparison_bases(rows):
    """Return the previous comparable archive position or a reason, before any grouping."""
    previous = {}
    for position, row in enumerate(rows, 1):
        event, status = row.get("eventId"), row.get("status")
        if not (event or "").strip():
            previous.clear()
            yield "unknown_event"
            continue
        if not (status or "").strip():
            previous.pop(event, None)
            yield "unknown_status"
            continue
        if status != "通常":
            yield "non_routine"
            continue
        prior = previous.get(event)
        previous[event] = position, row
        if "area" not in row or row.get("periodStatus", "reported") != "reported" or row["infoType"] != "発表":
            yield "unreported"
        elif prior is None:
            yield "no_baseline"
        else:
            index, old = prior
            if "area" not in old or old.get("periodStatus", "reported") != "reported" or old["infoType"] != "発表":
                yield "previous_unreported"
            elif old["source"] == row["source"] or instant(old["issuedAt"]) >= instant(row["issuedAt"]):
                yield "not_distinct_issuances"
            elif (not row.get("storm") or old["storm"] != row["storm"]
                  or any(old["area"][k] != row["area"][k] for k in AREA_FIELDS)):
                yield "identity_changed"
            else:
                yield index


def compare_periods(rows):
    """Annotate a single window in archive order, before grouping can hide intervening notices."""
    for row, base in zip(rows, comparison_bases(rows)):
        if isinstance(base, str):
            row["comparison"] = {"reason": base}
        else:
            delta = row["probabilityPercent"] - rows[base - 1]["probabilityPercent"]
            row["comparison"] = {"previousArchivePosition": base, "changePoints": delta}


def comparison_summary(rows, positions=None):
    """Index all ties by original archive position. A flat series has no largest change."""
    counts = {"higher": 0, "lower": 0, "unchanged": 0}
    skipped = Counter()
    largest = []
    for index, row in enumerate(rows):
        position = positions[index] if positions is not None else index + 1
        comparison = row["comparison"]
        if "reason" in comparison:
            skipped[comparison["reason"]] += 1
            continue
        delta = comparison["changePoints"]
        if delta == 0:
            counts["unchanged"] += 1
            continue
        counts["higher" if delta > 0 else "lower"] += 1
        record_largest(largest, position, comparison["previousArchivePosition"], delta)
    return {**counts, "skippedByReason": dict(skipped), "largestChanges": largest}


def forecast_selection(reports, *, list_periods=False, period_start=None, by_event=False,
                       compare_previous=False, min_change_points=None):
    """Apply an exact window before grouping so even an empty history validates the input."""
    validate_change_filter(min_change_points, list_periods, compare_previous)
    result = forecast_period(reports, period_start) if period_start is not None else {"reports": reports}
    baselines = None
    if compare_previous and list_periods:
        if period_start is not None:
            raise ValueError("Select either --period-start or --list-periods")
        baselines = [(base, reports[base - 1]) if isinstance(base, int) else None
                     for base in comparison_bases(reports)]
    elif compare_previous:
        if period_start is None:
            raise ValueError("--compare-previous requires --period-start or --list-periods")
        compare_periods(result["reports"])
        if not by_event:
            result["comparisonSummary"] = comparison_summary(result["reports"])
    if not by_event:
        return forecast_periods(reports, baselines, min_change_points=min_change_points) if list_periods else result

    groups = {}
    for position, row in enumerate(result.pop("reports"), 1):
        event, status = row.get("eventId"), row.get("status")
        # Never associate two reports solely because either identifier is absent.
        key = (event, status) if event and event.strip() and status and status.strip() else position
        group = groups.setdefault(key, {"eventId": event, "status": status, "archivePositions": [], "reports": []})
        group["archivePositions"].append(position)
        group["reports"].append(row)
    for group in groups.values():
        positions = group["archivePositions"]
        if list_periods:
            earlier = [baselines[i - 1] for i in positions] if baselines is not None else None
            group.update(forecast_periods(group.pop("reports"), earlier, positions, min_change_points))
        elif compare_previous:
            group["comparisonSummary"] = comparison_summary(group["reports"], positions)
    return {**result, "eventGroups": list(groups.values())}


def render(sample):
    # One regional record per line keeps changes to individual areas reviewable.
    metadata = {key: value for key, value in sample.items() if key != "areas"}
    rows = [json.dumps(area, ensure_ascii=False, separators=(",", ":")) for area in sample["areas"]]
    return json.dumps(metadata, ensure_ascii=False, indent=2)[:-2] + ',\n  "areas": [\n    ' + ',\n    '.join(rows) + '\n  ]\n}\n'


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="JMA sample ZIP or archived XML report")
    parser.add_argument("--area", help="Return only this six-digit JMA forecast area")
    args = parser.parse_args()
    try:
        if zipfile.is_zipfile(args.source):
            sample = build_sample(args.source)
        else:
            sample = decode_report(args.source.read_bytes(), args.source.name)
        if args.area is not None:
            sample["areas"] = [area for area in sample["areas"] if area["code"] == args.area]
            if not sample["areas"]:
                raise ValueError(f"Forecast area {args.area} is absent")
        sys.stdout.write(render(sample))
    except (OSError, KeyError, ValueError, ET.ParseError, zipfile.BadZipFile) as exc:
        sys.exit(str(exc))
