CREATE TABLE IF NOT EXISTS submission_notice (
 loan_id uuid PRIMARY KEY, application_id uuid NOT NULL REFERENCES application(application_id) ON DELETE CASCADE,
 customer_id uuid NOT NULL, submitted_at timestamptz NOT NULL, retry_at timestamptz NOT NULL DEFAULT now()
);
