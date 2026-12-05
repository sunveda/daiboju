import subprocess
import sys
import unittest
from pathlib import Path
import xml.etree.ElementTree as ET

from build_jma_rain_drill import build_sample
from inspect_jma import inspect_document


class InspectionTests(unittest.TestCase):
    def test_unknown_encoding_is_a_readable_error_in_single_and_history_inspection(self):
        xml = b'<?xml version="1.0" encoding="unknown-charset"?><Report/>'
        script = Path(__file__).with_name("inspect_jma.py")
        for options, message in [
            ([], "Unknown XML encoding"),
            (["--municipal-history", "1410000"], "<stdin>: Unknown XML encoding"),
        ]:
            with self.subTest(options=options):
                run = subprocess.run([sys.executable, script, *options], input=xml, capture_output=True)
                self.assertEqual(run.returncode, 1)
                self.assertEqual(run.stdout, b"")
                self.assertEqual(run.stderr.decode().strip(), f"Cannot inspect XML: {message}")

    def test_counts_distinct_bulletin_formats(self):
        feed = ET.fromstring('''<feed xmlns="http://www.w3.org/2005/Atom">
          <entry><title>Format A</title></entry><entry><title>Format B</title></entry>
          <entry><title>Format A</title></entry></feed>''')
        self.assertEqual(inspect_document(feed), {
            "kind": "feed", "entries": 3, "countsByTitle": {"Format A": 2, "Format B": 1}
        })

    def test_preserves_report_status_version_and_group_scope(self):
        report = ET.fromstring('''<Report xmlns="http://xml.kishou.go.jp/jmaxml1/">
          <Control><Title>Example</Title><Status>訓練</Status></Control>
          <Head xmlns="http://xml.kishou.go.jp/jmaxml1/informationBasis1/">
            <InfoType>取消</InfoType><InfoKindVersion>1.2_2</InfoKindVersion></Head>
          <Body xmlns="http://xml.kishou.go.jp/jmaxml1/body/meteorology1/">
            <Warning type="example"><Item/><Item/></Warning></Body></Report>''')
        result = inspect_document(report)
        self.assertEqual((result["status"], result["infoType"], result["infoKindVersion"]),
                         ("訓練", "取消", "1.2_2"))
        self.assertEqual(result["warningGroups"], [{"type": "example", "items": 2}])

    def test_details_keep_previous_kinds_and_reported_areas_with_their_item(self):
        root = ET.fromstring('''<Report xmlns="http://xml.kishou.go.jp/jmaxml1/">
          <Control/><Head xmlns="http://xml.kishou.go.jp/jmaxml1/informationBasis1/"/>
          <Body xmlns="http://xml.kishou.go.jp/jmaxml1/body/meteorology1/">
            <Warning type="municipal"><Item>
              <Kind><Name>Current</Name><Code>01</Code><Status>解除</Status>
                <LastKind><Name>Previous</Name><Code>02</Code></LastKind></Kind>
              <Kind><Status>発表警報・注意報はなし</Status></Kind>
              <Area><Name>Example</Name><Code>0012345</Code></Area>
              <ChangeStatus>changed</ChangeStatus><FullStatus>一部</FullStatus>
            </Item><Item><Area><Code>0012346</Code></Area></Item></Warning>
            <Warning type="prefectural"><Item/></Warning></Body></Report>''')
        municipal, prefectural = inspect_document(root, warning_details=True)["warningGroups"]
        first, second = municipal["details"]
        self.assertEqual(first["areas"], [{"name": "Example", "code": "0012345"}])
        self.assertEqual(first["kinds"], [
            {"name": "Current", "code": "01", "status": "解除",
             "lastKinds": [{"name": "Previous", "code": "02"}]},
            {"name": None, "code": None, "status": "発表警報・注意報はなし", "lastKinds": []}
        ])
        self.assertEqual((first["changeStatus"], first["fullStatus"]), ("changed", "一部"))
        self.assertEqual(second, {"areas": [{"name": None, "code": "0012346"}],
                                  "kinds": [], "changeStatus": None, "fullStatus": None})
        self.assertEqual(prefectural["details"][0]["areas"], [])

    def test_warning_details_require_a_report(self):
        with self.assertRaisesRegex(ValueError, "require a JMA report"):
            inspect_document(ET.fromstring('<feed xmlns="http://www.w3.org/2005/Atom"/>'),
                             warning_details=True)

    def test_drill_generator_rejects_a_different_bulletin(self):
        with self.assertRaisesRegex(ValueError, "VPWW55_JPTF_170925.xml"):
            build_sample(b"<Report/>")

    def test_rejects_unrelated_xml_and_incomplete_reports(self):
        for xml in ['<feed/>', '<Report xmlns="http://xml.kishou.go.jp/jmaxml1/"/>']:
            with self.subTest(xml=xml), self.assertRaises(ValueError):
                inspect_document(ET.fromstring(xml))
