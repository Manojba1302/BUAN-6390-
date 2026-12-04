"""Forms the loan team asks the borrower to fill and sign (Dec 3).

HomeDeed keeps the form and how it is set up; HomeFlow shows the questions, fills in what the application already
knows, and sends the answers and typed signature back. Application values are read here, on the server, so the
borrower confirms what HomeFlow has on file rather than typing it again.
"""
import os
from uuid import UUID

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.v1.applications import _owned
from app.api.v1.lender_link import key
from app.core.security import current_customer
from app.db.models import ApplicationField, Customer
from app.db.session import get_db
from app.services import audit

router = APIRouter()
LABELS = {"full_name": "Full name", "legalName": "Name as printed on your ID", "firstName": "First name", "lastName": "Last name",
          "email": "Email", "phone": "Mobile phone", "current_address": "Current address", "property_address": "Property address"}


def _call(method: str, path: str, **kwargs) -> httpx.Response:
    """HomeDeed's answer as is. Its 422 and 409 messages are written for the borrower and are passed on."""
    base = os.getenv("HOMEDEED_INTERNAL_URL", "http://host.docker.internal:8100/api").rstrip("/")
    try:
        result = httpx.request(method, base + path, headers={"X-Loan-Link": key()}, timeout=45, **kwargs)
    except httpx.RequestError:
        raise HTTPException(503, "Your lender's service is unavailable. Try again in a moment.")
    if result.status_code in (409, 422):
        detail = result.json().get("detail") if result.headers.get("content-type", "").startswith("application/json") else None
        raise HTTPException(result.status_code, detail if isinstance(detail, str) else "Check your answers and try again.")
    if result.status_code == 404:
        raise HTTPException(404, "This form is no longer available.")
    if result.status_code != 200:
        raise HTTPException(503, "Your lender's service is unavailable. Try again in a moment.")
    return result


def application_values(db: Session, app, customer: Customer) -> dict:
    """What HomeFlow already knows about the borrower, by the keys a form setup can ask for."""
    rows = db.execute(select(ApplicationField.field_name, ApplicationField.value)
                      .where(ApplicationField.application_id == app.application_id)).all()
    field = {name: (value or "").strip() for name, value in rows}
    first = field.get("firstName") or customer.first_name or ""
    last = field.get("lastName") or customer.last_name or ""
    return {"full_name": " ".join(p for p in (first, last) if p), "legalName": field.get("legalName", ""), "firstName": first,
            "lastName": last, "email": field.get("email") or customer.email or "", "phone": field.get("phone") or customer.phone or "",
            "current_address": _address(field, "addr1", "city", "state", "zip"),
            "property_address": _address(field, "propAddr1", "propCity", "propState", "propZip")}


def _address(field: dict, street: str, city: str, state: str, zip_code: str) -> str:
    """One line, as a form prints it: "12 Elm St, Dallas, TX 75080"."""
    line = ", ".join(p for p in (field.get(street), field.get(city)) if p)
    place = " ".join(p for p in (field.get(state), field.get(zip_code)) if p)
    return ", ".join(p for p in (line, place) if p)


def _path(customer: Customer, app: UUID, loan: UUID, rid: UUID) -> str:
    return f"/internal/forms/{customer.customer_id}/{app}/{loan}/{rid}"


@router.get("/applications/{app}/lenders/{loan}/forms/{rid}")
def form(app: UUID, loan: UUID, rid: UUID, customer: Customer = Depends(current_customer), db: Session = Depends(get_db)):
    application = _owned(db, app, customer)
    data = _call("GET", _path(customer, app, loan, rid)).json()
    known = application_values(db, application, customer)
    data["application_values"] = [{"key": k, "label": LABELS.get(k, k), "value": known.get(k, "")} for k in data.pop("application_sources", [])]
    for question in data.get("questions", []):
        if question.get("from"):   # filled in from the application; the borrower can correct it on this form
            question["default"] = known.get(question["from"], "")
    data["your_name"] = known["full_name"]
    return data


