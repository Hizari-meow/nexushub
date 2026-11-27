DROP TABLE IF EXISTS search_docs CASCADE;
DROP TABLE IF EXISTS channel_members CASCADE;
DROP TABLE IF EXISTS channels CASCADE;
DROP TABLE IF EXISTS workspace_memberships CASCADE;

CREATE TABLE workspace_memberships (
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL, -- 'MEMBER' | 'GUEST'
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE channels (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  visibility TEXT NOT NULL, -- 'PUBLIC' | 'PRIVATE'
  name TEXT NOT NULL
);

CREATE TABLE channel_members (
  workspace_id TEXT NOT NULL,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  PRIMARY KEY (workspace_id, channel_id, user_id)
);

CREATE TABLE search_docs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  kind TEXT NOT NULL, -- 'MESSAGE' | 'MEMBER'
  channel_id TEXT,
  content TEXT NOT NULL,
  version INT NOT NULL DEFAULT 1,
  deleted_at TIMESTAMPTZ NULL
);
