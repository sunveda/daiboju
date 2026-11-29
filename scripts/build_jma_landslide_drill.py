"""Project northern Yokohama's seven VPWW56 bulletins from JMA's exercise ZIP."""
import argparse
import hashlib
import io
import json
import sys
import zipfile
from pathlib import Path

from inspect_jma import municipal_history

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


def build_sample(data):
    documents = []
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        names = [name for name in archive.namelist()
                 if name.startswith("dosha_yokohama/VPWW56_") and name.endswith(".xml")]
        if sorted(names) != sorted(SOURCE_DIGESTS):
            raise ValueError("Expected all seven published VPWW56 reports exactly once")
        for name in names:
            xml = archive.read(name)
            if hashlib.sha256(xml).hexdigest() != SOURCE_DIGESTS[name]:
                raise ValueError(f"Unexpected JMA exercise contents in {name}")
            documents.append((Path(name).name, xml))
    rows = municipal_history(documents, AREA_CODE)["reports"]
    bulletins = []
    for row in rows:
        item, = row["items"]
        kind, = item["kinds"]
        area, = item["areas"]
        previous = [LEVELS[k["code"]] for k in kind["lastKinds"]]
        cancelled = kind["status"] == "解除"
        bulletins.append({
            "id": row["source"], "issuedAt": row["reportedAt"], "municipality": area,
            "warning": kind["name"], "code": kind["code"], "status": kind["status"],
            "level": None if cancelled else LEVELS[kind["code"]],
            "previousLevel": previous[0] if previous else None,
        })
    return bulletins


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(build_sample(args.archive.read_bytes()), ensure_ascii=False, indent=2))
    except (OSError, ValueError, zipfile.BadZipFile) as exc:
        sys.exit(str(exc))
