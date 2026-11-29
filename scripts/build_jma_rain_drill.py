"""Project JMA’s Kanagawa rain exercise and archived municipal rain or landslide bulletins."""
import argparse
import hashlib
import json
import re
from datetime import datetime, timedelta, timezone
import sys
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path

from inspect_jma import MUNICIPAL_GROUP, inspect_document
from jma_exercise_timelines import municipal_timelines

PREFECTURAL_SAMPLE = "oame_yokohama/VPWW55_JPTF_170925.xml"
PREFECTURAL_GROUP = "気象警報・注意報（府県予報区等）"

SOURCE_DIGESTS = {
    "oame_yokohama/VPWW55_JPTF_170922.xml": "d87caec8a18f10c62284370b3e8c71718903ef004cf76c2794ce8ed905d0b7b3",
    "oame_yokohama/VPWW55_JPTF_170925.xml": "d332feb977579aa8eb6f28c699ac10d787e91f257f6f2f11f925d1fb6440b65c",
    "oame_yokohama/VPWW55_JPTF_170928.xml": "af15835314b0be9c07a6dde95ba03b3da1fe81f6b4e23245939ce0fcd89eb4d4",
    "oame_yokohama/VPWW55_JPTF_170930.xml": "413f668ef6a385ce2294a983ad453fe9ded8454ca47d03b9b8c5e77c781711e2",
    "oame_yokohama/VPWW55_JPTF_170932.xml": "4cbb816af630c6f6451ea30e0bc77bbad7abfbdc7f324735a7b4715d81e02bf6",
    "oame_yokohama/VPWW55_JPTF_170934.xml": "40515f24546f6792700104a2578c99991f4ab66e66db261c1acbad4b746c4f5b",
    "oame_yokohama/VPWW55_JPTF_170936.xml": "2af47c8ded86769f109af2f65362c9722d07b412735ca978fd9ee6b2a8d2a0c6",
    "oame_yokohama/VPWW55_JPTF_170938.xml": "ce35a5af90b56e6b4a0856aac1725880384da862649c21a8526218e364d1cbe5",
}


def build_timelines(data):
    return municipal_timelines(data, "oame_yokohama/VPWW55_", SOURCE_DIGESTS,
                               {"10": 2, "03": 3, "43": 4, "33": 5})


def build_sample(xml):
    digest = hashlib.sha256(xml).hexdigest()
    if digest != SOURCE_DIGESTS[PREFECTURAL_SAMPLE]:
        raise ValueError("Expected the published VPWW55_JPTF_170925.xml sample")
    report = inspect_document(ET.fromstring(xml), warning_details=True)
    groups = [g for g in report["warningGroups"] if g["type"] == PREFECTURAL_GROUP]
    if len(groups) != 1 or not groups[0]["details"]:
        raise ValueError("Expected one prefectural warning group")
    return {key: report[key] for key in (
        "title", "status", "infoKind", "infoKindVersion", "infoType", "reportedAt"
    )} | {"sourceSha256": digest, "warningGroup": groups[0]}


# R06 VPWW55 pairs as published in the municipal warning items.
RAIN_KINDS = {"03": ("レベル３大雨警報", 3), "43": ("レベル４大雨危険警報", 4),
              "33": ("レベル５大雨特別警報", 5), "10": ("レベル２大雨注意報", 2)}


LANDSLIDE_KINDS = {"09": ("レベル３土砂災害警報", 3), "49": ("レベル４土砂災害危険警報", 4),
                   "39": ("レベル５土砂災害特別警報", 5), "29": ("レベル２土砂災害注意報", 2)}
PRODUCTS = {
    "rain": ("気象警報・注意報（Ｒ０６）（大雨）", RAIN_KINDS),
    "landslide": ("気象警報・注意報（Ｒ０６）（土砂）", LANDSLIDE_KINDS),
}


# Non-issuance statuses observed in the published R06 reports and exercise sequence.
DOWNGRADES = {"警報から注意報": (3, 2), "危険警報から警報": (4, 3), "危険警報から注意報": (4, 2),
              "特別警報から警報": (5, 3), "特別警報から危険警報": (5, 4)}
