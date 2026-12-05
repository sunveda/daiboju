"""Project municipal transitions from a pinned JMA exercise sequence."""
import hashlib
import io
import json
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

from inspect_jma import MUNICIPAL_GROUP, inspect_document, parse_xml


def municipal_timelines(data, member_prefix, digests, levels):
    histories = {}
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        names = [name for name in archive.namelist()
                 if name.startswith(member_prefix) and name.endswith(".xml")]
        if sorted(names) != sorted(digests):
            raise ValueError(f"Expected all {len(digests)} published {member_prefix} reports exactly once")
        for name in sorted(names):
            xml = archive.read(name)
            if hashlib.sha256(xml).hexdigest() != digests[name]:
                raise ValueError(f"Unexpected JMA exercise contents in {name}")
            report = inspect_document(parse_xml(xml), warning_details=True)
            municipal, = (g for g in report["warningGroups"] if g["type"] == MUNICIPAL_GROUP)
            for item in municipal["details"]:
                area, = item["areas"]
                kind, = item["kinds"]
                previous = [levels[k["code"]] for k in kind["lastKinds"]]
                histories.setdefault((area["code"], area["name"]), []).append({
                    "id": Path(name).name, "issuedAt": report["reportedAt"],
                    "warning": kind["name"], "code": kind["code"], "status": kind["status"],
                    "level": None if kind["status"] == "解除" else levels[kind["code"]],
                    "previousLevel": previous[0] if previous else None,
                })

    return group_timelines(
        ({"code": code, "name": name}, bulletins)
        for (code, name), bulletins in sorted(histories.items())
    )


def group_timelines(histories):
    """Share identical timelines including source evidence, while keeping each area selectable."""
    groups = {}
    for area, bulletins in histories:
        key = json.dumps(bulletins, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        group = groups.setdefault(key, {"areas": [], "bulletins": bulletins})
        group["areas"].append(area)
    return list(groups.values())
