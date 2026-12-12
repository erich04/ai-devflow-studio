-- Provision a real quota row for every organization, including historical ones.
CREATE TABLE org_quotas (
  organization_id text PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  monthly_budget_micro_usd bigint NOT NULL DEFAULT 1000000000 CHECK (monthly_budget_micro_usd BETWEEN 0 AND 9007199254740991),
  monthly_budget_usd numeric GENERATED ALWAYS AS (monthly_budget_micro_usd::numeric / 1000000) STORED,
  max_concurrent_runs integer NOT NULL DEFAULT 32 CHECK (max_concurrent_runs >= 0),
  warn_threshold_pct integer NOT NULL DEFAULT 80 CHECK (warn_threshold_pct BETWEEN 1 AND 100),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);
INSERT INTO org_quotas (organization_id) SELECT id FROM organizations;
CREATE FUNCTION initialize_org_quota() RETURNS trigger LANGUAGE plpgsql AS
$$ BEGIN INSERT INTO org_quotas (organization_id) VALUES (NEW.id); RETURN NEW; END $$;
CREATE TRIGGER initialize_org_quota AFTER INSERT ON organizations FOR EACH ROW EXECUTE FUNCTION initialize_org_quota();

-- Explicit lock rows also cover the first reservation, when no ledger row exists yet.
CREATE TABLE model_budget_locks (
  organization_id text NOT NULL REFERENCES organizations(id),
  project_id text NOT NULL REFERENCES projects(id),
  scope text NOT NULL CHECK (scope IN ('project','task')),
  lock_key text NOT NULL,
  PRIMARY KEY (organization_id, project_id, scope, lock_key)
);

