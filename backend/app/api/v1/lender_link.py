"""Borrower-confirmed application sharing with the lender service."""
import os
import secrets
from typing import Annotated
from urllib.parse import quote
from uuid import UUID

import httpx
from fastapi import APIRouter, Depends, Header, HTTPException, Response
from pydantic import BaseModel, Field
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy import select, tuple_
from sqlalchemy.orm import Session

from app.api.v1.applications import _owned, _account_defaults
from app.services import audit
from app.core.security import current_customer
from app.db.models import SubmissionFile, SubmissionRecord, Application, AuthAccount, Customer, File
from app.db.session import get_db
from app.services import attachments, storage, versions

router = APIRouter()


def key():
    value = os.getenv("LOAN_LINK_SECRET", "")
    if len(value) < 32:
        raise HTTPException(503, "Lender linking is unavailable.")
    return value


def trusted(x_loan_link: str = Header(default="")):
    if not secrets.compare_digest(key().encode(), x_loan_link.encode()):
        raise HTTPException(403, "Access denied")


class Selection(BaseModel):
    token: str = Field(min_length=32,max_length=128)
    accept: bool = False
    model_config = {"extra":"forbid"}


@router.post("/lender-invitations")
def select_application(body: Selection, customer: Customer = Depends(current_customer), db: Session = Depends(get_db)):
    account = db.get(AuthAccount, customer.customer_id)
    if not account:
        raise HTTPException(403, "Sign in with the invited account.")
    checklist = standard_checklist(db) if body.accept else []
    info = claim_invitation(body, account.email, customer.customer_id, checklist)
    if body.accept:
        start_application(db, customer, UUID(info["application_id"]))
    return info


def standard_checklist(db):
    from app.db.models import ChecklistRequirement
    tags = ("paystub","w2","bank_statement","drivers_license","ssn_card")
    rows = db.scalars(select(ChecklistRequirement).where(ChecklistRequirement.document_tag.in_(tags))
                      .order_by(ChecklistRequirement.sort_order)).all()
    return [dict(tag=r.document_tag,title=r.display_name,count=r.required_count) for r in rows if r.required_count > 0]


def claim_invitation(body: Selection, email: str, customer_id: UUID, checklist=None) -> dict:
    """Ask HomeDeed to check the invitation; with accept, it creates the loan's application id."""
    base = os.getenv("HOMEDEED_INTERNAL_URL","http://host.docker.internal:8100/api").rstrip("/")
    try:
        result = httpx.post(base+"/internal/borrower-link",headers={"X-Loan-Link":key()},
            json={**body.model_dump(mode="json"),"email":email,"customer_id":str(customer_id), **({"checklist":checklist} if checklist else {})},timeout=12)
    except httpx.RequestError:
        raise HTTPException(503,"HomeDeed is unavailable. Try again.")
    if result.status_code == 404:
        raise HTTPException(404,"This invitation has expired, was used, or belongs to another account.")
    if result.status_code != 200:
        raise HTTPException(503,"Unable to reach the lender.")
    return result.json()


def start_application(db: Session, customer: Customer, app_id: UUID) -> None:
    """Every accepted invitation is a new application; accepting again reuses it."""
    created=db.scalar(insert(Application).values(application_id=app_id,customer_id=customer.customer_id)
                      .on_conflict_do_nothing().returning(Application.application_id))
    app=_owned(db,app_id,customer)
    if created:
        _account_defaults(db,app,customer)
        audit.record(db,action="application.created",customer_id=customer.customer_id,application_id=app_id)
    db.commit()


def lender_request(method,path,*,timeout=45,**kwargs):
    base=os.getenv("HOMEDEED_INTERNAL_URL","http://host.docker.internal:8100/api").rstrip("/")
    try:
        result=httpx.request(method,base+path,headers={"X-Loan-Link":key()},timeout=timeout,**kwargs)
    except httpx.RequestError:
        raise HTTPException(503,"Lender service unavailable. Retry to confirm delivery.")
    if result.status_code==409:
        raise HTTPException(409,closed_reason(result) or "Refresh the document request and choose a new version.")
    if result.status_code == 422 and path.startswith("/internal/deliveries/"):
        raise HTTPException(422, "Send a supported file. For a form marked Download and return, attach the completed PDF.")
    if result.status_code not in (200,201):
        raise HTTPException(404 if result.status_code==404 else 503,"Lender or loan unavailable.")
    return result.json()


def closed_reason(result) -> str | None:
    """HomeDeed's own words when the loan itself is closed or complete; they are written for the borrower."""
    try:
        detail=str(result.json().get("detail",""))
    except ValueError:
        return None
    return detail if "loan" in detail.lower() else None


