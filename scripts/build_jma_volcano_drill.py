"""Project a VFVO50 municipal bulletin or build the published Hakone drill event."""
import argparse
import hashlib
import json
import re
import sys
import xml.etree.ElementTree as ET
from datetime import datetime
from pathlib import Path

from inspect_jma import HEAD, inspect_document

VOLCANO = "{http://xml.kishou.go.jp/jmaxml1/body/volcanology1/}"
SAMPLE_SHA256 = "af9a592424447e1a751f03544df3f8773208ae8c486c6e89b5b55a95ab131730"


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


def project_bulletin(xml):
    root = ET.fromstring(xml)
    report = inspect_document(root)
    product = "噴火警報・予報"
    if tuple(report.get(k) for k in ("title", "infoKind", "infoKindVersion", "status", "infoType")) != (
        product, product, "1.0_0", "通常", "発表"
    ):
        raise ValueError("Expected a normal VFVO50 1.0_0 issuance")
    issued = report["reportedAt"]
    if not issued or datetime.fromisoformat(issued.replace("Z", "+00:00")).utcoffset() is None:
        raise ValueError("Expected a report time with a time zone")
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
        "issuedAt": issued, "sourceSha256": hashlib.sha256(xml).hexdigest(),
        "infoKindVersion": report["infoKindVersion"], "volcano": next(iter(volcanoes.values())),
        "municipalities": municipalities,
    }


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
