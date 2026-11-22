"""The Documents step follows the lender's requests; any trouble reaching HomeDeed keeps the standard list."""
from uuid import uuid4
from unittest.mock import patch

from fastapi import HTTPException

from app.services import lender_scope


def test_request_titles_map_to_document_types():
    assert lender_scope.request_tag("Most recent pay stub") == "paystub"
    assert lender_scope.request_tag("W-2") == "w2"
    assert lender_scope.request_tag("2025 W2") == "w2"
    assert lender_scope.request_tag("Bank statement") == "bank_statement"
    assert lender_scope.request_tag("Driver's license") == "drivers_license"
    assert lender_scope.request_tag("Gift letter") is None


def answers(path_map):
    def fake(method, path, **kwargs):
        for part, value in path_map.items():
            if part in path:
                return value
        raise AssertionError(path)
    return fake


def test_scope_is_the_requested_types():
    fake = answers({"/internal/destinations/": [{"loan_id": "L1", "lender": "Lahari P bank", "stage": "Documents pending"}],
                    "/internal/requests/": [{"title": "Most recent pay stub"}, {"title": "W-2"}, {"title": "Gift letter"}]})
    with patch("app.api.v1.lender_link.lender_request", side_effect=fake):
        scope = lender_scope.lender_scope(uuid4(), uuid4())
    assert scope == {"lenders": ["Lahari P bank"], "tags": {"paystub", "w2"}}


def test_no_requests_means_the_standard_list():
    fake = answers({"/internal/destinations/": [{"loan_id": "L1", "lender": "Lahari P bank", "stage": "In progress"}], "/internal/requests/": []})
    with patch("app.api.v1.lender_link.lender_request", side_effect=fake):
        assert lender_scope.lender_scope(uuid4(), uuid4()) is None


def test_homedeed_unreachable_means_the_standard_list():
    with patch("app.api.v1.lender_link.lender_request", side_effect=HTTPException(503, "Lender service unavailable.")):
        assert lender_scope.lender_scope(uuid4(), uuid4()) is None