-- IDs are historical attributes. Lifecycle operations must preserve these records.
CREATE TABLE security_audit_events (
  id text PRIMARY KEY,
  organization_id text NOT NULL,
  event_type text NOT NULL,
  actor_id text,
  actor_kind text NOT NULL,
  project_id text,
  trace_id text NOT NULL,
  action text NOT NULL,
  result text NOT NULL CHECK (result IN ('allowed','denied','blocked','error')),
  reason text NOT NULL,
  metadata_json jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX security_audit_org_page ON security_audit_events (organization_id, created_at DESC, id DESC);
CREATE FUNCTION reject_security_audit_mutation() RETURNS trigger LANGUAGE plpgsql AS
$$ BEGIN RAISE EXCEPTION 'Security audit events are immutable' USING ERRCODE = '55000'; END $$;
CREATE TRIGGER security_audit_immutable BEFORE UPDATE OR DELETE ON security_audit_events FOR EACH ROW EXECUTE FUNCTION reject_security_audit_mutation();
CREATE TRIGGER security_audit_no_truncate BEFORE TRUNCATE ON security_audit_events FOR EACH STATEMENT EXECUTE FUNCTION reject_security_audit_mutation();

-- Record accepted decisions in the transaction that changes gate state.
CREATE FUNCTION audit_gate_command() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN INSERT INTO security_audit_events (id,organization_id,event_type,actor_id,actor_kind,project_id,trace_id,action,result,reason,metadata_json)
  VALUES (gen_random_uuid(),NEW.organization_id,'gate_decision',NEW.requested_by_user_id,NEW.auth_kind,NEW.project_id,gen_random_uuid(),
    NEW.action,'allowed','Gate command created',jsonb_build_object('commandId',NEW.id)); RETURN NEW; END $$;
CREATE TRIGGER audit_gate_command AFTER INSERT ON gate_commands FOR EACH ROW EXECUTE FUNCTION audit_gate_command();
CREATE FUNCTION audit_gate_override() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN INSERT INTO security_audit_events (id,organization_id,event_type,actor_id,actor_kind,project_id,trace_id,action,result,reason,metadata_json)
  VALUES (gen_random_uuid(),NEW.organization_id,'gate_decision',NEW.user_id,'user',NEW.project_id,gen_random_uuid(),
    'override','allowed','Gate override saved',jsonb_build_object('decisionId',NEW.id)); RETURN NEW; END $$;
CREATE TRIGGER audit_gate_override AFTER INSERT OR UPDATE ON gate_override_decisions FOR EACH ROW EXECUTE FUNCTION audit_gate_override();

-- Global authentication routing index. Each locator contains only a digest and an
-- opaque destination. A lookup never authenticates a user or grants membership.
CREATE TABLE tenant_auth_routes (
  route_key text NOT NULL,
  organization_id text NOT NULL,
  PRIMARY KEY (route_key, organization_id)
);
CREATE FUNCTION tenant_route_key(kind text, identifier text) RETURNS text
  LANGUAGE sql IMMUTABLE STRICT AS $$ SELECT kind || ':' || encode(sha256(convert_to(identifier, 'UTF8')), 'hex') $$;

-- Keep the trigger body intact for the migration runner's statement splitter.
CREATE FUNCTION maintain_tenant_auth_route() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    DELETE FROM tenant_auth_routes WHERE organization_id = OLD.organization_id
      AND route_key = tenant_route_key(TG_ARGV[0], to_jsonb(OLD) ->> TG_ARGV[1]); END IF; -- end conditional
  IF TG_OP <> 'DELETE' THEN
    INSERT INTO tenant_auth_routes VALUES (tenant_route_key(TG_ARGV[0], to_jsonb(NEW) ->> TG_ARGV[1]), NEW.organization_id)
      ON CONFLICT DO NOTHING; END IF; -- end conditional
  RETURN NULL; END $$;

INSERT INTO tenant_auth_routes SELECT tenant_route_key('user', id), organization_id FROM users;
CREATE TRIGGER maintain_auth_route AFTER INSERT OR UPDATE OF id, organization_id OR DELETE ON users
  FOR EACH ROW EXECUTE FUNCTION maintain_tenant_auth_route('user', 'id');

INSERT INTO tenant_auth_routes SELECT tenant_route_key('desktop', id), organization_id FROM desktop_tokens;
CREATE TRIGGER maintain_auth_route AFTER INSERT OR UPDATE OF id, organization_id OR DELETE ON desktop_tokens
  FOR EACH ROW EXECUTE FUNCTION maintain_tenant_auth_route('desktop', 'id');

INSERT INTO tenant_auth_routes SELECT tenant_route_key('pair', id), organization_id FROM desktop_pairing_codes;
CREATE TRIGGER maintain_auth_route AFTER INSERT OR UPDATE OF id, organization_id OR DELETE ON desktop_pairing_codes
  FOR EACH ROW EXECUTE FUNCTION maintain_tenant_auth_route('pair', 'id');

INSERT INTO tenant_auth_routes SELECT tenant_route_key('account', auth_account_id), organization_id FROM organization_memberships;
CREATE TRIGGER maintain_auth_route AFTER INSERT OR UPDATE OF auth_account_id, organization_id OR DELETE ON organization_memberships
  FOR EACH ROW EXECUTE FUNCTION maintain_tenant_auth_route('account', 'auth_account_id');

INSERT INTO tenant_auth_routes SELECT tenant_route_key('invite', id), organization_id FROM organization_invitations;
CREATE TRIGGER maintain_auth_route AFTER INSERT OR UPDATE OF id, organization_id OR DELETE ON organization_invitations
  FOR EACH ROW EXECUTE FUNCTION maintain_tenant_auth_route('invite', 'id');

INSERT INTO tenant_auth_routes SELECT tenant_route_key('project', id), organization_id FROM projects;
CREATE TRIGGER maintain_auth_route AFTER INSERT OR UPDATE OF id, organization_id OR DELETE ON projects
  FOR EACH ROW EXECUTE FUNCTION maintain_tenant_auth_route('project', 'id');

INSERT INTO tenant_auth_routes SELECT tenant_route_key('work', id), organization_id FROM work_requests;
CREATE TRIGGER maintain_auth_route AFTER INSERT OR UPDATE OF id, organization_id OR DELETE ON work_requests
  FOR EACH ROW EXECUTE FUNCTION maintain_tenant_auth_route('work', 'id');

INSERT INTO tenant_auth_routes SELECT tenant_route_key('run', id), organization_id FROM workflow_runs;
CREATE TRIGGER maintain_auth_route AFTER INSERT OR UPDATE OF id, organization_id OR DELETE ON workflow_runs
  FOR EACH ROW EXECUTE FUNCTION maintain_tenant_auth_route('run', 'id');

INSERT INTO tenant_auth_routes SELECT tenant_route_key('gate', id), organization_id FROM gate_commands;
CREATE TRIGGER maintain_auth_route AFTER INSERT OR UPDATE OF id, organization_id OR DELETE ON gate_commands
  FOR EACH ROW EXECUTE FUNCTION maintain_tenant_auth_route('gate', 'id');

-- Receipts inherit their scope from the command. Persist its canonical organization
-- for bootstrap routing, including when a receipt is later deleted by cascade.
ALTER TABLE gate_command_receipts ADD COLUMN organization_id text;
UPDATE gate_command_receipts r SET organization_id=c.organization_id FROM gate_commands c WHERE c.id=r.command_id;
ALTER TABLE gate_command_receipts ALTER COLUMN organization_id SET NOT NULL;
CREATE FUNCTION scope_gate_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN SELECT organization_id INTO STRICT NEW.organization_id FROM gate_commands WHERE id=NEW.command_id; RETURN NEW; END $$;
CREATE TRIGGER scope_gate_receipt BEFORE INSERT OR UPDATE ON gate_command_receipts FOR EACH ROW EXECUTE FUNCTION scope_gate_receipt();
INSERT INTO tenant_auth_routes SELECT tenant_route_key('receipt', id), organization_id FROM gate_command_receipts;
CREATE TRIGGER maintain_auth_route AFTER INSERT OR UPDATE OF id, organization_id OR DELETE ON gate_command_receipts
  FOR EACH ROW EXECUTE FUNCTION maintain_tenant_auth_route('receipt', 'id');

ALTER TABLE tenant_auth_routes ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_auth_routes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_route_owner ON tenant_auth_routes USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '')) WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), ''));
CREATE POLICY tenant_route_lookup ON tenant_auth_routes FOR SELECT USING ('route:' || route_key = NULLIF(current_setting('app.tenant_id', true), ''));

