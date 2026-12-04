CREATE TABLE workbench_boards (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 100),
  visibility TEXT NOT NULL CHECK (visibility IN ('private','workspace')),
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, id),
  CHECK (workspace_id NOT LIKE 'account:%' OR
    (workspace_id = 'account:' || owner_id AND visibility = 'private'))
);
CREATE INDEX workbench_boards_directory ON workbench_boards(workspace_id, created_at, id);

-- Bind to the original, immutable BI evidence. Card access also requires a
-- matching completed run, result, author, workspace, dataset and version.
CREATE TABLE workbench_board_cards (
  workspace_id TEXT NOT NULL,
  board_id TEXT NOT NULL,
  id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 100),
  width TEXT NOT NULL DEFAULT 'half' CHECK (width IN ('half','full')),
  position INTEGER NOT NULL CHECK (position >= 0),
  run_id TEXT NOT NULL,
  result_id TEXT NOT NULL,
  dataset_id TEXT NOT NULL,
  dataset_version INTEGER NOT NULL CHECK (dataset_version > 0),
  PRIMARY KEY (workspace_id, board_id, id),
  FOREIGN KEY (workspace_id, board_id) REFERENCES workbench_boards(workspace_id, id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT workbench_board_card_source_key UNIQUE (workspace_id, board_id, author_id, result_id)
);
CREATE INDEX workbench_board_cards_layout ON workbench_board_cards(workspace_id, board_id, author_id, position);
