DROP TABLE IF EXISTS doc_snapshots CASCADE;
DROP TABLE IF EXISTS doc_yjs_updates CASCADE;
DROP TABLE IF EXISTS doc_acls CASCADE;
DROP TABLE IF EXISTS documents CASCADE;

CREATE TABLE documents (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  snapshot_version INT NOT NULL DEFAULT 0
);

CREATE TABLE doc_acls (
  workspace_id TEXT NOT NULL,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL, -- 'EDITOR' | 'VIEWER' | 'NONE'
  PRIMARY KEY (workspace_id, document_id, user_id)
);

CREATE TABLE doc_yjs_updates (
  id BIGSERIAL PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  update_blob BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_doc_yjs_updates_doc ON doc_yjs_updates (workspace_id, document_id, id);

CREATE TABLE doc_snapshots (
  id BIGSERIAL PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  snapshot_version INT NOT NULL,
  merged_update_count INT NOT NULL,
  state_blob BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_doc_snapshots_latest ON doc_snapshots (workspace_id, document_id, snapshot_version DESC);
