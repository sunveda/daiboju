"""Project Kanagawa's seven VPWW56 bulletins from JMA's exercise ZIP."""
import argparse
import json
import sys
import zipfile
from pathlib import Path

from jma_exercise_timelines import municipal_timelines

SOURCE_DIGESTS = {
    "dosha_yokohama/VPWW56_JPTF_170922.xml": "89af82adbbe01e8db66adc4bfaa063f40cfe4c800b8bb8b36d40ced2c3ae66e9",
    "dosha_yokohama/VPWW56_JPTF_170925.xml": "302a746e134643d2139b9dd3aab1bb68e211760d4fb71afbbd0198a9df576ac1",
    "dosha_yokohama/VPWW56_JPTF_170928.xml": "3699ebb7899fbd1e96add8c62761517957529c1337c34124c05bf589d86c8b00",
    "dosha_yokohama/VPWW56_JPTF_170930.xml": "23980e0763759e86d06d34f911a745e1d7d6f6292ec641cc03fcee02b541dbbb",
    "dosha_yokohama/VPWW56_JPTF_170932.xml": "a03afe7f215e72e16949b2624936206a7ebddac6cf2ef2f9930dc1bacde05fb0",
    "dosha_yokohama/VPWW56_JPTF_170936.xml": "4c651e4904ac895450413228436a56483a85ab4002396b453103cad4a17d921b",
    "dosha_yokohama/VPWW56_JPTF_170938.xml": "9f3f4c7a0425e96e2a225812f7470ede80c9a555dabf0c4958aac5bf3be25768",
}
AREA_CODE = "1410011"
LEVELS = {"29": 2, "09": 3, "49": 4, "39": 5}


def build_timelines(data):
    return municipal_timelines(data, "dosha_yokohama/VPWW56_", SOURCE_DIGESTS, LEVELS)


def build_sample(data):
    for group in build_timelines(data):
        for area in group["areas"]:
            if area["code"] == AREA_CODE:
                return [{**row, "municipality": area} for row in group["bulletins"]]
    raise ValueError("Northern Yokohama is missing from the exercise")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--all-areas", action="store_true", help="Include every municipal forecast area")
    args = parser.parse_args()
    try:
        build = build_timelines if args.all_areas else build_sample
        print(json.dumps(build(args.archive.read_bytes()), ensure_ascii=False, indent=2))
    except (OSError, ValueError, zipfile.BadZipFile) as exc:
        sys.exit(str(exc))
