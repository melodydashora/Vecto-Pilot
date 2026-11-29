-- One complementary search per upstream location and pinned Briefing generation.
-- Historical Briefings have no queued work.
CREATE TABLE briefing_event_followups (
  snapshot_id uuid NOT NULL REFERENCES briefings (snapshot_id) ON DELETE CASCADE,
  generation_token uuid NOT NULL,
  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued','running','retry','complete','failed','superseded')),
  attempt integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  result jsonb,
  PRIMARY KEY (snapshot_id, generation_token)
);
CREATE INDEX briefing_event_followups_due ON briefing_event_followups (available_at)
  WHERE state IN ('queued','running','retry');
