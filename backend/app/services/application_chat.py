"""Read-only chat answers from the selected application's live tracker and checklist."""
import re
from collections import Counter
from fastapi import HTTPException
from sqlalchemy import select
from app.api.v1 import applications, lender_link
from app.db.models import Application, File
from app.services import attachments, borrower_questions

PROGRESS = re.compile(r"\b(?:application|loan) (?:status|progress)\b|where (?:is|s) my (?:loan|application)|(?:what(?:s| is)|which) (?:the |my )?next step|how (?:far|much).*application|application.*(?:complete|left|remaining)", re.I)
DOCUMENTS = re.compile(r"(?:what|which).*documents?.*(?:need|missing|outstanding|left|remaining)|documents?.*(?:still need|outstanding|missing)|(?:missing|outstanding|required) documents?", re.I)

TEAM_REQUESTS = re.compile(
    r"\b(?:requested documents|document requests|requests? from (?:my |the )?(?:loan team|lender|processor))\b"
    r"|\b(?:loan team|lender|processor|loan officer)\b.{0,50}\b(?:ask(?:ed|ing)?|request(?:ed|ing)?|need(?:s)?|waiting for|accept(?:ed)?|reject(?:ed)?|review(?:ed)?|return(?:ed)?|send back|sent back)\b"
    r"|\b(?:requested|accepted|rejected|returned|pending) (?:documents?|files?)\b"
)

DOCUMENT_SUBJECT = re.compile(r"\b(?:documents?|files?|w ?2s?|pay ?stubs?|pay ?slips?|bank statements?|licen[cs]e|social security card)\b")
REVIEW_STATUS = re.compile(r"\b(?:accept(?:ed)?|reject(?:ed)?|return(?:ed)?|send back|sent back|under review|waiting for review)\b")
SEND_QUESTION = re.compile(r"\bwhat (?:do|should|must) i (?:still )?(?:need to )?send\b")

REQUEST_STATUS = {
    "requested": "Needed", "received": "Sent for review", "accepted": "Accepted", "rejected": "Replacement needed",
}
NO_REQUESTS = "Your loan team has no document requests on this loan."
UNAVAILABLE_REQUESTS = "I couldn't load the loan team's live requests. Try again or open Documents to check the checklist."
PROGRESS_NOTE = "This is application completion, not lender approval. Your loan team's requests and decisions appear under Share with your lender on the Documents step."
PURPOSE = {"Purchase": "Home purchase", "Other": "Home equity line"}


def intent(question):
    text = re.sub(r"[^a-z0-9 ]", "", question.lower())
    if TEAM_REQUESTS.search(text) or (DOCUMENT_SUBJECT.search(text) and REVIEW_STATUS.search(text)):
        return "team_requests"
    found = borrower_questions.intent(text)
    if found:
        return found
    if DOCUMENTS.search(text) or SEND_QUESTION.search(text) or re.fullmatch(r"(?:whats|what is) (?:still )?missing(?: from my application)?", text):
        return "documents"
    return "progress" if PROGRESS.search(text) else None

def answer(db, customer, application_id, question):
    kind = intent(question)
    if not kind:
        return None
    if kind in borrower_questions.KINDS:
        return borrower_questions.answer(kind, application_id)
    if application_id is None:
        return _vault_answer(db, customer, kind)
    app = applications._owned(db, application_id, customer)
    lines, actions = _details(db, customer, app, kind)
    return _response("\n".join(lines), kind, actions)


def _details(db, customer, app, kind):
    if kind == "progress":
        return progress_lines(applications.progress(app.application_id, db, customer)), []
    requests, connected = _team_lines(customer.customer_id, app.application_id)
    tracker = [] if kind == "team_requests" else document_lines(db, app)
    actions = [{"kind": "documents", "label": "Open Documents", "application_id": str(app.application_id)}] if connected else []
    return tracker + ([""] if tracker and requests else []) + requests, actions


def _team_lines(customer_id, application_id):
    try:
        loans = lender_link.linked_lenders(customer_id, application_id, timeout=3)
    except HTTPException:
        return [UNAVAILABLE_REQUESTS], False
    if not loans:
        return ["No lender is connected to this application."], False
    lines = []
    for loan in loans:
        lines.append(f"Loan team requests · {loan['lender']}:")
        lines.extend(_loan_request_lines(customer_id, application_id, loan))
    return lines, True


