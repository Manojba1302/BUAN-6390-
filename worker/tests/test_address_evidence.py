import unittest
from unittest.mock import patch
import address_evidence
from worker import pipeline

QUOTE = "BHARAT SAI GANTA 905 W PRESIDENT GEORGE BUSH HWY APT 1 RICHARDSON TX 75080-1206"

class AddressEvidenceTests(unittest.TestCase):
    def fields(self):
        return {"employee_name": {"value": "BHARAT SAI GANTA", "quote": QUOTE, "page": 1}}

    def test_owner_address_recovers_all_parts_and_source(self):
        result = address_evidence.recover("w2", self.fields())
        self.assertEqual(result["address"]["value"], "905 W PRESIDENT GEORGE BUSH HWY APT 1")
        self.assertEqual(result["city"]["value"], "RICHARDSON")
        self.assertEqual(result["zip"]["value"], "75080-1206")
        self.assertEqual(result["city"]["quote"], QUOTE)

    def test_employer_and_ambiguous_quotes_do_not_supply_address(self):
        self.assertEqual(address_evidence.recover("w2", {"employer_name": self.fields()["employee_name"]}), {})
        fields = self.fields(); fields["employee_name"]["quote"] += " 1 OTHER ROAD DALLAS TX 75201"
        self.assertEqual(address_evidence.recover("w2", fields), {})

    def test_existing_parts_and_intentional_blanks_are_not_replaced(self):
        fields = self.fields(); fields["address"] = {"value": "Different address"}
        self.assertEqual(address_evidence.recover("w2", fields), {})
        fields = self.fields(); fields["city"] = {"value": ""}
        self.assertNotIn("city", address_evidence.recover("w2", fields))

    def test_initial_upload_extracts_missing_parts_without_second_model_call(self):
        with patch.object(pipeline.ollama, "generate_json", return_value={"fields": self.fields()}) as model:
            result = pipeline.extract({"pages": [{"text": QUOTE}]}, "w2")
        self.assertEqual(model.call_count, 1)
        self.assertEqual(result["city"]["value"], "RICHARDSON")

    def test_owner_block_recovers_when_name_quote_omits_address(self):
        fields = {"account_holder": {"value": "EXAMPLE PERSON", "quote": "EXAMPLE PERSON"}}
        page = {"page": 1, "text": "Bank address\n100 BANK ROAD\nTAMPA FL 33622\nEXAMPLE PERSON\n905 EXAMPLE HWY\nAPT 12\nRICHARDSON, TX 75080-1207\nAccount summary"}
        result = address_evidence.recover_pages("bank_statement", [page], fields)
        self.assertEqual(result["address"]["value"], "905 EXAMPLE HWY APT 12")
        self.assertEqual(result["city"]["value"], "RICHARDSON")
        self.assertNotIn("BANK ROAD", result["address"]["value"])

    def test_conflicting_owner_blocks_are_left_unresolved(self):
        fields = {"account_holder": {"value": "EXAMPLE PERSON"}}
        pages = [{"text": "EXAMPLE PERSON\n1 FIRST ROAD\nDALLAS TX 75201"}, {"text": "EXAMPLE PERSON\n2 SECOND ROAD\nAUSTIN TX 78701"}]
        self.assertEqual(address_evidence.recover_pages("bank_statement", pages, fields), {})


class IssuerAddressTests(unittest.TestCase):
    """The bank's or employer's own address must never become the person's address."""

    def field(self, value, quote):
        return {"value": value, "normalized": value, "quote": quote, "page": 1}

    def test_bank_return_address_is_dropped(self):
        line = "Bank of America, N.A. P.O. Box 25118 Tampa, FL 33622-5118"
        fields = {"account_holder": self.field("BHARAT SAI GANTA", "BHARAT SAI GANTA"),
                  "institution": self.field("Bank of America", "Bank of America"),
                  "city": self.field("Tampa", line), "state": self.field("FL", line), "zip": self.field("33622", line)}
        kept = address_evidence.drop_issuer_address("bank_statement", fields)
        self.assertNotIn("city", kept); self.assertNotIn("state", kept); self.assertNotIn("zip", kept)
        self.assertIn("account_holder", kept)

    def test_bank_words_alone_are_enough(self):
        line = "Customer service P.O. Box 15284 Wilmington, DE 19850 Member FDIC Example Bank"
        fields = {"account_holder": self.field("RILEY SAMPLE", "RILEY SAMPLE"), "city": self.field("Wilmington", line)}
        self.assertNotIn("city", address_evidence.drop_issuer_address("bank_statement", fields))

    def test_holder_address_is_kept(self):
        quote = "BHARAT SAI GANTA 905 W President George Bush Hwy Richardson TX 75080"
        fields = {"account_holder": self.field("BHARAT SAI GANTA", "BHARAT SAI GANTA"),
                  "institution": self.field("Bank of America", "Bank of America"),
                  "address": self.field("905 W President George Bush Hwy", quote), "city": self.field("Richardson", quote)}
        self.assertEqual(fields, address_evidence.drop_issuer_address("bank_statement", fields))

    def test_employer_address_on_a_pay_stub_is_dropped(self):
        line = "Bluebonnet Test Logistics LLC 500 Sample Parkway, Austin, TX 78702"
        fields = {"employee_name": self.field("Riley Sample", "Employee: Riley Sample"),
                  "employer_name": self.field("Bluebonnet Test Logistics LLC", "Bluebonnet Test Logistics LLC"),
                  "address": self.field("500 Sample Parkway", line), "city": self.field("Austin", line)}
        kept = address_evidence.drop_issuer_address("paystub", fields)
        self.assertNotIn("address", kept); self.assertNotIn("city", kept)

    def test_the_holder_block_is_then_found_on_the_page(self):
        pages = [{"page": 1, "method": "native_text", "text": "Bank of America, N.A.\nP.O. Box 25118\nTampa, FL 33622-5118\n\nBHARAT SAI GANTA\n905 W PRESIDENT GEORGE BUSH HWY\nRICHARDSON, TX 75080\n"}]
        fields = {"account_holder": self.field("BHARAT SAI GANTA", "BHARAT SAI GANTA")}
        found = address_evidence.recover_pages("bank_statement", pages, fields)
        self.assertEqual(found["city"]["value"].upper(), "RICHARDSON")
        self.assertEqual(found["zip"]["value"], "75080")
