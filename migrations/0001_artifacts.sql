-- The key begins with a fixed-width expiry. One B-tree serves exact reads
-- and finds an expired row to replace, without a separate expiry index.
CREATE TABLE artifacts (
  k TEXT PRIMARY KEY,
  body TEXT NOT NULL
) WITHOUT ROWID;
