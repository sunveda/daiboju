"""Generate the drill's compact source record from JMA's published Kanagawa sample XML."""
import argparse
import hashlib
import json
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

from inspect_jma import inspect_document

SAMPLE_SHA256 = "d332feb977579aa8eb6f28c699ac10d787e91f257f6f2f11f925d1fb6440b65c"
PREFECTURAL_GROUP = "気象警報・注意報（府県予報区等）"


def build_sample(xml):
    digest = hashlib.sha256(xml).hexdigest()
    if digest != SAMPLE_SHA256:
        raise ValueError("Expected the published VPWW55_JPTF_170925.xml sample")
    report = inspect_document(ET.fromstring(xml), warning_details=True)
    groups = [g for g in report["warningGroups"] if g["type"] == PREFECTURAL_GROUP]
    if len(groups) != 1:
        raise ValueError("Expected one prefectural warning group")
    return {key: report[key] for key in (
        "title", "status", "infoKind", "infoKindVersion", "infoType", "reportedAt"
    )} | {"sourceSha256": digest, "warningGroup": groups[0]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("xml", type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(build_sample(args.xml.read_bytes()), ensure_ascii=False, indent=2))
    except (ValueError, OSError, ET.ParseError) as exc:
        sys.exit(str(exc))
