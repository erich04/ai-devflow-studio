-- Cross-tenant scheduler metadata only. No task contents, credentials or user data.
CREATE TABLE execution_queue_limits (
  org_id text PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  rate_per_minute integer NOT NULL DEFAULT 120 CHECK (rate_per_minute BETWEEN 1 AND 1000000),
  burst integer NOT NULL DEFAULT 32 CHECK (burst BETWEEN 1 AND 1000000),
  tokens numeric(20,9) NOT NULL DEFAULT 32 CHECK (tokens >= 0),
  refilled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  max_outstanding integer NOT NULL DEFAULT 512 CHECK (max_outstanding BETWEEN 1 AND 1000000),
  max_active integer NOT NULL DEFAULT 8 CHECK (max_active BETWEEN 1 AND 10000),
  last_claimed_at timestamptz
);
INSERT INTO execution_queue_limits(org_id) SELECT DISTINCT org_id FROM execution_jobs;
CREATE INDEX execution_ready_by_org ON execution_jobs(org_id, created_at, id) WHERE status='queued';
CREATE INDEX execution_leased_by_org ON execution_jobs(org_id) WHERE status='leased';
