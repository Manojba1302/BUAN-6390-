"""Turning what a document said into what the application holds.

Every rule here exists because getting it wrong is worse than leaving the
field blank:
  - a value the customer confirmed is never overwritten by a later document
  - pay is converted to monthly income only with a stated frequency, and the
    arithmetic is kept so it can be shown
  - several statements for one account are one asset, not one per statement
  - declarations and consents are never touched
"""
from __future__ import annotations

import logging
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from uuid import UUID

import pay_evidence
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db.models import Application, ApplicationField, Asset, Employment, Extraction, File

from app.services import attachments

log = logging.getLogger(__name__)

# document field -> application field, for the plain one-to-one cases
DIRECT_MAP: dict[tuple[str, str], str] = {
    ("drivers_license", "date_of_birth"): "dob",
    ("drivers_license", "address"): "addr1",
    ("drivers_license", "city"): "city",
    ("drivers_license", "state"): "state",
    ("drivers_license", "zip"): "zip",
    ("drivers_license", "full_name"): "legalName",
    ("ssn_card", "ssn"): "ssn",
    ("w2", "employee_ssn"): "ssn",
}

for _tag in ("drivers_license", "paystub", "w2", "ssn_card"):
    DIRECT_MAP[(_tag, "first_name")] = "firstName"
    DIRECT_MAP[(_tag, "last_name")] = "lastName"

PAY_PERIODS_PER_YEAR = {"weekly": 52, "biweekly": 26, "semimonthly": 24, "monthly": 12}

NAME_FIELDS = {"firstName", "lastName", "legalName"}
ADDRESS_FIELDS = {"addr1", "city", "state", "zip"}
REVIEW_FIELDS = NAME_FIELDS | ADDRESS_FIELDS

NEVER_PREFILL = {"econsent"}  # declarations live in their own table and are never touched


def _is_draft(db: Session, application_id: UUID) -> bool:
    # Serialize proposal writes with submission, including calls from document corrections.
    return db.scalar(select(Application.status).where(
        Application.application_id == application_id).with_for_update()) == "draft"


def apply_pending(db: Session, *, application_id: UUID) -> dict:
    """Fold in every processed document for this application.

    Safe to run on every load: applying the same extraction twice writes the
    same proposal, and a value the customer confirmed is skipped either way.
    """
    if not _is_draft(db, application_id):
        return {"applied": 0, "skipped": 0, "files": 0}
    _clear_unconfirmed_identity(db, application_id)
    files = db.scalars(select(File).where(
        attachments.attached_to(application_id), File.status == "completed")).all()
    totals = {"applied": 0, "skipped": 0, "files": len(files)}
    for file in files:
        result = apply_file(db, file=file, application_id=application_id, commit=False)
        totals["applied"] += result["applied"]
        totals["skipped"] += result["skipped"]
    return totals


def _clear_unconfirmed_identity(db: Session, application_id: UUID) -> None:
    rows = db.scalars(select(ApplicationField).where(
        ApplicationField.application_id == application_id,
        ApplicationField.field_name.in_(REVIEW_FIELDS),
        ApplicationField.source == "extracted",
        ApplicationField.review_state == "proposed")).all()
    for row in rows:
        db.delete(row)
    db.flush()


class _InApplication:
    """The same file, seen from one of the applications it is attached to."""
    def __init__(self, file: File, application_id: UUID):
        self._file, self.application_id = file, application_id

    def __getattr__(self, name):
        return getattr(self._file, name)


def apply_file(db: Session, *, file: File, application_id: UUID | None = None, commit: bool = True) -> dict:
    """Fold one processed file's extractions into an application (its latest one unless named)."""
    if application_id is not None:
        file = _InApplication(file, application_id)
    if file.application_id is None or not _is_draft(db, file.application_id):
        return {"applied": 0, "skipped": 0}

    rows = db.scalars(select(Extraction).where(Extraction.file_id == file.file_id)).all()
    values = {r.field_name: r for r in rows if (r.corrected_value or r.value_raw)}
    applied, skipped = _apply_direct(db, file, values)
    if file.document_tag in ("paystub", "w2"):
        _apply_employment(db, file, values)
    if file.document_tag == "bank_statement":
        _apply_asset(db, file, values)
    if commit:
        db.commit()
    else:
        db.flush()
    return {"applied": applied, "skipped": skipped}


def _apply_direct(db: Session, file: File, values: dict[str, Extraction]) -> tuple[int, int]:
    """The one-to-one fields. Returns (applied, skipped because the customer confirmed them)."""
    applied = skipped = 0
    for doc_field, row in values.items():
        target = DIRECT_MAP.get((file.document_tag, doc_field))
        if not target or target in NEVER_PREFILL or target in REVIEW_FIELDS:
            continue
        if _set_field(db, file, target, row):
            applied += 1
        else:
            skipped += 1
    return applied, skipped


def _value(row: Extraction) -> str:
    if row.field_name == "position" and row.corrected_value is not None:
        return row.corrected_value
    value = row.corrected_value or row.value_normalized or row.value_raw or ""
    if row.field_name == "position" and not pay_evidence.title_matches_quote(value, row.evidence_quote):
        return ""
    return value


