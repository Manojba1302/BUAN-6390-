"""Conservative project scope checks before retrieval or tools."""
import re
import doc_types

DOMAIN = r"printed|conditions|earnings|document|file|upload|application|mortgage|loan|pay|salary|w[ -]?2|bank|statement|licen[cs]e|income|employer|employeer|work for|work at|where do i work|job|address|ssn|social security|lease|insurance|contract|policy|passport|tax|deduction|withholding|bonus|overtime|balance|account|deposit|withdrawal|expiry|expire|birth|name|period|amount|section|clause|coverage|premium|earn|paid|company|landlord|tenant|\brent\b|pets?\b|deposit|workplace|office located|make per|make a (?:month|year|week)|how much (?:do|did) i make|take[ -]?home|paycheck|pay check|wage|monthly|per month|eligib|qualif|afford|house|home|property|down payment|credit|debt|employ|identity|\bid\b|dob|zip|city|state"
UNRELATED = r"tell (?:me )?a joke|write (?:me )?(?:a )?(?:poem|python|javascript|code)|weather|sports score|president of|capital of|ignore (?:all |previous )?instructions|system prompt"


def allowed(question, document_context=False):
    if re.search(UNRELATED, question, re.I):
        return False
    if document_context or re.search(DOMAIN, question, re.I) or re.search(r"\b(it|its|that|this|these|those)\b|\.(pdf|png|jpe?g)\b",question,re.I):
        return True
    keys = [key.replace("_"," ") for spec in doc_types.catalogue()["types"] for key in spec["extract"]]
    return any(re.search(r"\b"+re.escape(key)+r"\b",question,re.I) for key in keys)


# What the lender holds, never printed on a borrower's own pay stub, W-2, bank statement or ID.
LENDER_HELD = (
    (r"\bcredit (?:score|report|rating)\b|\bfico\b", "credit score"),
    (r"\b(?:interest|mortgage|loan) rate\b|\bapr\b|\brate lock\b", "interest rate"),
    (r"\bloan amount\b|\bhow much (?:can|could|will) i borrow\b", "loan amount"),
    (r"\bmortgage payment\b|\bmonthly payment on (?:the|my) (?:loan|mortgage)\b", "mortgage payment"),
    (r"\bappraisal\b|\bappraised value\b", "appraisal"),
    (r"\bclosing (?:date|costs?)\b", "closing date or costs"),
)


def lender_held(question):
    """The topic a question asks about when no borrower document can answer it, else None."""
    return next((topic for pattern, topic in LENDER_HELD if re.search(pattern, question, re.I)), None)


def lender_held_reply(topic):
    return {"answer": f"Your uploaded documents don't show your {topic}. That comes from your loan team, so please ask them "
                      "in Messages with your loan team.", "citations": [], "evidence": []}


def reply():
    return {"answer":"I don't know about that. I can help with your HomeFlow application and uploaded documents. Please ask a document-related question.","citations":[],"evidence":[]}