def linked_lenders(customer_id: UUID, app: UUID, *, timeout=45) -> list:
    """The lender loans this application belongs to; none when lender linking isn't set up on this server."""
    if len(os.getenv("LOAN_LINK_SECRET", "")) < 32:
        return []
    return lender_request("GET", f"/internal/destinations/{customer_id}/{app}", timeout=timeout)


@router.get("/applications/{app}/lenders")
def lenders(app: UUID,customer: Customer=Depends(current_customer),db: Session=Depends(get_db)):
    _owned(db,app,customer)
    return lender_request("GET", f"/internal/destinations/{customer.customer_id}/{app}")


class ApplicationIdentity(BaseModel):
    application_id: UUID
    customer_id: UUID


@router.post("/internal/draft-applications", dependencies=[Depends(trusted)])
def draft_applications(apps: Annotated[list[ApplicationIdentity], Field(max_length=200)], db: Session = Depends(get_db)):
    pairs = [(row.application_id, row.customer_id) for row in apps]
    ids = db.scalars(select(Application.application_id).where(Application.status == "draft",
                    tuple_(Application.application_id, Application.customer_id).in_(pairs)))
    return {"drafts": list(ids)}


class WithdrawalRequest(BaseModel):
    request_id: UUID
    model_config = {"extra": "forbid"}


@router.post("/applications/{app}/lenders/{loan}/withdrawal-requests")
def request_withdrawal(app: UUID, loan: UUID, body: WithdrawalRequest,
                       customer: Customer=Depends(current_customer), db: Session=Depends(get_db)):
    _owned(db, app, customer)
    return lender_request("POST", f"/internal/withdrawal-requests/{customer.customer_id}/{app}/{loan}",
                          json=body.model_dump(mode="json"))


@router.post("/applications/{app}/lenders/{loan}/documents/{file_id}")
def deliver(app: UUID,loan: UUID,file_id: UUID,request_id: UUID | None=None,customer: Customer=Depends(current_customer),db: Session=Depends(get_db)):
    application = _owned(db,app,customer)
    if application.status == "submitted" and db.get(SubmissionRecord, app):
        copy = db.get(SubmissionFile, (app, file_id))
        if copy is None:
            if request_id is None:
                raise HTTPException(404, "This document was not part of the submission.")
            return deliver_vault(db, app, loan, file_id, request_id, customer, supplemental=True)
        return lender_request("POST", f"/internal/deliveries/{customer.customer_id}/{app}/{loan}",
            data={"source": str(file_id), "family": str(copy.family_id), **({"request_id": str(request_id)} if request_id else {})},
            files={"file": (copy.original_name, copy.body)})
    return deliver_vault(db, app, loan, file_id, request_id, customer)


def deliver_vault(db, app, loan, file_id, request_id, customer, *, supplemental=False):
    query = select(File).where(File.customer_id==customer.customer_id,File.file_id==file_id)
    row = db.scalar(query if supplemental else query.where(attachments.attached_to(app)))
    if not row:
        raise HTTPException(404,"Attach this document to the application first.")
    family=versions.chain(db,file_id)[0].file_id
    return lender_request("POST",f"/internal/deliveries/{customer.customer_id}/{app}/{loan}",
        data={"source":str(file_id),"family":str(family),**({"request_id":str(request_id)} if request_id else {})},files={"file":(row.original_name,storage.get_object(row.storage_key))})


@router.get("/applications/{app}/lenders/{loan}/requests")
def requests_for_loan(app: UUID,loan: UUID,customer: Customer=Depends(current_customer),db: Session=Depends(get_db)):
    _owned(db,app,customer)
    return lender_request("GET",f"/internal/requests/{customer.customer_id}/{app}/{loan}")


class Message(BaseModel):
    body: str = Field(min_length=1, max_length=4000)
    model_config = {"extra":"forbid"}


@router.get("/applications/{app}/lenders/{loan}/messages")
def messages(app: UUID,loan: UUID,customer: Customer=Depends(current_customer),db: Session=Depends(get_db)):
    """Messages with the loan team (Vijay, Q1 and Q18): people writing to people, separate from the AI chat."""
    _owned(db,app,customer)
    return lender_request("GET",f"/internal/messages/{customer.customer_id}/{app}/{loan}")


@router.post("/applications/{app}/lenders/{loan}/messages")
def send_message(app: UUID,loan: UUID,body: Message,customer: Customer=Depends(current_customer),db: Session=Depends(get_db)):
    _owned(db,app,customer)
    if not body.body.strip():
        raise HTTPException(422,"Write a message first.")
    name=" ".join(p for p in (customer.first_name,customer.last_name) if p) or "Borrower"
    sent=lender_request("POST",f"/internal/messages/{customer.customer_id}/{app}/{loan}",json={"body":body.body,"name":name})
    audit.record(db,action="lender.message_sent",customer_id=customer.customer_id,application_id=app)
    db.commit()
    return sent
