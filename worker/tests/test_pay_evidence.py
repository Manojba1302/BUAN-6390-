import unittest
import pay_evidence


def fitz_width(text, size=11):
    import fitz
    return fitz.get_text_length(text, fontsize=size)

class PayEvidenceTests(unittest.TestCase):
    def test_labelled_rate_and_title_are_distinct_from_gross(self):
        text = "Job Title: Student Assistant\nPay Rate: $617.50 Semimonthly\nGross Pay: $961.88"
        fields = pay_evidence.recover("paystub", [{"text": text, "page": 1}], {})
        self.assertEqual(fields["pay_rate"]["value"], "617.50")
        self.assertEqual(fields["pay_rate_basis"]["value"], "semimonthly")
        self.assertEqual(fields["position"]["value"], "Student Assistant")
    def test_model_guesses_are_removed_before_fields_are_saved(self):
        from worker.pipeline import _recover_evidence
        page = {"text": "Pay period: 01/01/2026 - 01/15/2026\nGross pay: 1500.00", "method": "native_text"}
        guessed = {key: {"value": value} for key, value in
                   (("pay_rate", "1500.00"), ("pay_date", "2026-01-15"), ("pay_rate_basis", "weekly"))}
        result = _recover_evidence("paystub", [page], guessed)
        self.assertTrue({"pay_rate", "pay_date", "pay_rate_basis"}.isdisjoint(result))
        self.assertEqual(result["gross_pay"]["value"], "1500.00")
        page["text"] += "\nCheck date: 01/19/2026\nPay Rate: $25.50 Hourly"
        result = _recover_evidence("paystub", [page], {})
        self.assertEqual(result["pay_date"]["value"], "2026-01-19")
        self.assertEqual(result["pay_rate"]["value"], "25.50")
        self.assertEqual(result["pay_rate_basis"]["value"], "hourly")

    def test_gross_only_and_conflicting_rates_are_not_contractual_rates(self):
        self.assertEqual(pay_evidence.recover("paystub", [{"text": "Gross Pay: $961.88 Semimonthly"}], {}), {})
        result = pay_evidence.recover("paystub", [{"text": "Pay Rate: $617.50 Semimonthly\nPay Rate: $700.00 Semimonthly"}], {})
        self.assertNotIn("pay_rate", result)
    def test_existing_corrections_are_preserved(self):
        result = pay_evidence.recover("paystub", [{"text": "Pay Rate: $617.50 Semimonthly"}], {"pay_rate": {}})
        self.assertNotIn("pay_rate", result)

    def test_employee_name_is_not_a_job_title(self):
        from worker.pipeline import _recover_evidence
        page = {"text": "Employee: QA Borrower\nEmployer: QA Payroll", "method": "native_text"}
        guess = {"position": {"value": "QA Borrower"}}
        self.assertNotIn("position", _recover_evidence("paystub", [page], guess))
        page["text"] += "\nPosition: Customer Support Specialist"
        result = _recover_evidence("paystub", [page], guess)
        self.assertEqual(result["position"]["value"], "Customer Support Specialist")

    def test_empty_title_does_not_capture_next_field_label(self):
        for text in ("Job Title: Pay Rate:", "Job Title:\nPay Rate:"):
            self.assertNotIn("position", pay_evidence.recover("paystub", [{"text": text}], {}))

    def test_pdf_column_order_recovers_title_and_rate_by_row(self):
        import fitz
        with fitz.open() as document:
            page = document.new_page()
            page.insert_text((30, 50), "Job Title:")
            page.insert_text((30, 70), "Pay Rate:")
            page.insert_text((150, 50), "Student Assistant")
            page.insert_text((150, 70), "$617.50 Semimonthly")
            result = pay_evidence.recover("paystub", [{"text": pay_evidence.aligned_labels(page), "page": 1}], {})
            self.assertEqual(result["position"]["value"], "Student Assistant")
            self.assertEqual(result["pay_rate"]["value"], "617.50")
            self.assertEqual(result["pay_rate_basis"]["value"], "semimonthly")

    def _column_page(self, document, rows, right_aligned=False):
        page = document.new_page()
        page.insert_text((410, 200), "This period")
        page.insert_text((500, 200), "Year to date")
        for y, label, current, ytd in rows:
            page.insert_text((50, y), label)
            if right_aligned:
                page.insert_text((470 - fitz_width(current), y), current)
                page.insert_text((565 - fitz_width(ytd), y), ytd)
            else:
                page.insert_text((410, y), current)
                page.insert_text((500, y), ytd)
        return page

    def test_this_period_and_year_to_date_columns_are_read_by_position(self):
        import fitz
        with fitz.open() as document:
            page = self._column_page(document, [(230, "Gross pay", "2,522.00", "52,460.00"),
                                                (260, "Net pay", "1,951.97", "40,593.81")])
            fields = pay_evidence.recover("paystub", [{"text": pay_evidence.aligned_labels(page), "page": 1}], {})
        self.assertEqual(fields["gross_pay"]["value"], "2522.00")
        self.assertEqual(fields["ytd_gross"]["value"], "52460.00")
        self.assertEqual(fields["net_pay"]["value"], "1951.97")

    def test_right_aligned_columns_are_read(self):
        import fitz
        with fitz.open() as document:
            page = self._column_page(document, [(230, "Gross pay", "2,522.00", "52,460.00")], right_aligned=True)
            fields = pay_evidence.recover("paystub", [{"text": pay_evidence.aligned_labels(page), "page": 1}], {})
        self.assertEqual(fields["gross_pay"]["value"], "2522.00")
        self.assertEqual(fields["ytd_gross"]["value"], "52460.00")

    def test_two_gross_rows_or_no_header_read_nothing(self):
        import fitz
        with fitz.open() as document:
            page = self._column_page(document, [(230, "Gross pay", "2,522.00", "52,460.00"),
                                                (260, "Gross pay", "2,600.00", "55,060.00")])
            self.assertNotIn("Gross pay:", pay_evidence.aligned_labels(page))
            bare = document.new_page()
            bare.insert_text((50, 230), "Gross pay")
            bare.insert_text((410, 230), "2,522.00")
            bare.insert_text((500, 230), "52,460.00")
            self.assertEqual(pay_evidence.aligned_labels(bare), "")

    def test_pay_date_on_the_line_after_its_label_is_read(self):
        page = {"text": "Pay period:\n10/16/2026 - 10/31/2026\nPay date:\n11/05/2026\nPay frequency:\nSemi-monthly", "page": 1}
        self.assertEqual(pay_evidence.printed_terms([page])["pay_date"]["value"], "2026-11-05")

    def test_spelled_out_year_to_date_gross_is_read(self):
        for printed in ("Year to date gross: $49,980.00", "Year-to-date gross pay: 49,980.00", "YTD Gross Earnings: 49,980.00"):
            page = {"text": "Gross pay: $2,280.00\n" + printed, "page": 1}
            found = pay_evidence.recover("paystub", [page], {})
            self.assertEqual(found["ytd_gross"]["value"], "49980.00", printed)
            self.assertEqual(found["gross_pay"]["value"], "2280.00", printed)

    def test_payroll_advice_date_is_the_pay_date(self):
        page = {"text": "Pay Begin Date:  08/16/2026 Business Unit: DAL01\nPay End Date:  08/31/2026 Advice Date:  09/15/2026", "page": 1}
        self.assertEqual(pay_evidence.printed_terms([page])["pay_date"]["value"], "2026-09-15")

    def test_advice_number_is_not_read_as_a_date(self):
        page = {"text": "Advice #:  000000002240701\nAdvice Date:  09/15/2026", "page": 1}
        self.assertEqual(pay_evidence.printed_terms([page])["pay_date"]["value"], "2026-09-15")

    def test_two_different_pay_dates_read_nothing(self):
        page = {"text": "Pay date:\n11/05/2026\nPay date: 11/20/2026", "page": 1}
        self.assertNotIn("pay_date", pay_evidence.printed_terms([page]))

    def test_current_categories_and_explicit_zero_are_recovered(self):
        fields = pay_evidence.recover("paystub", [{"page":2,"text":"Regular earnings: $961.88\nOvertime: 0.00\nTotal deductions: 29.10\nFederal withholding: 29.10"}], {})
        self.assertEqual(fields["regular_pay"]["value"], "961.88")
        self.assertEqual(fields["overtime_pay"]["value"], "0.00")
        self.assertEqual(fields["total_deductions"]["page"], 2)

    def test_ytd_multi_column_and_conflicting_amounts_remain_unknown(self):
        text = "YTD Regular pay: 9999.00\nRegular pay: 100.00 9999.00\nOvertime: 12.00\nOvertime: 14.00"
        result = pay_evidence.recover("paystub", [{"text":text}], {})
        self.assertNotIn("regular_pay", result)
        self.assertNotIn("overtime_pay", result)

    def test_saved_blank_category_is_not_overwritten(self):
        result = pay_evidence.recover("paystub", [{"text":"Regular pay: 961.88"}], {"regular_pay":{"value":""}})
        self.assertNotIn("regular_pay", result)

    def test_pdf_current_column_is_separate_from_ytd(self):
        import fitz
        with fitz.open() as doc:
            page = doc.new_page()
            page.insert_text((150,50), "Current")
            page.insert_text((250,50), "YTD")
            page.insert_text((30,65), "Regular (T)")
            page.insert_text((180,65), "961.88")
            page.insert_text((270,65), "13748.14")
            result = pay_evidence.recover("paystub", [{"text":pay_evidence.aligned_labels(page),"page":1}], {})
            self.assertEqual(result["regular_pay"]["value"], "961.88")
            self.assertNotIn("overtime_pay", result)

    def test_earnings_subheading_excludes_hours_and_ytd(self):
        import fitz
        with fitz.open() as doc:
            p = doc.new_page()
            for x,y,value in [(180,50,"Current"),(340,50,"YTD"),(185,60,"Hours"),(240,60,"Earnings"),(340,60,"Hours"),(390,60,"Earnings"),(30,70,"Regular (T)"),(185,70,"67.50"),(240+fitz.get_text_length("Earnings",fontsize=11)-fitz.get_text_length("961.88",fontsize=11),70,"961.88"),(340,70,"1021.50"),(380,70,"13689.64")]:
                p.insert_text((x,y),value)
            # Explicit amount alignment is required, not a guess from the largest number.
            result = pay_evidence.aligned_labels(p)
            self.assertIn("Regular earnings: 961.88", result)
            self.assertNotIn("Regular earnings: 67.50", result)
            self.assertNotIn("Regular earnings: 13689.64", result)


class SummaryCurrentColumnTests(unittest.TestCase):
    def test_current_deductions_are_not_ytd_taxes(self):
        import fitz
        import pay_evidence
        doc=fitz.open();page=doc.new_page()
        headers=[(80,"TOTAL GROSS"),(170,"FED TAXABLE GROSS"),(280,"TOTAL TAXES"),(370,"TOTAL DEDUCTIONS"),(500,"NET PAY")]
        for x,label in headers:
            page.insert_text((x,100),label,fontsize=7)
        page.insert_text((20,108),"Current",fontsize=7)
        page.insert_text((20,116),"YTD",fontsize=7)
        for x,value in [(100,"961.88"),(200,"961.88"),(300,"29.10"),(420,"0.00"),(520,"932.78")]:
            page.insert_text((x,108),value,fontsize=7)
        page.insert_text((300,116),"327.45",fontsize=7)
        self.assertIn("Total deductions: 0.00",pay_evidence._summary_amounts(page,page.get_text("words")))
        doc.close()
