-- Migration 0011 (Chạy dưới nexushub_schema_owner, NOSUPERUSER):
-- GĐ3b Chat Cộng tác: Edit/Soft-Delete, Thread, Reactions, Mentions, Read Cursors & Unread.

ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS parent_message_id UUID,
  ADD COLUMN IF NOT EXISTS also_send_to_channel BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reply_count INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS mention_channel BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_messages_ws_ch_seq_active
  ON messages (workspace_id, channel_id, seq)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_messages_parent
  ON messages (workspace_id, channel_id, parent_message_id, seq)
  WHERE parent_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_messages_ws_id
  ON messages (workspace_id, id);

CREATE TABLE IF NOT EXISTS message_reactions (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  message_id UUID NOT NULL,
  message_created_at TIMESTAMPTZ NOT NULL,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji TEXT NOT NULL CHECK (char_length(emoji) BETWEEN 1 AND 32),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, message_id, user_id, emoji),
  FOREIGN KEY (message_id, message_created_at) REFERENCES messages(id, created_at) ON DELETE CASCADE
);

ALTER TABLE message_reactions OWNER TO nexushub_schema_owner;
CREATE INDEX IF NOT EXISTS idx_msg_reactions_ws_msg
  ON message_reactions (workspace_id, message_id);

ALTER TABLE message_reactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_reactions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_app ON message_reactions;
CREATE POLICY tenant_isolation_app ON message_reactions
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

GRANT SELECT, INSERT, DELETE ON message_reactions TO app_rls_user;

CREATE TABLE IF NOT EXISTS message_mentions (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  message_id UUID NOT NULL,
  message_created_at TIMESTAMPTZ NOT NULL,
  mentioned_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seq BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, message_id, mentioned_user_id),
  FOREIGN KEY (message_id, message_created_at) REFERENCES messages(id, created_at) ON DELETE CASCADE
);

ALTER TABLE message_mentions OWNER TO nexushub_schema_owner;
CREATE INDEX IF NOT EXISTS idx_msg_mentions_user_ch_seq
  ON message_mentions (workspace_id, mentioned_user_id, channel_id, seq);

ALTER TABLE message_mentions ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_mentions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_app ON message_mentions;
CREATE POLICY tenant_isolation_app ON message_mentions
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

GRANT SELECT, INSERT, DELETE ON message_mentions TO app_rls_user;

CREATE TABLE IF NOT EXISTS read_cursors (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_read_seq BIGINT NOT NULL DEFAULT 0,
  is_muted BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, channel_id, user_id)
);

ALTER TABLE read_cursors OWNER TO nexushub_schema_owner;

ALTER TABLE read_cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE read_cursors FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_app ON read_cursors;
CREATE POLICY tenant_isolation_app ON read_cursors
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE ON read_cursors TO app_rls_user;
