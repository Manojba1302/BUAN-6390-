import os
import unittest
from unittest.mock import patch
from uuid import uuid4
from fastapi import HTTPException
from app.api.v1 import chat, applications
from app.services import application_chat as service
from tests import postgres_test

class IntentTests(unittest.TestCase):
    def test_questions(self):
        for q in ("Where is my loan right now and what's the next step?", "What is my application progress?", "What is the next step?"):
            self.assertEqual(service.intent(q),"progress")
        for q in ("What documents do you still need from me?", "Which documents are outstanding?", "What documents are missing?"):
            self.assertEqual(service.intent(q),"documents")
        self.assertIsNone(service.intent("What is the expiry date on my license?"))

@unittest.skipUnless(os.getenv("HOMEFLOW_DB_TEST")=="1","requires PostgreSQL")
class ApplicationChatTests(unittest.TestCase):
    setUp=postgres_test.DatabaseTests.setUp
    tearDown=postgres_test.DatabaseTests.tearDown
    _file=postgres_test.DatabaseTests._file

    def ask(self,q,application_id=None):
        with patch.object(chat.ollama,"embed",side_effect=AssertionError("No model needed")):
            return chat.ask(chat.Ask(question=q,application_id=application_id or self.app_row.application_id),self.db,self.customer)

    def test_team_requests_use_live_status_and_offer_documents_link(self):
        app_id = self.app_row.application_id
        loan_id = uuid4()
        lender = {"loan_id": loan_id, "lender": "Test Lending", "stage": "Documents pending"}
        rows = [{"title": "November bank statement", "status": "requested"},
                {"title": "2025 W-2", "status": "received"},
                {"title": "Pay stub", "status": "accepted"},
                {"title": "October statement", "status": "rejected", "reason": "Page 2 is missing"}]
        with patch.object(service.lender_link, "linked_lenders", return_value=[lender]), \
             patch.object(service.lender_link, "lender_request", return_value=rows) as requests:
            result = self.ask("What has my processor asked me to send?")
            for line in ("Needed: November bank statement", "Sent for review: 2025 W-2", "Accepted: Pay stub",
                         "Replacement needed: October statement", "Page 2 is missing"):
                self.assertIn(line, result["answer"])
            self.assertNotIn("application checklist still needs", result["answer"])
            self.assertEqual(result["actions"][0]["application_id"], str(app_id))
            requests.assert_called_with("GET", f"/internal/requests/{self.customer.customer_id}/{app_id}/{loan_id}", timeout=3)
            rows[0]["status"] = "received"
            changed = self.ask("What's still missing?")["answer"]
            self.assertIn("application checklist", changed)
            self.assertIn("Sent for review: November bank statement", changed)
            self.assertNotIn("Needed: November bank statement", changed)

    def test_request_service_outage_is_not_an_empty_checklist(self):
        with patch.object(service.lender_link, "linked_lenders", side_effect=HTTPException(503)):
            answer = self.ask("What document requests do I have?")["answer"]
        self.assertIn("couldn't load", answer)
        self.assertNotIn("no document requests", answer)

    def test_vault_request_links_are_scoped_to_owned_applications(self):
        with patch.object(service.lender_link, "linked_lenders", return_value=[]) as links:
            answer = service.answer(self.db, self.customer, None, "What did the lender ask for?")
        links.assert_called_once_with(self.customer.customer_id, self.app_row.application_id, timeout=3)
        self.assertIn("No lender is connected", answer["answer"])
        self.assertNotIn("actions", answer)

    def test_progress_matches_tracker(self):
        state=applications.progress(self.app_row.application_id,self.db,self.customer)
        result=self.ask("Where is my loan right now and what's the next step?")
        self.assertIn(str(state["percent"])+"%",result["answer"])
        self.assertIn("not lender approval",result["answer"])
        self.assertEqual(result["citations"],[])

    def test_missing_counts_update_after_upload(self):
        before=applications._missing_documents(self.db,self.app_row)
        self.assertTrue(before)
        item=before[0]
        files=[self._file(item["document_tag"]) for _ in range(item["need"])]
        unread=self.ask("What documents do you still need from me?")["answer"]
        self.assertIn(f"- {item['display_name']}: {item['need']} more needed (0 of {item['need']} read; {item['need']} could not be read)", unread)
        from app.db.models import Extraction
        for file in files: self.db.add(Extraction(file_id=file.file_id,field_name="employer_name",value_raw="Example"))
        self.db.commit()
        result=self.ask("What documents do you still need from me?")
        self.assertNotIn("- "+item["display_name"]+":",result["answer"])
        self.assertIn("checklist",result["answer"])

    def test_files_still_being_read_do_not_count_yet(self):
        item=applications._missing_documents(self.db,self.app_row)[0]
        file=self._file(item["document_tag"]);file.status="processing";self.db.commit()
        counts=applications.document_counts(self.db,self.app_row.application_id,item["document_tag"])
        self.assertEqual((counts["have"],counts["reading"],counts["unread"]),(0,1,0))
        self.assertIn("1 still being read",self.ask("What documents do you still need from me?")["answer"])

    def test_failed_files_are_not_presented_as_accepted(self):
        file=self._file("paystub");file.status="failed";self.db.commit()
        self.assertIn("failed processing",self.ask("Which documents are outstanding?")["answer"])

    def test_submitted_does_not_claim_approval(self):
        self.app_row.status="submitted";self.db.commit()
        result=self.ask("What is my application status?")["answer"]
        self.assertIn("has been submitted",result)
        self.assertIn("not lender approval",result)

    def test_unknown_application_denied(self):
        with self.assertRaises(HTTPException) as caught:self.ask("What is my application status?",uuid4())
        self.assertEqual(caught.exception.status_code,404)

    def test_no_application_answers_for_each_application(self):
        # Changed November 2026: the vault chat answers for every application instead of asking for one.
        result=service.answer(self.db,self.customer,None,"What documents are missing?")
        self.assertIn(service.name(self.db,self.app_row)+":",result["answer"])
        self.assertIn("more needed",result["answer"])

    def test_approval_guard_preserved(self):
        self.assertIn("can't tell",self.ask("Am I approved? What is my application status?")["answer"])

    def test_conversation_persists_application_answer(self):
        path="/api/v1/chat/conversations"
        created=self.client.post(path,json={"application_id":str(self.app_row.application_id)})
        route=path+"/"+created.json()["conversation_id"]
        result=self.client.post(route+"/messages",json={"question":"And what is my application progress?"})
        self.assertEqual(result.status_code,200)
        saved=self.client.get(route)
        self.assertIn("Application completion",saved.text)
