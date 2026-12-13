-- Opaque call ID links the scoped accounting ledger to one job attempt.
-- No prompts, provider responses, credentials, money or user IDs in the queue.
CREATE TABLE execution_model_dispatches (
  call_id text PRIMARY KEY CHECK (call_id ~ '^[a-f0-9]{64}$'),
  job_id text NOT NULL,
  org_id text NOT NULL,
  lease_epoch integer NOT NULL CHECK (lease_epoch > 0),
  state text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','not_sent','completed','failed')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  settled_at timestamptz,
  FOREIGN KEY (job_id, org_id) REFERENCES execution_jobs(id, org_id),
  CHECK ((state = 'reserved') = (settled_at IS NULL))
);
CREATE INDEX execution_dispatch_epoch ON execution_model_dispatches(job_id,lease_epoch,state);

-- In-flight Native leases may predate the call-to-job link. Leave them
-- running but never assume they are safe to replay if interrupted.
ALTER TABLE execution_jobs ADD COLUMN untracked_model_epoch integer;
UPDATE execution_jobs SET untracked_model_epoch=lease_epoch WHERE status='leased' AND executor_kind='native';
