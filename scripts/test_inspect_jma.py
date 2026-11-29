import unittest
import xml.etree.ElementTree as ET

from inspect_jma import inspect_document


class InspectionTests(unittest.TestCase):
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

    def test_rejects_unrelated_xml_and_incomplete_reports(self):
        for xml in ['<feed/>', '<Report xmlns="http://xml.kishou.go.jp/jmaxml1/"/>']:
            with self.subTest(xml=xml), self.assertRaises(ValueError):
                inspect_document(ET.fromstring(xml))
