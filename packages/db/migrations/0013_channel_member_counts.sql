-- GĐ3c: Lưu bộ đếm member_count trên channels để kiểm tra chế độ kênh lớn (> LARGE_CHANNEL_THRESHOLD = 300) với SQL O(1)

ALTER TABLE channels
  ADD COLUMN IF NOT EXISTS member_count INTEGER NOT NULL DEFAULT 0;

-- Backfill idempotent số thành viên hiện có
UPDATE channels c
SET member_count = (
  SELECT count(*)::integer
  FROM channel_members cm
  WHERE cm.workspace_id = c.workspace_id
    AND cm.channel_id = c.id
);

CREATE OR REPLACE FUNCTION sync_channel_member_count_ins()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE channels c
  SET member_count = c.member_count + agg.cnt
  FROM (
    SELECT workspace_id, channel_id, count(*)::integer AS cnt
    FROM new_rows
    GROUP BY workspace_id, channel_id
  ) agg
  WHERE c.workspace_id = agg.workspace_id
    AND c.id = agg.channel_id;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION sync_channel_member_count_del()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE channels c
  SET member_count = GREATEST(0, c.member_count - agg.cnt)
  FROM (
    SELECT workspace_id, channel_id, count(*)::integer AS cnt
    FROM old_rows
    GROUP BY workspace_id, channel_id
  ) agg
  WHERE c.workspace_id = agg.workspace_id
    AND c.id = agg.channel_id;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_channel_members_count_ins ON channel_members;
CREATE TRIGGER trg_channel_members_count_ins
  AFTER INSERT ON channel_members
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION sync_channel_member_count_ins();

DROP TRIGGER IF EXISTS trg_channel_members_count_del ON channel_members;
CREATE TRIGGER trg_channel_members_count_del
  AFTER DELETE ON channel_members
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION sync_channel_member_count_del();
