"""Inspect a saved JMA feed or report for weather-adapter development."""
import argparse
import json
import sys
import xml.etree.ElementTree as ET
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from pathlib import Path


ATOM = "{http://www.w3.org/2005/Atom}"
REPORT = "{http://xml.kishou.go.jp/jmaxml1/}"
HEAD = "{http://xml.kishou.go.jp/jmaxml1/informationBasis1/}"
WEATHER = "{http://xml.kishou.go.jp/jmaxml1/body/meteorology1/}"


def parse_xml(source, *, from_file=False):
    """Parse XML bytes/text, or stream a file or stdin, with consistent input errors."""
    try:
        if from_file:
            return ET.parse(source).getroot()
        return ET.fromstring(source)
    except LookupError as exc:
        raise ValueError("Unknown XML encoding") from exc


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


MUNICIPAL_GROUP = "気象警報・注意報（市町村等）"


def report_instant(report):
    issued = report["reportedAt"]
    if not issued:
        raise ValueError("Expected a ReportDateTime with a time zone")
    instant = datetime.fromisoformat(issued.replace("Z", "+00:00"))
    if instant.utcoffset() is None:
        raise ValueError("Expected a ReportDateTime with a time zone")
    return instant


def municipal_date_options(parser):
    parser.add_argument("--issued-from", type=date.fromisoformat, help="first municipal issue day in JST, inclusive")
    parser.add_argument("--issued-through", type=date.fromisoformat, help="last municipal issue day in JST, inclusive")


def municipal_history(documents, area_code, *, issued_from=None, issued_through=None):
    """Replay the municipal entries actually reported, including explicit gaps."""
    if len(area_code) != 7 or not area_code.isascii() or not area_code.isdigit():
        raise ValueError("Expected a seven-digit JMA municipal area code")
    if issued_from and issued_through and issued_from > issued_through:
        raise ValueError("First municipal issue date must not follow the last")
    jst = timezone(timedelta(hours=9))
    before = after = 0
    timeline = []
    for source, xml in documents:
        try:
            report = inspect_document(parse_xml(xml), warning_details=True)
            if not report["reportedAt"]:
                raise ValueError("Missing ReportDateTime")
            instant = datetime.fromisoformat(report["reportedAt"].replace("Z", "+00:00"))
            if instant.utcoffset() is None:
                raise ValueError("ReportDateTime is missing its time zone")
            if issued_from or issued_through:
                day = instant.astimezone(jst).date()
                if issued_from and day < issued_from:
                    before += 1
                    continue
                if issued_through and day > issued_through:
                    after += 1
                    continue
        except (ValueError, OverflowError, ET.ParseError) as exc:
            raise ValueError(f"{source}: {exc}") from exc
        groups = [group for group in report.pop("warningGroups") if group["type"] == MUNICIPAL_GROUP]
        matches = []
        for group in groups:
            for item in group["details"]:
                areas = [area for area in item["areas"] if area["code"] == area_code]
                if areas:
                    matches.append({**item, "areas": areas})
        if matches:
            coverage = "listed"
        elif groups:
            coverage = "area-unlisted"
        else:
            coverage = "municipal-group-absent"
        row = {**report, "source": source, "coverage": coverage, "items": matches}
        timeline.append((instant, source, row))
    timeline.sort(key=lambda row: (row[0], row[1]))
    result = {"areaCode": area_code, "group": MUNICIPAL_GROUP, "reports": [row[2] for row in timeline]}
    if issued_from or issued_through:
        result["issueWindowJst"] = {
            "from": issued_from.isoformat() if issued_from else None,
            "through": issued_through.isoformat() if issued_through else None,
            "reportsBefore": before,
            "reportsAfter": after,
        }
    return result


def read_documents(names):
    for name in names or ["-"]:
        if name == "-":
            yield "<stdin>", sys.stdin.buffer.read()
        else:
            yield name, Path(name).read_bytes()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("files", nargs="*", help="saved XML files (default: standard input)")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument(
        "--warning-details", action="store_true",
        help="include the original area, kind and status fields of each meteorological warning item",
    )
    modes.add_argument(
        "--municipal-history", metavar="AREA_CODE",
        help="order reports by issue time and show the exact municipal area's warning items",
    )
    municipal_date_options(parser)
    args = parser.parse_args()
    if args.municipal_history is None and (args.issued_from or args.issued_through):
        parser.error("issue date filters require --municipal-history")
    if args.municipal_history is None and len(args.files) > 1:
        parser.error("multiple files require --municipal-history")
    try:
        if args.municipal_history is not None:
            result = municipal_history(read_documents(args.files), args.municipal_history,
                                       issued_from=args.issued_from, issued_through=args.issued_through)
        else:
            source = args.files[0] if args.files and args.files[0] != "-" else sys.stdin.buffer
            result = inspect_document(parse_xml(source, from_file=True), warning_details=args.warning_details)
    except (ET.ParseError, ValueError, OSError) as error:
        parser.exit(1, f"Cannot inspect XML: {error}\n")
    print(json.dumps(result, ensure_ascii=False, indent=2))
