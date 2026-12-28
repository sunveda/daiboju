"""Project a VFVO50 municipal bulletin or build the published Hakone drill event."""
import argparse
import hashlib
import json
import re
import sys
import xml.etree.ElementTree as ET
from datetime import timedelta, timezone
from itertools import groupby
from pathlib import Path

from inspect_jma import HEAD, REPORT, inspect_document, parse_xml, report_instant

VOLCANO = "{http://xml.kishou.go.jp/jmaxml1/body/volcanology1/}"
SAMPLE_SHA256 = "af9a592424447e1a751f03544df3f8773208ae8c486c6e89b5b55a95ab131730"


PRODUCT = "噴火警報・予報"
VOLCANO_GROUP = "噴火警報・予報（対象火山）"
WARNING_GROUP = "噴火警報・予報（対象市町村等）"
RESPONSE_GROUP = "噴火警報・予報（対象市町村の防災対応等）"
MUNICIPAL_CODES = "気象・地震・火山情報／市町村等"


def one(parent, tag):
    children = parent.findall(VOLCANO + tag)
    if len(children) != 1:
        raise ValueError(f"Expected one {tag}")
    return children[0]


def field(parent, tag):
    value = one(parent, tag).text
    if not value or not value.strip():
        raise ValueError(f"Missing {tag} value")
    return value


def source_items(body, group_type, code_type):
    groups = body.findall(f"{VOLCANO}VolcanoInfo[@type='{group_type}']")
    if len(groups) != 1:
        raise ValueError(f"Expected one group for {group_type}")
    result = {}
    for item in groups[0].findall(VOLCANO + "Item"):
        kind, previous = one(item, "Kind"), one(item, "LastKind")
        change = {
            "kind": field(kind, "Name"), "code": field(kind, "Code"), "condition": field(kind, "Condition"),
            "previousKind": field(previous, "Name"), "previousCode": field(previous, "Code"),
        }
        areas = one(item, "Areas")
        if areas.get("codeType") != code_type:
            raise ValueError(f"Unexpected area code system for {group_type}")
        targets = areas.findall(VOLCANO + "Area")
        if not targets:
            raise ValueError(f"Missing area in {group_type}")
        for target in targets:
            code = field(target, "Code")
            pattern = r"[0-9]{3}" if code_type == "火山名" else r"[0-9]{7}"
            if not re.fullmatch(pattern, code) or code in result:
                raise ValueError(f"Invalid or duplicate {group_type} code {code}")
            result[code] = {"area": field(target, "Name"), "areaCode": code, **change}
    if not result:
        raise ValueError(f"Empty group for {group_type}")
    return result


def municipal_change(record):
    if record is None:
        return None
    return {k: v for k, v in record.items() if k not in ("area", "areaCode")}


def bulletin_metadata(root):
    """Require unambiguous identity and status before reading municipal fields."""
    report = inspect_document(root)
    for namespace, group, fields in (
        (REPORT, "Control", ("Title", "Status", "DateTime")),
        (HEAD, "Head", ("Title", "EventID", "ReportDateTime", "InfoType", "InfoKind", "InfoKindVersion")),
    ):
        nodes = root.findall(namespace + group)
        if len(nodes) != 1:
            raise ValueError(f"Expected one {group}")
        for name in fields:
            parts = nodes[0].findall(namespace + name)
            if len(parts) != 1 or len(parts[0]) or not (parts[0].text or "").strip():
                raise ValueError(f"Expected one nonempty {name}")
    return report


def project_bulletin(xml):
    root = parse_xml(xml)
    return project_municipalities(root, bulletin_metadata(root), hashlib.sha256(xml).hexdigest())


def project_municipalities(root, report, digest):
    if tuple(report.get(k) for k in ("title", "infoKind", "infoKindVersion", "status", "infoType")) != (
        PRODUCT, PRODUCT, "1.0_0", "通常", "発表"
    ):
        raise ValueError("Expected a normal VFVO50 1.0_0 issuance")
    issued = report["reportedAt"]
    report_instant(report)
    body = one(root, "Body")
    volcanoes = source_items(body, VOLCANO_GROUP, "火山名")
    if len(volcanoes) != 1 or root.findtext(f"{HEAD}Head/{HEAD}EventID") not in volcanoes:
        raise ValueError("Expected one volcano matching the report EventID")
    warnings = source_items(body, WARNING_GROUP, MUNICIPAL_CODES)
    responses = source_items(body, RESPONSE_GROUP, MUNICIPAL_CODES)
    municipalities = []
    for code in sorted(warnings.keys() | responses.keys()):
        warning, response = warnings.get(code), responses.get(code)
        if warning and response and warning["area"] != response["area"]:
            raise ValueError(f"Municipal names disagree for {code}")
        municipalities.append({
            "name": (warning or response)["area"], "code": code,
            "warning": municipal_change(warning), "response": municipal_change(response),
        })
    return {
        "issuedAt": issued, "sourceSha256": digest,
        "infoKindVersion": report["infoKindVersion"], "volcano": next(iter(volcanoes.values())),
        "municipalities": municipalities,
    }


