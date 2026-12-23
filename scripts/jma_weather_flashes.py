"""Read JMA prefectural weather flashes and legacy record-rain reports for archive replay."""
import xml.etree.ElementTree as ET
from datetime import timedelta, timezone

from inspect_jma import HEAD, WEATHER, inspect_document, report_instant, parse_xml

PRODUCTS = ("府県気象防災速報", "記録的短時間大雨情報")
ELEMENT = "{http://xml.kishou.go.jp/jmaxml1/elementBasis1/}"
JST = timezone(timedelta(hours=9))


def place(node, ns):
    code = node.find(ns + "Code")
    return {
        "name": node.findtext(ns + "Name"), "code": code.text if code is not None else None,
        "codeType": node.get("codeType") or (code.get("type") if code is not None else None),
        "status": node.findtext(ns + "Status"), "location": node.findtext(ns + "Location"),
    }


def observations(root):
    result = []
    path = f"{WEATHER}Body/{WEATHER}MeteorologicalInfos[@type='観測実況']/{WEATHER}MeteorologicalInfo/{WEATHER}Item"
    for item in root.findall(path):
        places = [{"kind": tag, **place(node, WEATHER)} for tag in ("Area", "Station")
                  for node in item.findall(WEATHER + tag)]
        for prop in item.findall(f"{WEATHER}Kind/{WEATHER}Property"):
            for part_name, value_name in (("PrecipitationPart", "Precipitation"), ("SnowfallDepthPart", "SnowfallDepth")):
                for part in prop.findall(WEATHER + part_name):
                    for value in part.findall(ELEMENT + value_name):
                        result.append({"kind": value_name, "places": places, "time": part.findtext(WEATHER + "Time"),
                                       "value": value.text, "unit": value.get("unit"), "type": value.get("type"),
                                       "description": value.get("description"), "condition": value.get("condition")})
            for event in prop.findall(f"{WEATHER}EventPart/{WEATHER}Event"):
                result.append({"kind": "Event", "places": places, "time": event.findtext(WEATHER + "Time"),
                               "type": event.get("type"), "name": event.findtext(WEATHER + "EventName")})
    return result


def weather_flash_history(documents, start, end):
    if end < start:
        raise ValueError("End date precedes start date")
    rows = []
    for source, expected_title, xml in documents:
        try:
            root = parse_xml(xml)
            report = inspect_document(root)
            if report.get("title") != expected_title or expected_title not in PRODUCTS:
                raise ValueError("Archive title does not match the weather bulletin")
            instant = report_instant(report)
            if not start <= instant.astimezone(JST).date() <= end:
                continue
            head = root.find(HEAD + "Head")
            groups = []
            for info in head.findall(f"{HEAD}Headline/{HEAD}Information"):
                for item in info.findall(HEAD + "Item"):
                    groups.append({
                        "type": info.get("type"),
                        "kinds": [{"name": k.findtext(HEAD + "Name"), "condition": k.findtext(HEAD + "Condition")}
                                  for k in item.findall(HEAD + "Kind")],
                        "areas": [{"codeType": areas.get("codeType"), "name": area.findtext(HEAD + "Name"),
                                   "code": area.findtext(HEAD + "Code")}
                                  for areas in item.findall(HEAD + "Areas") for area in areas.findall(HEAD + "Area")],
                    })
            rows.append((instant, source, {
                "source": source, "product": expected_title, "title": head.findtext(HEAD + "Title"),
                "reportedAt": report["reportedAt"], "status": report["status"], "infoType": report["infoType"],
                "eventId": head.findtext(HEAD + "EventID"), "serial": head.findtext(HEAD + "Serial"),
                "headline": (head.findtext(f"{HEAD}Headline/{HEAD}Text") or "").strip(),
                "headlineAreas": groups, "observations": observations(root),
            }))
        except (ValueError, ET.ParseError) as exc:
            raise ValueError(f"{source}: {exc}") from exc
    rows.sort(key=lambda row: (row[0], row[1]))
    return [row for _, _, row in rows]
