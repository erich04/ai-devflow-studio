ALTER TABLE work_requests ADD COLUMN source text CHECK (source IS NULL OR source = 'github_webhook');

CREATE TABLE github_webhook_deliveries (
  delivery_id text PRIMARY KEY,
  organization_id text NOT NULL REFERENCES organizations(id),
  project_id text NOT NULL,
  event_type text NOT NULL,
  installation_id text,
  repository text NOT NULL,
  payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[a-f0-9]{64}$'),
  work_request_id text,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (project_id, organization_id) REFERENCES projects(id, organization_id),
  FOREIGN KEY (work_request_id, organization_id, project_id) REFERENCES work_requests(id, organization_id, project_id)
);

CREATE INDEX github_webhook_deliveries_org_time ON github_webhook_deliveries (organization_id, received_at DESC);
ALTER TABLE github_webhook_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE github_webhook_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON github_webhook_deliveries
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), ''));
