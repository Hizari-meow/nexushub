-- Migration 0001: Hai DB role tách biệt (app_rls_user vs worker_system_user tối thiểu quyền),
-- các bảng lõi đa-tenant có FORCE RLS và bảng messages phân vùng theo tháng.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rls_user') THEN
    CREATE ROLE app_rls_user LOGIN PASSWORD 'app_rls_dev_pass'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;

  -- Lưu ý bảo mật: worker_system_user KHÔNG được cấp BYPASSRLS toàn cục.
  -- Role này chỉ nhận quyền SELECT/UPDATE đúng trên outbox_events và quyền gọi hàm tạo partition.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'worker_system_user') THEN
    CREATE ROLE worker_system_user LOGIN PASSWORD 'worker_sys_dev_pass'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS workspaces (
  id UUID PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  max_members INT NOT NULL DEFAULT 5000,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS channels (
  id UUID PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('PUBLIC', 'PRIVATE', 'DM')),
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_channels_ws ON channels (workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS channel_sequences (
  channel_id UUID PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  last_seq BIGINT NOT NULL DEFAULT 0,
  last_message_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS channel_members (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  role TEXT NOT NULL DEFAULT 'MEMBER',
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, channel_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_channel_members_user ON channel_members (workspace_id, user_id);

CREATE TABLE IF NOT EXISTS messages (
  id UUID NOT NULL,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel_id UUID NOT NULL,
  seq BIGINT NOT NULL,
  client_message_id UUID NOT NULL,
  sender_id UUID NOT NULL,
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, created_at),
  UNIQUE (workspace_id, channel_id, seq, created_at)
) PARTITION BY RANGE (created_at);

CREATE INDEX IF NOT EXISTS idx_messages_ws_ch_seq ON messages (workspace_id, channel_id, seq DESC);

CREATE TABLE IF NOT EXISTS outbox_events (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  trace_id TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SENT', 'DLQ')),
  retry_count INT NOT NULL DEFAULT 0,
  next_retry_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_outbox_pending
  ON outbox_events (status, next_retry_at, created_at)
  WHERE status = 'PENDING';

-- Hàm tạo partition theo tháng cho bảng messages (tháng hiện tại + months_ahead tháng tới).
-- Dùng SECURITY DEFINER để worker_system_user có thể gọi mà không cần sở hữu trực tiếp bảng messages.
CREATE OR REPLACE FUNCTION public.ensure_messages_partitions(months_ahead INT DEFAULT 3)
RETURNS TEXT[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  i INT;
  month_start TIMESTAMPTZ;
  month_end TIMESTAMPTZ;
  part_name TEXT;
  created_parts TEXT[] := ARRAY[]::TEXT[];
BEGIN
  IF months_ahead < 0 OR months_ahead > 12 THEN
    RAISE EXCEPTION 'months_ahead must be between 0 and 12';
  END IF;

  FOR i IN 0..months_ahead LOOP
    month_start := date_trunc('month', now()) + make_interval(months => i);
    month_end := month_start + interval '1 month';
    part_name := 'messages_' || to_char(month_start AT TIME ZONE 'UTC', 'YYYY_MM');

    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS public.%I PARTITION OF public.messages FOR VALUES FROM (%L) TO (%L)',
      part_name,
      month_start,
      month_end
    );
    created_parts := array_append(created_parts, part_name);
  END LOOP;

  RETURN created_parts;
END;
$$;

SELECT public.ensure_messages_partitions(3);

-- Bật ENABLE + FORCE ROW LEVEL SECURITY trên 100% bảng nghiệp vụ có workspace_id
ALTER TABLE channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE channels FORCE ROW LEVEL SECURITY;

ALTER TABLE channel_sequences ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_sequences FORCE ROW LEVEL SECURITY;

ALTER TABLE channel_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_members FORCE ROW LEVEL SECURITY;

ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages FORCE ROW LEVEL SECURITY;

ALTER TABLE outbox_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_events FORCE ROW LEVEL SECURITY;

-- Chính sách cô lập tenant cho app_rls_user:
-- Nếu thiếu SET LOCAL app.workspace_id, NULLIF(...) trả NULL -> mọi SELECT trả rỗng và mọi INSERT bị từ chối.
DROP POLICY IF EXISTS tenant_isolation_app ON channels;
CREATE POLICY tenant_isolation_app ON channels
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_app ON channel_sequences;
CREATE POLICY tenant_isolation_app ON channel_sequences
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_app ON channel_members;
CREATE POLICY tenant_isolation_app ON channel_members
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_app ON messages;
CREATE POLICY tenant_isolation_app ON messages
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_app ON outbox_events;
CREATE POLICY tenant_isolation_app ON outbox_events
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- Phân quyền rõ ràng cho app_rls_user
GRANT USAGE ON SCHEMA public TO app_rls_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON workspaces, channels, channel_sequences, channel_members, messages, outbox_events TO app_rls_user;
GRANT USAGE, SELECT ON SEQUENCE outbox_events_id_seq TO app_rls_user;

-- Phân quyền tối thiểu (Least Privilege) cho worker_system_user:
-- Chỉ được đọc/cập nhật outbox_events và gọi ensure_messages_partitions; KHÔNG có quyền trên messages/channels/channel_members!
REVOKE ALL ON FUNCTION public.ensure_messages_partitions(INT) FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO worker_system_user;
GRANT SELECT, UPDATE ON outbox_events TO worker_system_user;
GRANT USAGE, SELECT ON SEQUENCE outbox_events_id_seq TO worker_system_user;
GRANT EXECUTE ON FUNCTION public.ensure_messages_partitions(INT) TO worker_system_user;

DROP POLICY IF EXISTS worker_outbox_access ON outbox_events;
CREATE POLICY worker_outbox_access ON outbox_events
  FOR ALL TO worker_system_user
  USING (true)
  WITH CHECK (true);