def _loan_request_lines(customer_id, application_id, loan):
    try:
        rows = lender_link.lender_request(
            "GET", f"/internal/requests/{customer_id}/{application_id}/{loan['loan_id']}", timeout=3)
    except HTTPException:
        return [UNAVAILABLE_REQUESTS]
    lines = []
    if loan.get("lender_status") in {"suspended", "closed"}:
        lines.append("The lender is unavailable. The checklist is read-only.")
    elif loan["stage"] in {"Withdrawn", "Expired", "Complete", "Exported"}:
        lines.append(f"The loan is {loan['stage'].lower()}. The checklist is read-only.")
    lines.extend(_request_line(row) for row in rows)
    return lines or [NO_REQUESTS]


def _request_line(row):
    status = REQUEST_STATUS.get(row["status"], "Check status in Documents")
    reason = row.get("reason") if row["status"] == "rejected" else None
    return f"- {status}: {row['title']}" + (f" · Reason: {reason}" if reason else "")


def _response(text, kind, actions):
    source = {
        "progress": "HomeFlow application tracker.",
        "documents": "HomeFlow application checklist and the connected loan team's live requests, when available.",
        "team_requests": "The connected loan team's live requests, when available.",
    }[kind]
    note = PROGRESS_NOTE if kind == "progress" else "Use Documents to check or send files to your loan team. Ask again for the latest status."
    result = reply(text + "\n\n" + note + "\n\nSource: " + source)
    if actions:
        result["actions"] = actions
    return result


def _vault_answer(db, customer, kind):
    """List only applications owned by the current customer."""
    apps = db.scalars(select(Application).where(Application.customer_id == customer.customer_id)
                      .order_by(Application.created_at.desc())).all()
    if not apps:
        return reply("You haven't started an application yet. Open an invitation from your loan officer to get started.")
    parts = [f"You have {len(apps)} applications."] if len(apps) > 1 else []
    actions = []
    for app in apps:
        lines, links = _details(db, customer, app, kind)
        title = name(db, app)
        parts.append(f"{title}:\n" + "\n".join(lines))
        actions.extend({**link, "label": "Open Documents for " + title} for link in links)
    return _response("\n\n".join(parts), kind, actions)


def name(db, app):
    """What the customer sees on the vault: "Home purchase HF-1A2B3C4D"."""
    purpose = applications._purpose(db, app) or ""
    label = PURPOSE.get(purpose) or ("Refinance" if "Refinance" in purpose else "Loan application")
    return f"{label} HF-{app.application_id.hex[:8].upper()}"

def reply(text):
    return {"answer": text, "citations": [], "evidence": [], "document_links": []}

def progress_lines(state):
    lines = [f"Your application status is {state['status']}. Application completion: {state['percent']}%."]
    incomplete = [step for step in state["steps"] if not step["complete"]]
    if state["status"] == "submitted":
        lines.append("Your application has been submitted. Contact your loan team for the next processing step.")
    elif incomplete:
        lines.append("Next step: complete " + incomplete[0]["label"] + ".")
        lines.extend("- " + step["label"] + ": " + str(len(step["missing"])) + " items remaining." for step in incomplete)
    else:
        lines.append("All tracked sections are complete. Review your answers and documents, then submit your application.")
    return lines

def document_lines(db, app):
    if app.status == "submitted":
        return ["Application checklist: your HomeFlow application has already been submitted."]
    missing = applications._missing_documents(db, app)
    lines = ["Your application checklist still needs:"] if missing else ["All required upload counts are met in your application checklist."]
    lines.extend(f"- {item['display_name']}: {item['need'] - item['have']} more needed ({item['have']} of {item['need']} read{_pending(item)})." for item in missing)
    files = db.scalars(select(File).where(attachments.attached_to(app.application_id), File.customer_id == app.customer_id)).all()
    counts = Counter(file.status for file in files)
    if counts["failed"]:
        lines.append(f"{counts['failed']} attached file(s) failed processing. Open Documents and retry reading them.")
    pending = sum(counts[key] for key in ("uploaded", "queued", "processing"))
    if pending:
        lines.append(f"{pending} attached file(s) are still awaiting or undergoing processing.")
    return lines


def _pending(item: dict) -> str:
    """Uploaded files that do not count yet, so the customer knows why."""
    notes = [f"{item[key]} {label}" for key, label in (("reading", "still being read"), ("unread", "could not be read"))
             if item.get(key)]
    return f"; {', '.join(notes)}" if notes else ""
