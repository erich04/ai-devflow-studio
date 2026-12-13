-- Operator-only routing metadata. One tenant/provider pool, never a
-- caller-selected endpoint. A changed policy invalidates old late replies.
CREATE TABLE execution_model_routes (
  org_id text PRIMARY KEY REFERENCES organizations(id),
  revision text NOT NULL,
  policy_json jsonb NOT NULL CHECK (jsonb_typeof(policy_json)='object' AND policy_json->>'orgId'=org_id),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE execution_model_circuits (
  org_id text NOT NULL REFERENCES execution_model_routes(org_id) ON DELETE CASCADE,
  model text NOT NULL,
  generation integer NOT NULL DEFAULT 0 CHECK (generation>=0),
  failures integer NOT NULL DEFAULT 0 CHECK (failures>=0),
  open_until timestamptz,
  probe_id text,
  probe_until timestamptz,
  PRIMARY KEY (org_id,model),
  CHECK ((probe_id IS NULL)=(probe_until IS NULL)),
  CHECK (probe_until IS NULL OR open_until IS NOT NULL)
);
ALTER TABLE execution_model_dispatches ADD COLUMN route_json jsonb;
ALTER TABLE execution_model_dispatches ADD COLUMN outcome text
  CHECK (outcome IN ('ok','unavailable','timeout','throttled','invalid_response','ignored'));
CREATE INDEX execution_gateway_scope ON execution_model_dispatches(org_id,created_at) WHERE route_json IS NOT NULL;
