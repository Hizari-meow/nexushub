-- Migration 0009 (Chạy dưới nexushub_schema_owner, NOSUPERUSER):
-- GĐ3a Chat Lõi: hỗ trợ DM pair key, chỉ mục tên kênh, và bảng message_idempotency_keys có FORCE RLS.

ALTER TABLE channels ADD COLUMN IF NOT EXISTS dm_pair_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_channels_ws_dm_pair
  ON channels (workspace_id, dm_pair_key)
  WHERE type = 'DM' AND dm_pair_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_channels_ws_name_named
  ON channels (workspace_id, lower(name))
  WHERE type IN ('PUBLIC', 'PRIVATE');

-- Bảng idempotency tách khỏi bảng partitioned messages (khắc phục giới hạn PK/UNIQUE phải chứa partition key created_at)
CREATE TABLE IF NOT EXISTS message_idempotency_keys (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_message_id UUID NOT NULL,
  message_id UUID NOT NULL,
  seq BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, channel_id, sender_id, client_message_id)
);

ALTER TABLE message_idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_idempotency_keys FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_app ON message_idempotency_keys;
CREATE POLICY tenant_isolation_app ON message_idempotency_keys
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

GRANT SELECT, INSERT ON message_idempotency_keys TO app_rls_user;
