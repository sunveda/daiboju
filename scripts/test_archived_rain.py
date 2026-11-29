"""Verify the projection used by the archived municipal rain drill."""
import json
import zipfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

from build_jma_rain_drill import archived_warnings, archived_timeline
from inspect_jma import MUNICIPAL_GROUP, WEATHER

ROOT = Path(__file__).resolve().parents[1]
XML = (ROOT / "test/fixtures/jma/20261126170037_0_VPWW55_471000.xml").read_bytes()


class ArchivedRainTests(unittest.TestCase):
    def test_nago_is_the_only_new_warning_in_the_official_report(self):
        report = archived_warnings(XML)
        bundled = json.loads((ROOT / "api/_lib/jma-nago-rain.json").read_text())
        self.assertEqual(report, bundled)
        self.assertEqual(report["warnings"], [{
            "municipality": {"name": "名護市", "code": "4720900"},
            "warning": "レベル３大雨警報", "code": "03", "level": 3,
        }])
        self.assertEqual(report["issuedAt"], "2026-11-27T02:00:00+09:00")

    def test_only_recognized_new_warnings_generate_replays(self):
        root = ET.fromstring(XML)
        group = next(g for g in root.iter(WEATHER + "Warning") if g.get("type") == MUNICIPAL_GROUP)
        nago = next(i for i in group if i.findtext(f"{WEATHER}Area/{WEATHER}Code") == "4720900")
        kind = nago.find(WEATHER + "Kind")
        for status in ("継続", "解除", "発表警報・注意報はなし"):
            kind.find(WEATHER + "Status").text = status
            self.assertEqual(archived_warnings(ET.tostring(root))["warnings"], [])
        kind.find(WEATHER + "Status").text = "発表"
        for code, name, level in [("10", "レベル２大雨注意報", 2), ("43", "レベル４大雨危険警報", 4),
                                  ("33", "レベル５大雨特別警報", 5)]:
            kind.find(WEATHER + "Name").text = name
            kind.find(WEATHER + "Code").text = code
            rows = archived_warnings(ET.tostring(root))["warnings"]
            self.assertEqual([r["level"] for r in rows], [level] if level > 2 else [])
        kind.find(WEATHER + "Code").text = "03"
        with self.assertRaisesRegex(ValueError, "Unrecognized"):
            archived_warnings(ET.tostring(root))

    def test_missing_or_unknown_status_cannot_silently_hide_an_issuance(self):
        root = ET.fromstring(XML)
        group = next(g for g in root.iter(WEATHER + "Warning") if g.get("type") == MUNICIPAL_GROUP)
        kind = next(k for k in group.iter(WEATHER + "Kind") if k.findtext(WEATHER + "Status") == "発表")
        status = kind.find(WEATHER + "Status")
        status.text = "unknown"
        with self.assertRaisesRegex(ValueError, "warning status"):
            archived_warnings(ET.tostring(root))
        kind.remove(status)
        with self.assertRaisesRegex(ValueError, "warning status"):
            archived_warnings(ET.tostring(root))
        del group[:]
        with self.assertRaisesRegex(ValueError, "nonempty municipal"):
            archived_warnings(ET.tostring(root))

    def test_rejects_unsupported_report_metadata_and_ambiguous_geography(self):
        for old, new in [("1.5_0", "9.9"), ("<InfoType>発表", "<InfoType>訂正"),
                         ("<Status>通常", "<Status>訓練"), ("4720900", "4720100")]:
            with self.subTest(new=new), self.assertRaises(ValueError):
                archived_warnings(XML.replace(old.encode(), new.encode()))

    def test_real_nago_lifecycle_matches_bundled_projection(self):
        with zipfile.ZipFile(ROOT / "test/fixtures/jma/nago-rain-followups.zip") as archive:
            followups = [archive.read(name) for name in sorted(archive.namelist())]
        history = archived_timeline([*reversed(followups), XML, XML], "4720900")
        self.assertEqual(history, json.loads((ROOT / "api/_lib/jma-nago-rain-history.json").read_text()))
        self.assertEqual(history["municipality"], {"name": "名護市", "code": "4720900"})
        self.assertEqual([(b["status"], b["previousLevel"], b["level"]) for b in history["bulletins"]],
                         [("発表", 2, 3)] + [("継続", 3, 3)] * 3 + [("発表", 3, 4)] +
                         [("継続", 4, 4)] * 6 + [("危険警報から注意報", 4, 2), ("解除", 2, None)])
        self.assertEqual(archived_warnings(followups[-2])["warnings"], [])
        self.assertEqual(archived_timeline([XML], "4720100")["bulletins"][0]["status"], "発表警報・注意報はなし")

    def test_downgrade_status_must_match_the_reported_warning_kinds(self):
        with zipfile.ZipFile(ROOT / "test/fixtures/jma/nago-rain-followups.zip") as archive:
            xml = archive.read("20261127011929_0_VPWW55_471000.xml")
        tampered = xml.replace("危険警報から注意報".encode(), "危険警報から警報".encode())
        with self.assertRaisesRegex(ValueError, "conflict with the reported downgrade"):
            archived_timeline([tampered], "4720900")

    def test_ambiguous_or_missing_history_cannot_become_a_cancellation(self):
        for files, code in [([], "4720900"), ([XML], "9999999"),
                            ([XML, XML + b"\n"], "4720900"),
                            ([XML.replace(b'1.5_0', b'0.9')], "4720900")]:
            with self.subTest(code=code), self.assertRaises(ValueError):
                archived_timeline(files, code)

    def test_nago_landslide_history_requires_the_matching_product_and_warning_kind(self):
        with zipfile.ZipFile(ROOT / "test/fixtures/jma/nago-landslide.zip") as archive:
            files = [archive.read(name) for name in sorted(archive.namelist())]
        history = archived_timeline(reversed(files), "4720900", "landslide")
        self.assertEqual(history, json.loads((ROOT / "api/_lib/jma-nago-landslide-history.json").read_text()))
        self.assertEqual([(b["status"], b["previousLevel"], b["level"]) for b in history["bulletins"]],
                         [("継続", 2, 2)] * 3 + [("発表", 2, 4)] + [("継続", 4, 4)] * 3 +
                         [("危険警報から注意報", 4, 2)] + [("継続", 2, 2)] * 2 + [("解除", 2, None)])
        for xml, product in [(files[3], "rain"), (XML, "landslide")]:
            with self.subTest(product=product), self.assertRaisesRegex(ValueError, "normally issued"):
                archived_timeline([xml], "4720900", product)
        modified = files[3].replace("レベル４土砂災害危険警報".encode(), "レベル４大雨危険警報".encode())
        with self.assertRaisesRegex(ValueError, "name/code pair"):
            archived_timeline([modified], "4720900", "landslide")
