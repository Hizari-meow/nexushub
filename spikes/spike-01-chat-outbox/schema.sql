DROP TABLE IF EXISTS outbox_events CASCADE;
DROP TABLE IF EXISTS message_idempotency_keys CASCADE;
DROP TABLE IF EXISTS messages CASCADE;
DROP TABLE IF EXISTS channel_members CASCADE;
DROP TABLE IF EXISTS channel_sequences CASCADE;
DROP TABLE IF EXISTS channels CASCADE;

CREATE TABLE channels (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL
);

CREATE TABLE channel_sequences (
  channel_id TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  last_seq BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE channel_members (
  workspace_id TEXT NOT NULL,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  PRIMARY KEY (workspace_id, channel_id, user_id)
);

CREATE TABLE messages (
  id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  seq BIGINT NOT NULL,
  client_message_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, created_at),
  UNIQUE (workspace_id, channel_id, seq, created_at)
);

CREATE INDEX idx_messages_history ON messages (workspace_id, channel_id, seq ASC);

CREATE TABLE message_idempotency_keys (
  workspace_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  client_message_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  seq BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, channel_id, client_message_id)
);

CREATE TABLE outbox_events (
  id BIGSERIAL PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  seq BIGINT NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_outbox_pending ON outbox_events (id) WHERE status = 'PENDING';
