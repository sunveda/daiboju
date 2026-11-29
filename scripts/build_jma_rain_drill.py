"""Generate prefectural or municipal drill records from JMA's Kanagawa rain exercise."""
import argparse
import hashlib
import json
import re
from datetime import datetime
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


# Non-issuance statuses observed in the published R06 reports and exercise sequence.
OTHER_STATUSES = {"継続", "解除", "発表警報・注意報はなし", "警報から注意報", "危険警報から警報",
                  "特別警報から警報", "特別警報から危険警報"}


def archived_warnings(xml):
    report = inspect_document(ET.fromstring(xml), warning_details=True)
    expected = {"title": "気象警報・注意報（Ｒ０６）（大雨）", "infoKind": "気象警報・注意報",
                "infoKindVersion": "1.5_0", "infoType": "発表", "status": "通常"}
    if any(report.get(k) != v for k, v in expected.items()):
        raise ValueError("Expected a normally issued R06 heavy-rain report (version 1.5_0)")
    issued = report["reportedAt"]
    if not issued or datetime.fromisoformat(issued.replace("Z", "+00:00")).utcoffset() is None:
        raise ValueError("Expected a ReportDateTime with a time zone")
    groups = [g for g in report["warningGroups"] if g["type"] == MUNICIPAL_GROUP]
    if len(groups) != 1 or not groups[0]["details"]:
        raise ValueError("Expected one nonempty municipal warning group")
    warnings, seen = [], set()
    for item in groups[0]["details"]:
        if len(item["areas"]) != 1 or len(item["kinds"]) != 1:
            raise ValueError("Ambiguous municipal warning item")
        area, kind = item["areas"][0], item["kinds"][0]
        code = area["code"]
        if (not re.fullmatch(r"[0-9]{7}", code or "") or not 1 <= int(code[:2]) <= 47
                or not area["name"] or code in seen):
            raise ValueError("Invalid or repeated municipal area")
        seen.add(code)
        if kind["status"] in OTHER_STATUSES:
            continue
        if kind["status"] != "発表":
            raise ValueError(f"Unrecognized municipal warning status for {code}")
        pair = RAIN_KINDS.get(kind["code"])
        if not pair or pair[0] != kind["name"]:
            raise ValueError("Unrecognized newly issued heavy-rain warning")
        if pair[1] >= 3:
            warnings.append({"municipality": area, "warning": kind["name"], "code": kind["code"], "level": pair[1]})
    return {"issuedAt": issued, "sourceSha256": hashlib.sha256(xml).hexdigest(), "warnings": warnings}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Saved JMA report XML or municipal exercise ZIP")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--archived-warnings", action="store_true", help="Project newly issued municipal warnings from a saved R06 heavy-rain report")
    modes.add_argument("--municipal-timelines", action="store_true", help="Project every area across the eight VPWW55 reports")
    args = parser.parse_args()
    try:
        build = build_sample
        if args.archived_warnings:
            build = archived_warnings
        elif args.municipal_timelines:
            build = build_timelines
        print(json.dumps(build(args.source.read_bytes()), ensure_ascii=False, indent=2))
    except (ValueError, OSError, ET.ParseError, zipfile.BadZipFile) as exc:
        sys.exit(str(exc))