CREATE TABLE tenant_registry_count (singleton boolean PRIMARY KEY CHECK (singleton), total bigint NOT NULL CHECK (total >= 0));
INSERT INTO tenant_registry_count SELECT true, count(*) FROM organizations;
CREATE FUNCTION count_tenants() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE tenant_registry_count SET total = total + CASE TG_OP WHEN 'INSERT' THEN 1 ELSE -1 END; RETURN NULL; END $$;
CREATE TRIGGER count_tenants AFTER INSERT OR DELETE ON organizations FOR EACH ROW EXECUTE FUNCTION count_tenants();

ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON organizations
  USING (id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON users
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE projects FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON projects
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE project_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_members FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON project_members
  USING (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM projects WHERE projects.id = project_members.project_id))
  WITH CHECK (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM projects WHERE projects.id = project_members.project_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = project_members.user_id));

ALTER TABLE desktop_pairing_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE desktop_pairing_codes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON desktop_pairing_codes
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = desktop_pairing_codes.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = desktop_pairing_codes.project_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = desktop_pairing_codes.created_by_user_id));

ALTER TABLE desktop_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE desktop_tokens FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON desktop_tokens
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = desktop_tokens.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = desktop_tokens.project_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = desktop_tokens.user_id));

ALTER TABLE workflow_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE workflow_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON workflow_runs
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = workflow_runs.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = workflow_runs.project_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = workflow_runs.creator_id));

