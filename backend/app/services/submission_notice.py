"""Durable delivery of committed borrower submissions to their linked lender."""
from threading import Event, Thread
import logging
from sqlalchemy import text

SCHEMA = """CREATE TABLE IF NOT EXISTS submission_notice (
 loan_id uuid PRIMARY KEY, application_id uuid NOT NULL REFERENCES application(application_id) ON DELETE CASCADE,
 customer_id uuid NOT NULL, submitted_at timestamptz NOT NULL, retry_at timestamptz NOT NULL DEFAULT now()
);"""


APPLICABILITY_SCHEMA = "ALTER TABLE submission_notice ADD COLUMN IF NOT EXISTS required_tags text[]"


def enqueue(db, app, loans, required_tags):
    for loan in loans:
        db.execute(text("""INSERT INTO submission_notice(loan_id,application_id,customer_id,submitted_at,required_tags)
            VALUES(:loan,:app,:customer,:at,:tags)"""), dict(loan=loan["loan_id"], app=app.application_id,
            customer=app.customer_id, at=app.submitted_at,tags=required_tags))


def deliver(engine):
    from app.api.v1.lender_link import lender_request
    with engine.begin() as conn:
        row = conn.execute(text("""SELECT * FROM submission_notice WHERE retry_at <= now()
            ORDER BY retry_at LIMIT 1 FOR UPDATE SKIP LOCKED""")).mappings().first()
        if not row:
            return False
        try:
            lender_request("POST", f"/internal/submitted/{row['customer_id']}/{row['application_id']}/{row['loan_id']}",
                           json={"submitted_at":row["submitted_at"].isoformat(), "required_tags":row["required_tags"]})
        except Exception:
            conn.execute(text("UPDATE submission_notice SET retry_at=now()+interval '1 minute' WHERE loan_id=:id"), {"id":row["loan_id"]})
        else:
            conn.execute(text("DELETE FROM submission_notice WHERE loan_id=:id"), {"id":row["loan_id"]})
    return True


def start(engine):
    stop = Event()
    def run():
        while not stop.is_set():
            try:
                if deliver(engine):
                    continue
            except Exception:
                logging.getLogger(__name__).exception("Submission notification worker unavailable")
            stop.wait(5)
    Thread(target=run,daemon=True).start()
    return stop
