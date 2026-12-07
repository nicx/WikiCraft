CREATE TABLE whiteboard_timers (
    page_id uuid PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
    revision bigint NOT NULL DEFAULT 0,
    remaining_ms bigint NOT NULL DEFAULT 0 CHECK (remaining_ms BETWEEN 0 AND 7200000),
    ends_at timestamptz,
    CHECK (ends_at IS NULL OR remaining_ms = 0)
);