ALTER TABLE workflow_nodes ENABLE ROW LEVEL SECURITY;
ALTER TABLE workflow_nodes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON workflow_nodes
  USING (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = workflow_nodes.run_id))
  WITH CHECK (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = workflow_nodes.run_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = workflow_nodes.owner_id));

ALTER TABLE workflow_edges ENABLE ROW LEVEL SECURITY;
ALTER TABLE workflow_edges FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON workflow_edges
  USING (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = workflow_edges.run_id))
  WITH CHECK (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = workflow_edges.run_id)
    AND EXISTS (SELECT 1 FROM workflow_nodes WHERE workflow_nodes.id = workflow_edges.source_node_id)
    AND EXISTS (SELECT 1 FROM workflow_nodes WHERE workflow_nodes.id = workflow_edges.target_node_id));

ALTER TABLE artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE artifacts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON artifacts
  USING (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = artifacts.run_id))
  WITH CHECK (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = artifacts.run_id)
    AND EXISTS (SELECT 1 FROM workflow_nodes WHERE workflow_nodes.id = artifacts.node_id));

ALTER TABLE agent_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON agent_events
  USING (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = agent_events.run_id))
  WITH CHECK (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = agent_events.run_id)
    AND (node_id IS NULL OR EXISTS (SELECT 1 FROM workflow_nodes WHERE workflow_nodes.id = agent_events.node_id)));

ALTER TABLE test_evidence_summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE test_evidence_summaries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON test_evidence_summaries
  USING (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM projects WHERE projects.id = test_evidence_summaries.project_id))
  WITH CHECK (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM projects WHERE projects.id = test_evidence_summaries.project_id)
    AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = test_evidence_summaries.run_id)
    AND EXISTS (SELECT 1 FROM workflow_nodes WHERE workflow_nodes.id = test_evidence_summaries.node_id));

ALTER TABLE mcp_server_definitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE mcp_server_definitions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mcp_server_definitions
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE skills ENABLE ROW LEVEL SECURITY;
ALTER TABLE skills FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON skills
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE token_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE token_usage FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON token_usage
  USING (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM projects WHERE projects.id = token_usage.project_id))
  WITH CHECK (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM projects WHERE projects.id = token_usage.project_id)
    AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = token_usage.run_id)
    AND EXISTS (SELECT 1 FROM workflow_nodes WHERE workflow_nodes.id = token_usage.node_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = token_usage.user_id));

ALTER TABLE agent_provider_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_provider_credentials FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON agent_provider_credentials
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE agent_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_reviews FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON agent_reviews
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = agent_reviews.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = agent_reviews.project_id)
    AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = agent_reviews.run_id)
    AND EXISTS (SELECT 1 FROM workflow_nodes WHERE workflow_nodes.id = agent_reviews.node_id));

ALTER TABLE agent_traces ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_traces FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON agent_traces
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '')
    AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = agent_traces.run_id)
    AND EXISTS (SELECT 1 FROM workflow_nodes WHERE workflow_nodes.id = agent_traces.node_id)
    AND EXISTS (SELECT 1 FROM agent_reviews WHERE agent_reviews.id = agent_traces.review_id));

ALTER TABLE agent_token_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_token_usage FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON agent_token_usage
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = agent_token_usage.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = agent_token_usage.project_id)
    AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = agent_token_usage.run_id)
    AND EXISTS (SELECT 1 FROM workflow_nodes WHERE workflow_nodes.id = agent_token_usage.node_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = agent_token_usage.user_id));

ALTER TABLE coding_agent_summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE coding_agent_summaries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON coding_agent_summaries
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = coding_agent_summaries.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = coding_agent_summaries.project_id)
    AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = coding_agent_summaries.run_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = coding_agent_summaries.requested_by));

ALTER TABLE enforcement_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE enforcement_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON enforcement_policies
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND (project_id IS NULL OR EXISTS (SELECT 1 FROM projects WHERE projects.id = enforcement_policies.project_id)))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND (project_id IS NULL OR EXISTS (SELECT 1 FROM projects WHERE projects.id = enforcement_policies.project_id)));

