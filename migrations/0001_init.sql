-- Up Migration
CREATE TABLE monitors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  url text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE checks (
  monitor_id uuid NOT NULL REFERENCES monitors (id) ON DELETE CASCADE,
  at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('online', 'slow', 'blocked', 'down')),
  code smallint,
  ms integer NOT NULL,
  reason text,
  PRIMARY KEY (monitor_id, at)
);

-- Used by the job that deletes old history.
CREATE INDEX checks_at_idx ON checks (at);

-- Down Migration
DROP TABLE checks;
DROP TABLE monitors;
