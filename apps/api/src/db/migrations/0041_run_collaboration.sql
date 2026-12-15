CREATE TABLE run_collaboration_entries (
  organization_id text NOT NULL,
  project_id text NOT NULL,
  run_id text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  run_version integer NOT NULL CHECK (run_version > 0),
  actor_id text NOT NULL,
  owner_id text,
  operation text NOT NULL CHECK (operation IN ('claim','handoff','release','takeover','note')),
  note text CHECK (length(note) BETWEEN 1 AND 1200),
  created_at timestamptz NOT NULL,
  command_id text NOT NULL,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (organization_id, project_id, run_id, version),
  UNIQUE (organization_id, project_id, run_id, actor_id, command_id),
  FOREIGN KEY (organization_id, project_id, run_id) REFERENCES workflow_runs(organization_id, project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (actor_id, organization_id) REFERENCES users(id, organization_id),
  FOREIGN KEY (owner_id, organization_id) REFERENCES users(id, organization_id),
  CHECK ((note IS NOT NULL) = (operation IN ('handoff','takeover','note'))),
  CHECK (operation NOT IN ('claim','takeover') OR (owner_id IS NOT NULL AND owner_id = actor_id)),
  CHECK (operation <> 'handoff' OR (owner_id IS NOT NULL AND owner_id <> actor_id)),
  CHECK (operation <> 'release' OR owner_id IS NULL)
);
ALTER TABLE run_collaboration_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_collaboration_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON run_collaboration_entries
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), ''));