def volcano_history(documents, code, start, end):
    if not re.fullmatch(r"[0-9]{3}", code):
        raise ValueError("Expected a three-digit JMA volcano code")
    rows = _archived_bulletins(documents, start, end, code)
    return [row for _, _, _, row in sorted(rows, key=lambda item: item[:2])]


def volcano_codes(documents, start, end):
    """Index report identities without inferring a current hazard or filling missing details."""
    groups = {}
    for instant, source, code, row in _archived_bulletins(documents, start, end):
        position = (instant, source, row["issuedAt"])
        group = groups.setdefault(code, {
            "first": position, "last": position, "names": set(), "towns": set(),
            "reports": 0, "sourceOnly": 0,
        })
        group["reports"] += 1
        group["first"] = min(group["first"], position)
        group["last"] = max(group["last"], position)
        if "volcano" in row:
            group["names"].add(row["volcano"]["area"])
            group["towns"].update(item["code"] for item in row["municipalities"])
        else:
            group["sourceOnly"] += 1
    return [{
        "volcanoCode": code, "names": sorted(group["names"]),
        "firstIssuedAt": group["first"][2], "lastIssuedAt": group["last"][2],
        "reports": group["reports"], "sourceOnly": group["sourceOnly"],
        "distinctMunicipalities": len(group["towns"]),
    } for code, group in sorted(groups.items())]


def compare_municipal_codes(timelines):
    """Annotate matched rows only. Never bridge a gap or break an issue-time tie by URL."""
    for records in timelines.values():
        prior = []
        for _, group in groupby(sorted(records, key=lambda item: item[0]), key=lambda item: item[0]):
            current = [row for _, row in group]
            for row in current:
                if "municipality" not in row:
                    continue
                if len(current) > 1 or len(prior) > 1:
                    row["previousCheck"] = {"state": "ambiguous_time"}
                elif not prior:
                    row["previousCheck"] = {"state": "first_in_window"}
                else:
                    row["previousCheck"] = compare_adjacent(prior[0], row)
            prior = current


def compare_adjacent(earlier, later):
    detail = {key: earlier[key] for key in ("source", "sourceSha256", "issuedAt")}
    if "municipality" not in earlier:
        reason = "unverified_scope" if "projectionNote" in earlier else "town_omitted"
        return {"state": reason, "precedingReport": detail}

    def compare(before, after):
        saved = before["code"] if before else None
        reported = after["previousCode"] if after else None
        return {"savedCode": saved, "reportedPreviousCode": reported,
                "matches": None if saved is None or reported is None else saved == reported}

    return {"state": "compared", "precedingReport": detail,
            "volcano": compare(earlier["volcano"], later["volcano"]),
            "warning": compare(earlier["municipality"]["warning"], later["municipality"]["warning"]),
            "response": compare(earlier["municipality"]["response"], later["municipality"]["response"])}


def municipal_volcano_history(documents, municipality, start, end, *, compare_previous=False):
    """Trace exact municipal entries across volcanoes, keeping uncertain scope separate."""
    if not re.fullmatch(r"[0-9]{7}", municipality):
        raise ValueError("Expected a seven-digit JMA municipality code")
    matches, unknown = [], []
    timelines = {}
    omitted = 0
    for instant, source, code, row in _archived_bulletins(documents, start, end):
        towns = row.pop("municipalities")
        row["volcanoCode"] = code
        if compare_previous:
            timelines.setdefault(code, []).append((instant, row))
        if "projectionNote" in row:
            # An unsupported revision might concern this town. Never infer its scope.
            unknown.append((instant, source, row))
            continue
        town = next((item for item in towns if item["code"] == municipality), None)
        if town is None:
            omitted += 1
            continue
        row["municipality"] = town
        matches.append((instant, source, row))

    if compare_previous:
        compare_municipal_codes(timelines)

    def ordered(items):
        return [row for _, _, row in sorted(items, key=lambda item: item[:2])]

    return {"municipalityCode": municipality, "reports": ordered(matches),
            "unverifiedScope": ordered(unknown), "otherReports": omitted}