OTHER_STATUSES = {"継続", "解除", "発表警報・注意報はなし"} | DOWNGRADES.keys()


def outside_prefecture(report, municipalities, area_code):
    # Only a known municipality group corroborated by an explicit prefectural scope
    # can exclude a correction. Missing geography must not hide a relevant revision.
    groups = [g for g in report["warningGroups"] if g["type"] == PREFECTURAL_GROUP]
    if len(groups) != 1 or not groups[0]["details"]:
        return False
    prefixes = set()
    for item in groups[0]["details"]:
        if not item["areas"]:
            return False
        for area in item["areas"]:
            code = area["code"]
            if not re.fullmatch(r"[0-9]{6}", code or ""):
                return False
            prefixes.add(code[:2])
    return area_code[:2] not in prefixes and all(code[:2] in prefixes for code in municipalities)


def archived_items(report, hazard, archive_area=None):
    expected = {"title": PRODUCTS[hazard][0], "infoKind": "気象警報・注意報",
                "infoKindVersion": "1.5_0"}
    if any(report.get(k) != v for k, v in expected.items()):
        raise ValueError(f"Expected a normally issued R06 {hazard} report (version 1.5_0)")
    groups = [g for g in report["warningGroups"] if g["type"] == MUNICIPAL_GROUP]
    if len(groups) != 1 or not groups[0]["details"]:
        raise ValueError("Expected one nonempty municipal warning group")
    items = {}
    for item in groups[0]["details"]:
        if len(item["areas"]) != 1 or len(item["kinds"]) != 1:
            raise ValueError("Ambiguous municipal warning item")
        area, kind = item["areas"][0], item["kinds"][0]
        code = area["code"]
        if (not re.fullmatch(r"[0-9]{7}", code or "") or not 1 <= int(code[:2]) <= 47
                or not area["name"] or code in items):
            raise ValueError("Invalid or repeated municipal area")
        items[code] = (area, kind)
    if report["infoType"] != "発表" or report["status"] != "通常":
        if not archive_area or not outside_prefecture(report, items, archive_area):
            raise ValueError(f"Expected a normally issued R06 {hazard} report (version 1.5_0)")
    return items


def report_instant(report):
    issued = report["reportedAt"]
    if not issued:
        raise ValueError("Expected a ReportDateTime with a time zone")
    instant = datetime.fromisoformat(issued.replace("Z", "+00:00"))
    if instant.utcoffset() is None:
        raise ValueError("Expected a ReportDateTime with a time zone")
    return instant


def archived_warnings(xml):
    report = inspect_document(ET.fromstring(xml), warning_details=True)
    report_instant(report)
    issued = report["reportedAt"]
    items = archived_items(report, "rain")
    warnings = []
    for code, (area, kind) in items.items():
        if kind["status"] in OTHER_STATUSES:
            continue
        if kind["status"] != "発表":
            raise ValueError(f"Unrecognized municipal warning status for {code}")
        level = warning_level(kind, "rain")
        if level >= 3:
            warnings.append({"municipality": area, "warning": kind["name"], "code": kind["code"], "level": level})
    return {"issuedAt": issued, "sourceSha256": hashlib.sha256(xml).hexdigest(), "warnings": warnings}


def warning_level(kind, hazard):
    pair = PRODUCTS[hazard][1].get(kind["code"])
    if not pair or pair[0] != kind["name"]:
        raise ValueError(f"Unrecognized municipal {hazard} name/code pair")
    return pair[1]


def archived_timeline(documents, area_code, hazard="rain"):
    """Preserve each selected report's stated current and previous kind for one area."""
    return project_timeline(((None, xml) for xml in documents), area_code, hazard)


