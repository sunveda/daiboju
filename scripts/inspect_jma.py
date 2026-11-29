"""Inspect a saved JMA feed or report for weather-adapter development."""
import argparse
import json
import sys
import xml.etree.ElementTree as ET
from collections import Counter


ATOM = "{http://www.w3.org/2005/Atom}"
REPORT = "{http://xml.kishou.go.jp/jmaxml1/}"
HEAD = "{http://xml.kishou.go.jp/jmaxml1/informationBasis1/}"
WEATHER = "{http://xml.kishou.go.jp/jmaxml1/body/meteorology1/}"


def name_and_code(element):
    return {"name": element.findtext(WEATHER + "Name"), "code": element.findtext(WEATHER + "Code")}


def warning_group(warning, details):
    items = warning.findall(WEATHER + "Item")
    group = {"type": warning.get("type"), "items": len(items)}
    if details:
        group["details"] = [
            {
                "areas": [name_and_code(area) for area in item.findall(WEATHER + "Area")],
                "kinds": [
                    {
                        **name_and_code(kind),
                        "status": kind.findtext(WEATHER + "Status"),
                        "lastKinds": [name_and_code(last) for last in kind.findall(WEATHER + "LastKind")],
                    }
                    for kind in item.findall(WEATHER + "Kind")
                ],
                "changeStatus": item.findtext(WEATHER + "ChangeStatus"),
                "fullStatus": item.findtext(WEATHER + "FullStatus"),
            }
            for item in items
        ]
    return group


def inspect_document(root, *, warning_details=False):
    if root.tag == ATOM + "feed":
        if warning_details:
            raise ValueError("Warning details require a JMA report, not an Atom feed")
        titles = Counter(
            entry.findtext(ATOM + "title", default="")
            for entry in root.findall(ATOM + "entry")
        )
        return {"kind": "feed", "entries": sum(titles.values()), "countsByTitle": dict(titles)}

    if root.tag != REPORT + "Report":
        raise ValueError("Expected a JMA Report or an Atom feed")
    control = root.find(REPORT + "Control")
    head = root.find(HEAD + "Head")
    if control is None or head is None:
        raise ValueError("JMA report is missing Control or Head")

    warnings = root.findall(f"{WEATHER}Body/{WEATHER}Warning")
    return {
        "kind": "report",
        "title": control.findtext(REPORT + "Title"),
        "status": control.findtext(REPORT + "Status"),
        "infoKind": head.findtext(HEAD + "InfoKind"),
        "infoKindVersion": head.findtext(HEAD + "InfoKindVersion"),
        "infoType": head.findtext(HEAD + "InfoType"),
        "reportedAt": head.findtext(HEAD + "ReportDateTime"),
        "warningGroups": [
            warning_group(warning, warning_details)
            for warning in warnings
        ],
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "file", nargs="?", type=argparse.FileType("rb"), default=sys.stdin.buffer,
        help="saved XML file (default: standard input)",
    )
    parser.add_argument(
        "--warning-details", action="store_true",
        help="include the original area, kind and status fields of each meteorological warning item",
    )
    args = parser.parse_args()
    try:
        result = inspect_document(ET.parse(args.file).getroot(), warning_details=args.warning_details)
    except (ET.ParseError, ValueError, OSError) as error:
        parser.exit(1, f"Cannot inspect XML: {error}\n")
    print(json.dumps(result, ensure_ascii=False, indent=2))