def _archived_bulletins(documents, start, end, code=None):
    if end < start:
        raise ValueError("End date precedes start date")
    for source, xml in documents:
        try:
            root = parse_xml(xml)
            report = bulletin_metadata(root)
            head = root.find(HEAD + "Head")
            if report.get("title") != PRODUCT or head is None:
                raise ValueError("Expected a volcanic warning or forecast")
            if report["status"] != "通常":
                continue
            issued = report["reportedAt"]
            instant = report_instant(report)
            day = instant.astimezone(timezone(timedelta(hours=9))).date()
            if not start <= day <= end:
                continue
            volcano_id = head.findtext(HEAD + "EventID") or ""
            if not re.fullmatch(r"[0-9]{3}", volcano_id):
                raise ValueError("Expected a volcano code in EventID")
            if code is not None and volcano_id != code:
                continue
            row = {
                "source": source, "sourceSha256": hashlib.sha256(xml).hexdigest(),
                "issuedAt": issued, "publishedAt": root.findtext(f"{REPORT}Control/{REPORT}DateTime"),
                "title": head.findtext(HEAD + "Title"), "infoType": report["infoType"],
                "infoKindVersion": report["infoKindVersion"], "municipalities": [],
            }
            if report["infoType"] == "発表" and report["infoKindVersion"] == "1.0_0":
                try:
                    projection = project_municipalities(root, report, row["sourceSha256"])
                except ValueError as exc:
                    row["projectionNote"] = f"Municipal details unavailable: {exc}"
                else:
                    row.update(projection)
            else:
                row["projectionNote"] = "Source record only for this report type or version."
            yield instant, source, volcano_id, row
        except (ValueError, OverflowError, ET.ParseError) as exc:
            raise ValueError(f"{source}: {exc}") from exc


def build_sample(xml):
    digest = hashlib.sha256(xml).hexdigest()
    if digest != SAMPLE_SHA256:
        raise ValueError("Expected the published 45_02_01_200522_VFVO50.xml sample")
    report = project_bulletin(xml)
    municipality, = report["municipalities"]
    # Preserve the existing Hakone event format and its bundled JSON.
    def event_item(record):
        return {key: value for key, value in record.items() if key != "previousKind"}

    volcano = event_item(report["volcano"])
    area = {"area": municipality["name"], "areaCode": municipality["code"]}
    town = {**area, **event_item(municipality["warning"])}
    response = {**area, **event_item(municipality["response"])}
    if (volcano["areaCode"], volcano["code"], volcano["condition"], volcano["previousCode"]) != (
        "315", "15", "引上げ", "11"
    ):
        raise ValueError("Expected Hakoneyama's increase from level 1 to level 5")
    if (town["areaCode"], town["code"], town["condition"]) != ("1438200", "01", "発表") or (
        response["areaCode"], response["area"], response["code"], response["condition"]
    ) != (town["areaCode"], town["area"], "41", "発表"):
        raise ValueError("Expected matching Hakone Town warning and response areas")
    return {
        "id": "jma-volcano-" + digest, "source": "drill", "drill": True, "hazard": "volcano",
        "issuedAt": report["issuedAt"],
        "areas": [{
            "prefCode": town["areaCode"][:2], "level": 5,
            "municipality": {"code": town["areaCode"], "name": town["area"]},
            "scopeLabel": {"en": "Hakone volcano level 5 · At-risk residential areas of Hakone Town",
                           "ja": "箱根山・噴火警戒レベル5 · 箱根町の危険な居住地域"},
        }],
        "facts": {"kind": "JMA published exercise sample", "sourceSha256": digest,
                  "infoKindVersion": report["infoKindVersion"], "volcano": volcano,
                  "municipalWarning": town, "municipalResponse": response},
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--municipal-bulletin", action="store_true", help="project the published changes for each municipality")
    parser.add_argument("xml", type=Path)
    args = parser.parse_args()
    try:
        project = project_bulletin if args.municipal_bulletin else build_sample
        print(json.dumps(project(args.xml.read_bytes()), ensure_ascii=False, indent=2))
    except (OSError, ValueError, ET.ParseError) as exc:
        sys.exit(str(exc))