def _get(values: dict[str, Extraction], name: str) -> str | None:
    """The best value for a document field, or None when the document did not have it."""
    return _value(values[name]) if name in values else None


def _set_field(db: Session, file: File, name: str, row: Extraction) -> bool:
    """Propose a value. A confirmed or corrected one is left alone."""
    existing = db.get(ApplicationField, (file.application_id, name))
    if existing and existing.review_state in ("confirmed", "corrected") and existing.value:
        log.info("keeping customer value for %s", name)
        return False

    payload = dict(
        value=_value(row), source="extracted", file_id=file.file_id, page=row.page,
        evidence_quote=row.evidence_quote, method=row.method, review_state="proposed",
    )
    if existing:
        for k, v in payload.items():
            setattr(existing, k, v)
    else:
        db.add(ApplicationField(application_id=file.application_id, field_name=name, **payload))
    return True


def _decimal(raw: str | None) -> Decimal | None:
    if not raw:
        return None
    try:
        return Decimal(str(raw).replace(",", "").replace("$", "").strip())
    except (InvalidOperation, ValueError):
        return None


def monthly_from_pay(gross: Decimal, frequency: str | None) -> tuple[Decimal | None, str | None]:
    """Gross pay is not monthly income. Without a stated frequency we refuse."""
    if not frequency:
        return None, None
    periods = PAY_PERIODS_PER_YEAR.get(frequency.strip().lower())
    if not periods:
        return None, None
    monthly = (gross * periods / 12).quantize(Decimal("0.01"))
    note = f"{frequency} pay of {gross} x {periods} / 12 = {monthly} a month"
    return monthly, note


def _apply_employment(db: Session, file: File, values: dict[str, Extraction]) -> None:
    name = _get(values, "employer_name")
    if not name:
        return
    matches = _matching_jobs(db, file.application_id, name)
    if len(matches) > 1:
        return  # Multiple real jobs must be resolved by the customer, never guessed.
    row = matches[0] if matches else None
    if row is None:
        return  # Documents propose jobs; only the customer adds an employment record.
    if row.source_file_id is None:
        return  # Preserve customer-confirmed employment.
    position = _get(values, "position")
    if position and not row.position:
        row.position = position
    _apply_pay(row, file, values)


def _matching_jobs(db: Session, application_id: UUID, employer: str) -> list[Employment]:
    key = " ".join(employer.split()).casefold()
    rows = db.scalars(select(Employment).where(Employment.application_id == application_id, Employment.is_current.is_(True))).all()
    return [row for row in rows if " ".join((row.employer_name or "").split()).casefold() == key]


def base_monthly(values: dict[str, Extraction]):
    rate = _decimal(_get(values, "pay_rate"))
    basis = (_get(values, "pay_rate_basis") or "").strip().lower()
    if rate is None or rate <= 0:
        return None, None, "Printed base pay rate unavailable; total gross pay is not base salary."
    if basis == "annual":
        monthly = (rate / 12).quantize(Decimal("0.01"))
        return monthly, basis, f"Printed annual base rate {rate} / 12 = {monthly} a month"
    monthly, note = monthly_from_pay(rate, basis)
    return monthly, basis, f"Printed base rate: {note}" if note else "Hourly or unclear rate requires standard hours and review; base income is not calculated."


def _apply_pay(row: Employment, file: File, values: dict[str, Extraction]) -> None:
    if file.document_tag != "paystub":
        return
    monthly, frequency, _note = base_monthly(values)
    if monthly is not None:
        row.base, row.pay_frequency = monthly, frequency
        row.source_file_id = file.file_id
    elif row.source_file_id == file.file_id:
        row.base, row.pay_frequency = 0, None


def _apply_asset(db: Session, file: File, values: dict[str, Extraction]) -> None:
    institution, mask = _get(values, "institution"), _get(values, "account_mask")
    if not institution:
        return
    row = db.scalar(select(Asset).where(
        Asset.application_id == file.application_id,
        Asset.institution == institution,
        Asset.account_mask == mask))
    balance = _decimal(_get(values, "ending_balance"))
    period_end = _statement_date(_get(values, "period_end"))
    if row is None:
        db.add(Asset(application_id=file.application_id, asset_type="Checking Account",
                     institution=institution, account_mask=mask, balance=balance or 0,
                     as_of=period_end or None, source_file_id=file.file_id))
    elif row.source_file_id is not None:  # A customer-confirmed asset is left alone.
        _update_balance(row, file, balance, period_end)


def _statement_date(value) -> date | None:
    if isinstance(value, date):
        return value
    for pattern in ("%Y-%m-%d", "%m/%d/%Y"):
        try:
            return datetime.strptime(str(value).strip(), pattern).date()
        except ValueError:
            continue
    return None


def _update_balance(row: Asset, file: File, balance: Decimal | None, period_end: date | None) -> None:
    """Same account, another month. Keep the most recent balance, never add them."""
    if balance is not None and (row.as_of is None or (period_end is not None and period_end >= row.as_of)):
        row.balance = balance
        row.as_of = period_end or row.as_of
        row.source_file_id = file.file_id