class Answers(BaseModel):
    answers: dict[str, str] = Field(default_factory=dict, max_length=200)
    model_config = {"extra": "forbid"}


class Signature(Answers):
    signer: str = Field(min_length=1, max_length=120)
    consent: bool = False


@router.post("/applications/{app}/lenders/{loan}/forms/{rid}/preview/{page}")
def preview(app: UUID, loan: UUID, rid: UUID, page: int, body: Answers,
            customer: Customer = Depends(current_customer), db: Session = Depends(get_db)):
    application = _owned(db, app, customer)
    payload = {"answers": body.answers, "application": application_values(db, application, customer)}
    result = _call("POST", _path(customer, app, loan, rid) + f"/preview/{page}", json=payload)
    return Response(result.content, media_type="image/png", headers={"Cache-Control": "no-store"})


@router.post("/applications/{app}/lenders/{loan}/forms/{rid}/sign")
def sign(app: UUID, loan: UUID, rid: UUID, body: Signature, request: Request,
         customer: Customer = Depends(current_customer), db: Session = Depends(get_db)):
    application = _owned(db, app, customer)
    payload = {"answers": body.answers, "signer": body.signer, "consent": body.consent,
               "application": application_values(db, application, customer)}
    result = _call("POST", _path(customer, app, loan, rid) + "/sign", json=payload).json()
    audit.record(db, action="lender.form_signed", customer_id=customer.customer_id, application_id=app)
    db.commit()
    return result


@router.get("/applications/{app}/lenders/{loan}/forms/{rid}/signed")
def signed_copy(app: UUID, loan: UUID, rid: UUID, customer: Customer = Depends(current_customer), db: Session = Depends(get_db)):
    _owned(db, app, customer)
    result = _call("GET", _path(customer, app, loan, rid) + "/signed")
    return Response(result.content, media_type="application/pdf",
                    headers={"Content-Disposition": result.headers.get("content-disposition", 'attachment; filename="signed-form.pdf"')})


@router.get("/applications/{app}/lenders/{loan}/forms/{rid}/blank")
def blank_copy(app: UUID, loan: UUID, rid: UUID, customer: Customer = Depends(current_customer), db: Session = Depends(get_db)):
    """The blank form for a Download and return request, straight from the lender."""
    _owned(db, app, customer)
    result = _call("GET", _path(customer, app, loan, rid) + "/blank")
    return Response(result.content, media_type="application/pdf",
                    headers={"Content-Disposition": result.headers.get("content-disposition", 'attachment; filename="form.pdf"')})


class Reason(BaseModel):
    reason: str = Field(default="", max_length=500)
    model_config = {"extra": "forbid"}


@router.post("/applications/{app}/lenders/{loan}/forms/{rid}/answers")
def send_answers(app: UUID, loan: UUID, rid: UUID, body: Answers, customer: Customer = Depends(current_customer), db: Session = Depends(get_db)):
    """Step 1 of a two-step form: the borrower's answers go to the loan team, without a signature."""
    application = _owned(db, app, customer)
    payload = {"answers": body.answers, "application": application_values(db, application, customer)}
    result = _call("POST", _path(customer, app, loan, rid) + "/answers", json=payload).json()
    audit.record(db, action="lender.form_answered", customer_id=customer.customer_id, application_id=app)
    db.commit()
    return result


@router.post("/applications/{app}/lenders/{loan}/forms/{rid}/flag")
def something_wrong(app: UUID, loan: UUID, rid: UUID, body: Reason, customer: Customer = Depends(current_customer), db: Session = Depends(get_db)):
    """Before signing, the borrower tells the loan team something on the finished form is wrong."""
    _owned(db, app, customer)
    result = _call("POST", _path(customer, app, loan, rid) + "/flag", json={"reason": body.reason}).json()
    audit.record(db, action="lender.form_flagged", customer_id=customer.customer_id, application_id=app)
    db.commit()
    return result
