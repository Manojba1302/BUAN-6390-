"""Which document types the borrower's lender actually asked for.

When an application is linked to a lender loan and the loan team has asked for documents, the Documents
step and its completeness follow those requests instead of HomeFlow's standard list. Anything that goes
wrong reaching HomeDeed (no link, no key, service down) falls back to the standard list, so a borrower is
never blocked by the lender link.
"""
import re
from uuid import UUID

from fastapi import HTTPException

# Request titles are free text written by the loan team; these patterns map them to HomeFlow document types.
TAGS = ((r"pay ?stub|earnings statement", "paystub"), (r"\bw-?2\b", "w2"), (r"\bbank\b", "bank_statement"),
        (r"driver|licen[cs]e|photo id", "drivers_license"), (r"social security|\bssn\b", "ssn_card"))


def request_tag(title: str) -> str | None:
    """The HomeFlow document type a request title means, or None for something outside the standard types."""
    text = str(title or "").lower()
    return next((tag for pattern, tag in TAGS if re.search(pattern, text)), None)


def lender_scope(customer_id: UUID, application_id: UUID) -> dict | None:
    """{"lenders": [...], "tags": {...}} when a linked lender has asked for documents, else None."""
    from app.api.v1.lender_link import lender_request   # imported here: lender_link imports the applications module
    try:
        loans = lender_request("GET", f"/internal/destinations/{customer_id}/{application_id}")
        titles = [r["title"] for loan in loans
                  for r in lender_request("GET", f"/internal/requests/{customer_id}/{application_id}/{loan['loan_id']}")]
    except (HTTPException, KeyError, TypeError, ValueError):
        return None
    if not titles:
        return None
    return {"lenders": sorted({loan["lender"] for loan in loans}), "tags": {t for t in map(request_tag, titles) if t}}
