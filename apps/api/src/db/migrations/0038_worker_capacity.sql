-- Physical worker identity and aggregate capacity are provisioned by an
-- operator. Job submissions, claim bodies and API host load never set them.
CREATE TABLE execution_worker_nodes (
  worker_id text PRIMARY KEY,
  cpu_millis integer NOT NULL CHECK (cpu_millis BETWEEN 1 AND 1000000),
  memory_mib integer NOT NULL CHECK (memory_mib BETWEEN 1 AND 1048576),
  scratch_mib integer NOT NULL CHECK (scratch_mib BETWEEN 1 AND 1048576),
  max_leases integer NOT NULL CHECK (max_leases BETWEEN 1 AND 64),
  allow_command boolean NOT NULL DEFAULT true,
  allow_native boolean NOT NULL DEFAULT true,
  allow_delivery boolean NOT NULL DEFAULT false,
  draining boolean NOT NULL DEFAULT false,
  last_seen_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX execution_leased_by_node ON execution_jobs(lease_owner) WHERE status='leased';
ALTER TABLE execution_queue_limits ADD COLUMN managed_workers_only boolean NOT NULL DEFAULT false;
-- Keep existing jobs and append-only evidence intact through the upgrade.
ALTER TABLE execution_jobs ADD COLUMN trace_id text CHECK (trace_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$');
CREATE INDEX execution_trace_scope ON execution_jobs(org_id, trace_id) WHERE trace_id IS NOT NULL;