ALTER TABLE gate_override_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE gate_override_decisions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON gate_override_decisions
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = gate_override_decisions.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = gate_override_decisions.project_id)
    AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = gate_override_decisions.run_id)
    AND EXISTS (SELECT 1 FROM workflow_nodes WHERE workflow_nodes.id = gate_override_decisions.node_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = gate_override_decisions.user_id));

ALTER TABLE runtime_budget_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime_budget_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON runtime_budget_policies
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = runtime_budget_policies.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = runtime_budget_policies.project_id));

ALTER TABLE runtime_budget_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime_budget_approvals FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON runtime_budget_approvals
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = runtime_budget_approvals.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = runtime_budget_approvals.project_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = runtime_budget_approvals.requested_by)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = runtime_budget_approvals.approved_by));

ALTER TABLE agent_policy_findings ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_policy_findings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON agent_policy_findings
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '')
    AND EXISTS (SELECT 1 FROM agent_reviews WHERE agent_reviews.id = agent_policy_findings.review_id)
    AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = agent_policy_findings.run_id)
    AND EXISTS (SELECT 1 FROM workflow_nodes WHERE workflow_nodes.id = agent_policy_findings.node_id));

ALTER TABLE work_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON work_requests
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = work_requests.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = work_requests.project_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = work_requests.created_by_user_id)
    AND (claimed_by_token_id IS NULL OR EXISTS (SELECT 1 FROM desktop_tokens WHERE desktop_tokens.id = work_requests.claimed_by_token_id)));

ALTER TABLE collaboration_idempotency ENABLE ROW LEVEL SECURITY;
ALTER TABLE collaboration_idempotency FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON collaboration_idempotency
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = collaboration_idempotency.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = collaboration_idempotency.project_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = collaboration_idempotency.actor_user_id)
    AND (auth_token_record_id IS NULL OR EXISTS (SELECT 1 FROM desktop_tokens WHERE desktop_tokens.id = collaboration_idempotency.auth_token_record_id)));

ALTER TABLE collaboration_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE collaboration_audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON collaboration_audit_events
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = collaboration_audit_events.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = collaboration_audit_events.project_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = collaboration_audit_events.actor_user_id)
    AND (auth_token_record_id IS NULL OR EXISTS (SELECT 1 FROM desktop_tokens WHERE desktop_tokens.id = collaboration_audit_events.auth_token_record_id)));

ALTER TABLE gate_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE gate_commands FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON gate_commands
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = gate_commands.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = gate_commands.project_id)
    AND (work_request_id IS NULL OR EXISTS (SELECT 1 FROM work_requests WHERE work_requests.id = gate_commands.work_request_id))
    AND EXISTS (SELECT 1 FROM users WHERE users.id = gate_commands.requested_by_user_id)
    AND (auth_token_record_id IS NULL OR EXISTS (SELECT 1 FROM desktop_tokens WHERE desktop_tokens.id = gate_commands.auth_token_record_id)));

ALTER TABLE gate_command_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE gate_command_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON gate_command_receipts
  USING (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM gate_commands WHERE gate_commands.id = gate_command_receipts.command_id))
  WITH CHECK (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM gate_commands WHERE gate_commands.id = gate_command_receipts.command_id)
    AND EXISTS (SELECT 1 FROM desktop_tokens WHERE desktop_tokens.id = gate_command_receipts.leased_to_token_id));

ALTER TABLE gate_command_acknowledgements ENABLE ROW LEVEL SECURITY;
ALTER TABLE gate_command_acknowledgements FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON gate_command_acknowledgements
  USING (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM gate_commands WHERE gate_commands.id = gate_command_acknowledgements.command_id))
  WITH CHECK (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM gate_commands WHERE gate_commands.id = gate_command_acknowledgements.command_id)
    AND EXISTS (SELECT 1 FROM gate_command_receipts WHERE gate_command_receipts.id = gate_command_acknowledgements.receipt_id));

