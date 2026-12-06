-- 007_add_world_model.sql
-- Digital Court OS World Model prototype schema.
-- This migration is a draft for future persistence. The current app still runs without a database.

-- 1. Event stream: the append-only source of truth for organization memory.
CREATE TABLE IF NOT EXISTS events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id TEXT NOT NULL,
  project_id TEXT,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}',
  narrative_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE events DROP CONSTRAINT IF EXISTS check_event_type;
ALTER TABLE events ADD CONSTRAINT check_event_type CHECK (
  event_type IN (
    'task.created',
    'task.dispatched',
    'task.reported',
    'task.reviewed',
    'observation.recorded',
    'observation.disputed',
    'observation.confirmed',
    'rule.promoted',
    'rule.evaluated',
    'rule.deprecated',
    'dispute.raised',
    'dispute.resolved',
    'consensus.reached',
    'world_model.updated'
  )
);

CREATE INDEX IF NOT EXISTS idx_events_project ON events (project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_narrative ON events (narrative_id, created_at);
CREATE INDEX IF NOT EXISTS idx_events_actor ON events (actor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_type ON events (event_type, created_at DESC);

COMMENT ON TABLE events IS 'Digital Court OS event stream.';

-- 2. Observations: contributor-submitted memory units.
CREATE TABLE IF NOT EXISTS observations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID REFERENCES events(id) ON DELETE CASCADE,
  contributor_id TEXT NOT NULL,
  project_id TEXT,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  evidence_urls TEXT[],
  tags TEXT[],
  status TEXT NOT NULL DEFAULT 'submitted',
  confirmation_count INTEGER NOT NULL DEFAULT 0,
  dispute_count INTEGER NOT NULL DEFAULT 0,
  narrative_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE observations DROP CONSTRAINT IF EXISTS check_observation_category;
ALTER TABLE observations ADD CONSTRAINT check_observation_category CHECK (
  category IN ('pattern', 'anomaly', 'insight', 'risk', 'opportunity')
);

ALTER TABLE observations DROP CONSTRAINT IF EXISTS check_observation_status;
ALTER TABLE observations ADD CONSTRAINT check_observation_status CHECK (
  status IN ('submitted', 'disputed', 'confirmed', 'rejected')
);

CREATE INDEX IF NOT EXISTS idx_observations_project ON observations (project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_observations_contributor ON observations (contributor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_observations_status ON observations (status);

COMMENT ON TABLE observations IS 'Contributor observations that can later become rules or narrative evidence.';

-- 3. Narratives: causal chains built from event ids.
CREATE TABLE IF NOT EXISTS narratives (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id TEXT,
  title TEXT NOT NULL,
  summary TEXT,
  chain JSONB NOT NULL DEFAULT '[]',
  outcome TEXT,
  impact_level TEXT NOT NULL DEFAULT 'medium',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE narratives DROP CONSTRAINT IF EXISTS check_narrative_impact;
ALTER TABLE narratives ADD CONSTRAINT check_narrative_impact CHECK (
  impact_level IN ('low', 'medium', 'high')
);

ALTER TABLE narratives DROP CONSTRAINT IF EXISTS check_narrative_status;
ALTER TABLE narratives ADD CONSTRAINT check_narrative_status CHECK (
  status IN ('active', 'completed', 'archived')
);

CREATE INDEX IF NOT EXISTS idx_narratives_project ON narratives (project_id, created_at DESC);

COMMENT ON TABLE narratives IS 'Causal narrative chains derived from organization events.';

-- 4. Rules: institutional memory promoted from observations or reviews.
CREATE TABLE IF NOT EXISTS rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID REFERENCES events(id),
  title TEXT NOT NULL,
  source_observation_id UUID REFERENCES observations(id),
  source_review_id TEXT,
  reason TEXT NOT NULL,
  applies_to TEXT[],
  severity TEXT NOT NULL DEFAULT 'medium',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE rules DROP CONSTRAINT IF EXISTS check_rule_severity;
ALTER TABLE rules ADD CONSTRAINT check_rule_severity CHECK (
  severity IN ('low', 'medium', 'high')
);

ALTER TABLE rules DROP CONSTRAINT IF EXISTS check_rule_status;
ALTER TABLE rules ADD CONSTRAINT check_rule_status CHECK (
  status IN ('active', 'pending-review', 'deprecated')
);

CREATE INDEX IF NOT EXISTS idx_rules_applies_to ON rules USING GIN (applies_to);

COMMENT ON TABLE rules IS 'Institutional rules promoted from observations and reviews.';
