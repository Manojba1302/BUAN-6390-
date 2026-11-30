"""A loan the lender closed (withdrawn or expired) explains itself to the borrower before anything else is checked."""
import unittest
from unittest.mock import patch
from uuid import uuid4

from fastapi import HTTPException

from app.api.v1 import applications


class Customer:
    customer_id = uuid4()


def loan(stage, **extra):
    return {"loan_id": str(uuid4()), "lender": "Sample Lending (sample)", "stage": stage, **extra}


class LenderClosedTests(unittest.TestCase):
    def refused(self, call, *lenders):
        with patch("app.api.v1.lender_link.linked_lenders", return_value=list(lenders)):
            with self.assertRaises(HTTPException) as caught:
                call(Customer, uuid4())
        return caught.exception

    def test_submit_names_the_withdrawal_or_expiry(self):
        self.assertEqual(self.refused(applications._check_lender_submission, loan("Withdrawn")).detail,
                         "Your lender withdrew this application.")
        self.assertIn("expired", self.refused(applications._check_lender_submission, loan("Expired")).detail)
        self.assertIn("reviewing a withdrawal",
                      self.refused(applications._check_lender_submission, loan("In progress", withdrawal_status="pending")).detail)

    def test_submit_checks_the_lender_before_missing_answers(self):
        with patch("app.api.v1.lender_link.linked_lenders", return_value=[loan("Withdrawn")]), \
             patch.object(applications, "_ready_for_submission", side_effect=AssertionError("checked answers first")):
            app = type("App", (), {"status": "draft"})()
            db = type("Db", (), {"scalar": lambda self, *_: app})()
            with self.assertRaises(HTTPException) as caught:
                applications.submit(uuid4(), db=db, customer=Customer)
        self.assertEqual(caught.exception.status_code, 409)

    def test_retaining_an_application_does_not_require_a_working_lender_connection(self):
        with patch.object(applications, "_owned"), \
             patch("app.api.v1.lender_link.linked_lenders", side_effect=AssertionError("requested remote lookup")):
            with self.assertRaises(HTTPException) as caught:
                applications.retain_application(uuid4(), db=None, customer=Customer)
        self.assertEqual(caught.exception.status_code, 409)
        self.assertIn("Applications stay in your records", caught.exception.detail)

    def test_no_lender_means_no_submission_refusal(self):
        with patch("app.api.v1.lender_link.linked_lenders", return_value=[]):
            applications._check_lender_submission(Customer, uuid4())


if __name__ == "__main__":
    unittest.main()