ALTER TABLE released_work_request_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE released_work_request_claims FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON released_work_request_claims
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = released_work_request_claims.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = released_work_request_claims.project_id)
    AND EXISTS (SELECT 1 FROM work_requests WHERE work_requests.id = released_work_request_claims.work_request_id)
    AND EXISTS (SELECT 1 FROM desktop_tokens WHERE desktop_tokens.id = released_work_request_claims.claimed_by_token_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = released_work_request_claims.released_by_user_id));

ALTER TABLE github_repository_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE github_repository_bindings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON github_repository_bindings
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = github_repository_bindings.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = github_repository_bindings.project_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = github_repository_bindings.configured_by_user_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = github_repository_bindings.updated_by_user_id));

ALTER TABLE github_delivery_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE github_delivery_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON github_delivery_requests
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = github_delivery_requests.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = github_delivery_requests.project_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = github_delivery_requests.requested_by_user_id)
    AND EXISTS (SELECT 1 FROM desktop_tokens WHERE desktop_tokens.id = github_delivery_requests.requested_by_token_id)
    AND EXISTS (SELECT 1 FROM github_repository_bindings WHERE github_repository_bindings.id = github_delivery_requests.binding_id));

ALTER TABLE github_delivery_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE github_delivery_approvals FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON github_delivery_approvals
  USING (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = github_delivery_approvals.run_id))
  WITH CHECK (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = github_delivery_approvals.run_id)
    AND EXISTS (SELECT 1 FROM github_delivery_requests WHERE github_delivery_requests.id = github_delivery_approvals.request_id)
    AND EXISTS (SELECT 1 FROM github_repository_bindings WHERE github_repository_bindings.id = github_delivery_approvals.binding_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = github_delivery_approvals.approved_by_user_id));

ALTER TABLE github_delivery_credential_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE github_delivery_credential_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON github_delivery_credential_grants
  USING (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM github_delivery_requests WHERE github_delivery_requests.id = github_delivery_credential_grants.request_id))
  WITH CHECK (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM github_delivery_requests WHERE github_delivery_requests.id = github_delivery_credential_grants.request_id)
    AND EXISTS (SELECT 1 FROM github_delivery_approvals WHERE github_delivery_approvals.id = github_delivery_credential_grants.approval_id)
    AND EXISTS (SELECT 1 FROM desktop_tokens WHERE desktop_tokens.id = github_delivery_credential_grants.issued_to_token_id));

ALTER TABLE github_branch_publications ENABLE ROW LEVEL SECURITY;
ALTER TABLE github_branch_publications FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON github_branch_publications
  USING (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM github_delivery_requests WHERE github_delivery_requests.id = github_branch_publications.request_id))
  WITH CHECK (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM github_delivery_requests WHERE github_delivery_requests.id = github_branch_publications.request_id)
    AND EXISTS (SELECT 1 FROM github_delivery_credential_grants WHERE github_delivery_credential_grants.id = github_branch_publications.grant_id));

ALTER TABLE github_pull_request_outcomes ENABLE ROW LEVEL SECURITY;
ALTER TABLE github_pull_request_outcomes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON github_pull_request_outcomes
  USING (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM github_delivery_requests WHERE github_delivery_requests.id = github_pull_request_outcomes.request_id))
  WITH CHECK (NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL AND EXISTS (SELECT 1 FROM github_delivery_requests WHERE github_delivery_requests.id = github_pull_request_outcomes.request_id)
    AND EXISTS (SELECT 1 FROM github_branch_publications WHERE github_branch_publications.id = github_pull_request_outcomes.publication_id));

ALTER TABLE agent_runtime_summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_runtime_summaries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON agent_runtime_summaries
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = agent_runtime_summaries.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = agent_runtime_summaries.project_id)
    AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = agent_runtime_summaries.run_id)
    AND EXISTS (SELECT 1 FROM workflow_nodes WHERE workflow_nodes.id = agent_runtime_summaries.node_id));

