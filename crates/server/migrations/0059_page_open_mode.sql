ALTER TABLE users ADD COLUMN page_open_mode text CHECK (page_open_mode IN ('read', 'edit'));
