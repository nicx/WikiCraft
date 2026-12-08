CREATE TABLE whiteboard_note_rounds (
    page_id uuid PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
    id uuid UNIQUE NOT NULL,
    started_by uuid REFERENCES users(id) ON DELETE SET NULL,
    anonymous boolean NOT NULL,
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'revealing', 'revealed')),
    touched_at timestamptz NOT NULL DEFAULT now(),
    revealed_by uuid REFERENCES users(id) ON DELETE SET NULL,
    reveal_update bytea,
    revealed_ids uuid[] NOT NULL DEFAULT '{}'
);

CREATE TABLE whiteboard_private_notes (
    round_id uuid NOT NULL REFERENCES whiteboard_note_rounds(id) ON DELETE CASCADE,
    id uuid NOT NULL,
    author_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 280),
    x double precision NOT NULL,
    y double precision NOT NULL,
    appearance jsonb,
    CHECK (x BETWEEN -1000000 AND 1000000 AND y BETWEEN -1000000 AND 1000000),
    PRIMARY KEY (round_id, id)
);

CREATE INDEX whiteboard_private_notes_author ON whiteboard_private_notes (author_id, round_id);
CREATE INDEX whiteboard_note_rounds_recovery ON whiteboard_note_rounds (status, touched_at) WHERE status <> 'revealed';
