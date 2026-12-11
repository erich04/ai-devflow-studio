-- Composite keys prevent linking an execution to another tenant's project or request.
CREATE UNIQUE INDEX execution_project_scope ON projects (id, organization_id);
CREATE UNIQUE INDEX execution_request_scope ON work_requests (id, organization_id, project_id);

CREATE TABLE execution_jobs (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id),
  project_id text NOT NULL,
  work_request_id text,
  idempotency_key text NOT NULL,
  executor_kind text NOT NULL CHECK (executor_kind IN ('native','opencode','command')),
  sandbox_mode text NOT NULL CHECK (sandbox_mode IN ('docker','local_readonly','e2b','daytona','microvm')),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','leased','completed','failed','failed_timeout','cancelled')),
  lease_epoch integer NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
  lease_owner text,
  lease_expires_at timestamptz,
  input_digest text NOT NULL CHECK (input_digest ~ '^[a-f0-9]{64}$'),
  payload_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload_json) = 'object'),
  result_digest text CHECK (result_digest ~ '^[a-f0-9]{64}$'),
  result_summary_json jsonb CHECK (jsonb_typeof(result_summary_json) = 'object'),
  failure_code text,
  failure_message text,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, idempotency_key),
  UNIQUE (id, org_id),
  FOREIGN KEY (project_id, org_id) REFERENCES projects(id, organization_id),
  FOREIGN KEY (work_request_id, org_id, project_id) REFERENCES work_requests(id, organization_id, project_id),
  CHECK (lease_epoch = attempt_count AND attempt_count <= max_attempts),
  CHECK ((lease_owner IS NOT NULL) = (status = 'leased') AND (lease_expires_at IS NOT NULL) = (status = 'leased')),
  CHECK ((result_digest IS NOT NULL) = (status = 'completed'))
);
CREATE INDEX execution_queue ON execution_jobs (status, created_at, id);
CREATE INDEX execution_scope_queue ON execution_jobs (status, org_id, executor_kind, created_at, id);
CREATE INDEX execution_expiry ON execution_jobs (status, lease_expires_at);

CREATE TABLE execution_job_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id text NOT NULL,
  org_id text NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('enqueued','claimed','heartbeat','fenced_rejection','requeued_expired','requeued_failure','failed_timeout','completed','failed','cancelled')),
  lease_epoch integer NOT NULL CHECK (lease_epoch >= 0),
  worker_id text,
  detail_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (job_id, org_id) REFERENCES execution_jobs(id, org_id)
);
CREATE INDEX execution_events_lookup ON execution_job_events (job_id, created_at, id);
CREATE FUNCTION reject_execution_event_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'execution job events are append-only'; END; $$;
CREATE TRIGGER execution_events_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON execution_job_events FOR EACH STATEMENT EXECUTE FUNCTION reject_execution_event_change();