def municipal_bulletin(area_code, kind, hazard, issued, digest, source):
    status = kind["status"]
    last = kind["lastKinds"]
    if len(last) > 1:
        raise ValueError("Ambiguous previous municipal warning")
    previous = warning_level(last[0], hazard) if last else None
    if status == "発表警報・注意報はなし":
        if kind["code"] or kind["name"] or last:
            raise ValueError("Unexpected warning kind for a no-warning item")
        level = None
    else:
        if status not in OTHER_STATUSES and status != "発表":
            raise ValueError(f"Unrecognized municipal warning status for {area_code}")
        reported_level = warning_level(kind, hazard)
        if status in DOWNGRADES:
            before, after = DOWNGRADES[status]
            if reported_level != after or (previous is not None and previous != before):
                raise ValueError("Warning kinds conflict with the reported downgrade")
        level = None if status == "解除" else reported_level
    row = {"id": digest, "sourceSha256": digest, "issuedAt": issued,
           "warning": kind["name"], "code": kind["code"], "status": status,
           "level": level, "previousLevel": previous}
    if source:
        row["sourceUrl"] = source
    return row


def project_histories(documents, hazard, jst_dates, area_code=None):
    """Parse each report once, tracking conflicts and chronology independently for each area."""
    areas = {}
    rows = {}
    unlisted = 0
    jst = timezone(timedelta(hours=9))
    for source, xml in documents:
        report = inspect_document(ET.fromstring(xml), warning_details=True)
        instant = report_instant(report)
        if jst_dates and not jst_dates[0] <= instant.astimezone(jst).date() <= jst_dates[1]:
            continue
        issued = report["reportedAt"]
        items = archived_items(report, hazard, area_code if jst_dates else None)
        if area_code is not None and area_code not in items:
            if jst_dates:
                unlisted += 1
                continue
            raise ValueError(f"Area {area_code} is absent from report at {issued}")
        digest = hashlib.sha256(xml).hexdigest()
        for code in ([area_code] if area_code is not None else items):
            area, kind = items[code]
            if areas.setdefault(code, area) != area:
                raise ValueError(f"Inconsistent municipality for {code}")
            history = rows.setdefault(code, {})
            if instant in history:
                if history[instant]["id"] != digest:
                    raise ValueError(f"Conflicting municipal reports at {issued} for {code}")
                continue
            history[instant] = municipal_bulletin(code, kind, hazard, issued, digest, source)
    if not rows:
        if area_code is None:
            raise ValueError(f"No saved {hazard} reports in the selected JST dates")
        if jst_dates:
            raise ValueError(f"No saved {hazard} report lists {area_code} in the selected JST dates")
        raise ValueError("Provide one or more archived municipal reports")
    histories = [{"municipality": areas[code], "bulletins": [rows[code][t] for t in sorted(rows[code])]}
                 for code in sorted(rows)]
    return histories, unlisted


def project_timeline(documents, area_code, hazard, jst_dates=None):
    histories, unlisted = project_histories(documents, hazard, jst_dates, area_code)
    history = histories[0]
    if jst_dates:
        history["unlistedReports"] = unlisted
    return history


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, nargs="+", help="Saved JMA report XML or municipal exercise ZIP")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--archived-timeline", metavar="AREA_CODE", help="Replay one area across saved normal R06 reports")
    modes.add_argument("--landslide-timeline", metavar="AREA_CODE", help="Replay one area across saved normal R06 landslide reports")
    modes.add_argument("--archived-warnings", action="store_true", help="Project newly issued municipal warnings from a saved R06 heavy-rain report")
    modes.add_argument("--municipal-timelines", action="store_true", help="Project every area across the eight VPWW55 reports")
    args = parser.parse_args()
    try:
        build = build_sample
        if args.archived_warnings:
            build = archived_warnings
        elif args.municipal_timelines:
            build = build_timelines
        if args.archived_timeline is not None:
            result = archived_timeline((path.read_bytes() for path in args.source), args.archived_timeline)
        elif args.landslide_timeline is not None:
            result = archived_timeline((path.read_bytes() for path in args.source), args.landslide_timeline, "landslide")
        elif len(args.source) == 1:
            result = build(args.source[0].read_bytes())
        else:
            parser.error("multiple XML files require a timeline option and AREA_CODE")
        print(json.dumps(result, ensure_ascii=False, indent=2))
    except (ValueError, OSError, ET.ParseError, zipfile.BadZipFile) as exc:
        sys.exit(str(exc))
