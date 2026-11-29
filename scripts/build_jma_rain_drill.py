"""Generate prefectural or municipal drill records from JMA's Kanagawa rain exercise."""
import argparse
import hashlib
import json
import sys
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path

from inspect_jma import inspect_document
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
    if len(groups) != 1:
        raise ValueError("Expected one prefectural warning group")
    return {key: report[key] for key in (
        "title", "status", "infoKind", "infoKindVersion", "infoType", "reportedAt"
    )} | {"sourceSha256": digest, "warningGroup": groups[0]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Prefectural exercise XML or municipal exercise ZIP")
    parser.add_argument("--municipal-timelines", action="store_true", help="Project every area across the eight VPWW55 reports")
    args = parser.parse_args()
    try:
        build = build_timelines if args.municipal_timelines else build_sample
        print(json.dumps(build(args.source.read_bytes()), ensure_ascii=False, indent=2))
    except (ValueError, OSError, ET.ParseError, zipfile.BadZipFile) as exc:
        sys.exit(str(exc))
