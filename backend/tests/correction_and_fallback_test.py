"""Corrections keep 'confirmed' apart from 'corrected', a missing value can be supplied, and a field
question whose value was never read falls through to document search instead of 'not extracted'."""
import unittest
import uuid
from unittest.mock import MagicMock, Mock, patch

from fastapi import HTTPException

from app.api.v1 import documents
from app.db.models import Extraction
from app.services import document_answers


def _row(tag="paystub"):
    return Mock(file_id=uuid.uuid4(), document_tag=tag)


class CorrectionTests(unittest.TestCase):
    def _read(self, row, **values):
        return Extraction(extraction_id=uuid.uuid4(), file_id=row.file_id, **values)

    def test_same_value_is_confirmed_not_corrected(self):
        row = _row()
        ext = self._read(row, field_name="pay_rate", value_raw="26.00")
        db = MagicMock(get=Mock(return_value=ext))
        item = documents.CorrectionIn(extraction_id=ext.extraction_id, value=" $26.00 ")
        self.assertEqual(documents._apply_correction(db, row, item), "confirmed")
        self.assertEqual(ext.review_state, "confirmed")
        self.assertIsNone(ext.corrected_value)

    def test_changed_value_is_corrected(self):
        row = _row()
        ext = self._read(row, field_name="pay_rate", value_raw="26.00")
        db = MagicMock(get=Mock(return_value=ext))
        item = documents.CorrectionIn(extraction_id=ext.extraction_id, value="27.00")
        self.assertEqual(documents._apply_correction(db, row, item), "corrected")
        self.assertEqual(ext.corrected_value, "27.00")

    def test_missing_value_can_be_supplied_by_field_name(self):
        row = _row()
        db = MagicMock(scalar=Mock(return_value=None))
        item = documents.CorrectionIn(field_name="gross_pay", value="2522.00")
        self.assertEqual(documents._apply_correction(db, row, item), "corrected")
        added = db.add.call_args[0][0]
        self.assertEqual((added.field_name, added.corrected_value, added.review_state), ("gross_pay", "2522.00", "corrected"))

    def test_field_the_type_does_not_carry_is_refused(self):
        with self.assertRaises(HTTPException) as caught:
            documents._apply_correction(MagicMock(), _row(), documents.CorrectionIn(field_name="ssn", value="1"))
        self.assertEqual(caught.exception.status_code, 400)

    def test_another_files_extraction_is_ignored(self):
        row = _row()
        other = Extraction(extraction_id=uuid.uuid4(), file_id=uuid.uuid4(), field_name="pay_rate", value_raw="1.00")
        db = MagicMock(get=Mock(return_value=other))
        self.assertIsNone(documents._apply_correction(db, row, documents.CorrectionIn(extraction_id=other.extraction_id, value="9")))
        self.assertIsNone(other.corrected_value)


class UnreadFieldFallbackTests(unittest.TestCase):
    def _ask(self, question, has_field):
        stub = Mock(file_id=uuid.uuid4(), original_name="stub.pdf", document_tag="paystub", status="completed")
        db = MagicMock()
        db.scalars.return_value.all.return_value = [stub]
        with patch.object(document_answers, "_has_field", return_value=has_field), \
                patch.object(document_answers, "_reply", return_value={"answer": "from fields"}):
            return document_answers.answer(db, Mock(customer_id=uuid.uuid4()), None, question)

    def test_unread_gross_pay_goes_to_document_search(self):
        self.assertIsNone(self._ask("What is my gross pay?", has_field=False))

    def test_read_gross_pay_is_answered_from_fields(self):
        self.assertEqual(self._ask("What is my gross pay?", has_field=True)["answer"], "from fields")

    def test_unread_sensitive_field_never_falls_through_to_page_text(self):
        with patch.object(document_answers, "_has_field", return_value=False):
            self.assertFalse(document_answers._none_read(MagicMock(), [Mock(status="completed")], ("ssn", "employee_ssn")))


if __name__ == "__main__":
    unittest.main()
