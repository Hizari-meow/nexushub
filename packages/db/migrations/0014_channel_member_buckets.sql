-- GĐ3c Vá Bước 0.3: Giảm tranh chấp khoá dòng trên `channels` khi bão join/leave song song bằng 16 bucket đếm độc lập (O(1) <= 16 dòng)

CREATE TABLE IF NOT EXISTS channel_member_buckets (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  bucket SMALLINT NOT NULL CHECK (bucket >= 0 AND bucket < 16),
  member_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, channel_id, bucket)
);

ALTER TABLE channel_member_buckets ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_member_buckets FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_app ON channel_member_buckets;
CREATE POLICY tenant_isolation_app ON channel_member_buckets
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON channel_member_buckets TO app_rls_user;

-- Đồng bộ lại số liệu 16 bucket từ channel_members hiện có
TRUNCATE TABLE channel_member_buckets;
INSERT INTO channel_member_buckets (workspace_id, channel_id, bucket, member_count)
SELECT
  workspace_id,
  channel_id,
  (abs(hashtext(user_id::text)) % 16)::smallint AS bucket,
  count(*)::integer AS member_count
FROM channel_members
GROUP BY workspace_id, channel_id, (abs(hashtext(user_id::text)) % 16)::smallint;

CREATE OR REPLACE FUNCTION sync_channel_member_count_ins()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO channel_member_buckets (workspace_id, channel_id, bucket, member_count)
  SELECT
    workspace_id,
    channel_id,
    (abs(hashtext(user_id::text)) % 16)::smallint AS bucket,
    count(*)::integer AS cnt
  FROM new_rows
  GROUP BY workspace_id, channel_id, (abs(hashtext(user_id::text)) % 16)::smallint
  ORDER BY workspace_id, channel_id, bucket
  ON CONFLICT (workspace_id, channel_id, bucket)
  DO UPDATE SET member_count = channel_member_buckets.member_count + EXCLUDED.member_count;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION sync_channel_member_count_del()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE channel_member_buckets b
  SET member_count = GREATEST(0, b.member_count - agg.cnt)
  FROM (
    SELECT
      workspace_id,
      channel_id,
      (abs(hashtext(user_id::text)) % 16)::smallint AS bucket,
      count(*)::integer AS cnt
    FROM old_rows
    GROUP BY workspace_id, channel_id, (abs(hashtext(user_id::text)) % 16)::smallint
    ORDER BY workspace_id, channel_id, bucket
  ) agg
  WHERE b.workspace_id = agg.workspace_id
    AND b.channel_id = agg.channel_id
    AND b.bucket = agg.bucket;
  RETURN NULL;
END;
$$;
