"""Build the drill event from JMA's published Hakone VFVO50 example."""
import argparse
import hashlib
import json
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

from inspect_jma import inspect_document

VOLCANO = "{http://xml.kishou.go.jp/jmaxml1/body/volcanology1/}"
SAMPLE_SHA256 = "af9a592424447e1a751f03544df3f8773208ae8c486c6e89b5b55a95ab131730"


def source_item(body, group_type, code_type):
    groups = body.findall(f"{VOLCANO}VolcanoInfo[@type='{group_type}']")
    if len(groups) != 1:
        raise ValueError(f"Expected one group for {group_type}")
    items = groups[0].findall(VOLCANO + "Item")
    if len(items) != 1:
        raise ValueError(f"Expected one item for {group_type}")
    item = items[0]
    areas = item.findall(VOLCANO + "Areas")
    if len(areas) != 1 or areas[0].get("codeType") != code_type:
        raise ValueError(f"Unexpected area code system for {group_type}")
    targets = areas[0].findall(VOLCANO + "Area")
    if len(targets) != 1:
        raise ValueError(f"Expected one target for {group_type}")

    def field(parent, key):
        return item.findtext(f"{VOLCANO}{parent}/{VOLCANO}{key}")

    return {
        "area": targets[0].findtext(VOLCANO + "Name"),
        "areaCode": targets[0].findtext(VOLCANO + "Code"),
        "kind": field("Kind", "Name"), "code": field("Kind", "Code"),
        "condition": field("Kind", "Condition"), "previousCode": field("LastKind", "Code"),
    }


def build_sample(xml):
    digest = hashlib.sha256(xml).hexdigest()
    if digest != SAMPLE_SHA256:
        raise ValueError("Expected the published 45_02_01_200522_VFVO50.xml sample")
    root = ET.fromstring(xml)
    report = inspect_document(root)
    body = root.find(VOLCANO + "Body")
    if body is None or (report["infoKind"], report["infoKindVersion"], report["infoType"]) != (
        "噴火警報・予報", "1.0_0", "発表"
    ):
        raise ValueError("Expected a VFVO50 1.0_0 issuance")
    volcano = source_item(body, "噴火警報・予報（対象火山）", "火山名")
    municipal_codes = "気象・地震・火山情報／市町村等"
    town = source_item(body, "噴火警報・予報（対象市町村等）", municipal_codes)
    response = source_item(body, "噴火警報・予報（対象市町村の防災対応等）", municipal_codes)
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
        "issuedAt": report["reportedAt"],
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
    parser.add_argument("xml", type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(build_sample(args.xml.read_bytes()), ensure_ascii=False, indent=2))
    except (OSError, ValueError, ET.ParseError) as exc:
        sys.exit(str(exc))
