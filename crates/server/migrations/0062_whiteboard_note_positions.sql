ALTER TABLE whiteboard_private_notes ADD COLUMN x double precision, ADD COLUMN y double precision;

WITH positions AS (
    SELECT round_id, id, row_number() OVER (PARTITION BY round_id, author_id ORDER BY id) - 1 AS i
    FROM whiteboard_private_notes
)
UPDATE whiteboard_private_notes AS note
SET x = (positions.i % 4) * 288, y = (positions.i / 4) * 144
FROM positions WHERE note.round_id = positions.round_id AND note.id = positions.id;

ALTER TABLE whiteboard_private_notes
    ALTER COLUMN x SET NOT NULL, ALTER COLUMN y SET NOT NULL,
    ADD CHECK (x BETWEEN -1000000 AND 1000000 AND y BETWEEN -1000000 AND 1000000);
