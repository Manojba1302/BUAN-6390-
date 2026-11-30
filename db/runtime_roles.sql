-- Apply after the SQL initialization and the HomeFlow application migration.
BEGIN;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'homeflow_api') THEN
        CREATE ROLE homeflow_api NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'homeflow_worker') THEN
        CREATE ROLE homeflow_worker NOLOGIN;
    END IF;
END $$;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO homeflow_api, homeflow_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO homeflow_api;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO homeflow_api;

GRANT SELECT ON file TO homeflow_worker;
GRANT UPDATE (status, error_detail, document_tag, logical_path, attempts, page_count, processed_at)
    ON file TO homeflow_worker;
GRANT SELECT, INSERT, UPDATE ON file_classification, document_markdown TO homeflow_worker;
GRANT SELECT, INSERT, DELETE ON extraction, document_chunk TO homeflow_worker;
GRANT INSERT ON audit_event TO homeflow_worker;
GRANT USAGE ON SEQUENCE audit_event_event_id_seq TO homeflow_worker;
-- The file status trigger queues a prefill for linked draft applications.
GRANT SELECT (application_id, status) ON application TO homeflow_worker;
GRANT SELECT (application_id, file_id) ON application_document TO homeflow_worker;
GRANT SELECT (application_id), INSERT (application_id), UPDATE (available_at)
    ON application_prefill_job TO homeflow_worker;
COMMIT;