ALTER TABLE agent_runtime_projection_audits ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_runtime_projection_audits FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON agent_runtime_projection_audits
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = agent_runtime_projection_audits.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = agent_runtime_projection_audits.project_id)
    AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = agent_runtime_projection_audits.run_id)
    AND EXISTS (SELECT 1 FROM workflow_nodes WHERE workflow_nodes.id = agent_runtime_projection_audits.node_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = agent_runtime_projection_audits.submitted_by_user_id)
    AND (desktop_token_id IS NULL OR EXISTS (SELECT 1 FROM desktop_tokens WHERE desktop_tokens.id = agent_runtime_projection_audits.desktop_token_id)));

ALTER TABLE agent_memory_summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_memory_summaries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON agent_memory_summaries
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = agent_memory_summaries.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = agent_memory_summaries.project_id)
    AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = agent_memory_summaries.run_id)
    AND EXISTS (SELECT 1 FROM workflow_nodes WHERE workflow_nodes.id = agent_memory_summaries.node_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = agent_memory_summaries.owner_user_id));

ALTER TABLE agent_memory_projection_audits ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_memory_projection_audits FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON agent_memory_projection_audits
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = agent_memory_projection_audits.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = agent_memory_projection_audits.project_id)
    AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = agent_memory_projection_audits.run_id)
    AND EXISTS (SELECT 1 FROM workflow_nodes WHERE workflow_nodes.id = agent_memory_projection_audits.node_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = agent_memory_projection_audits.submitted_by_user_id)
    AND (desktop_token_id IS NULL OR EXISTS (SELECT 1 FROM desktop_tokens WHERE desktop_tokens.id = agent_memory_projection_audits.desktop_token_id)));

ALTER TABLE agent_coordination_summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_coordination_summaries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON agent_coordination_summaries
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = agent_coordination_summaries.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = agent_coordination_summaries.project_id)
    AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = agent_coordination_summaries.run_id)
    AND EXISTS (SELECT 1 FROM workflow_nodes WHERE workflow_nodes.id = agent_coordination_summaries.node_id));

ALTER TABLE agent_coordination_projection_audits ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_coordination_projection_audits FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON agent_coordination_projection_audits
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = agent_coordination_projection_audits.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = agent_coordination_projection_audits.project_id)
    AND EXISTS (SELECT 1 FROM workflow_runs WHERE workflow_runs.id = agent_coordination_projection_audits.run_id)
    AND EXISTS (SELECT 1 FROM workflow_nodes WHERE workflow_nodes.id = agent_coordination_projection_audits.node_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = agent_coordination_projection_audits.submitted_by_user_id)
    AND (desktop_token_id IS NULL OR EXISTS (SELECT 1 FROM desktop_tokens WHERE desktop_tokens.id = agent_coordination_projection_audits.desktop_token_id)));

ALTER TABLE organization_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON organization_memberships
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE organization_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON organization_audit_events
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE organization_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_invitations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON organization_invitations
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE model_call_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_call_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON model_call_attempts
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = model_call_attempts.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = model_call_attempts.project_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = model_call_attempts.user_id));

ALTER TABLE model_cost_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_cost_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON model_cost_events
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = model_cost_events.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = model_cost_events.project_id));

ALTER TABLE model_budget_continuations ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_budget_continuations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON model_budget_continuations
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = model_budget_continuations.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = model_budget_continuations.project_id)
    AND EXISTS (SELECT 1 FROM users WHERE users.id = model_budget_continuations.user_id));

ALTER TABLE org_quotas ENABLE ROW LEVEL SECURITY;
ALTER TABLE org_quotas FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON org_quotas
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE model_budget_locks ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_budget_locks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON model_budget_locks
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = model_budget_locks.project_id))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '') AND EXISTS (SELECT 1 FROM projects WHERE projects.id = model_budget_locks.project_id));

ALTER TABLE security_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE security_audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON security_audit_events
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), ''));
