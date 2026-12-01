-- GĐ4a Vá Bước 0.5: Ngưỡng compaction theo số lượng HOẶC kích thước + truy vấn thống kê tụt hậu (lag)
-- Đồng thời vá lỗi thật: doc_yjs_updates bật FORCE ROW LEVEL SECURITY nên hàm SECURITY DEFINER
-- sở hữu bởi nexushub_schema_owner cần policy hẹp theo cờ app.compaction_meta_scan='1'
-- để đọc metadata tổng hợp mà không mở đọc nội dung update_blob ngoài hàm quét.

DROP POLICY IF EXISTS schema_owner_compaction_meta_scan ON doc_yjs_updates;
CREATE POLICY schema_owner_compaction_meta_scan ON doc_yjs_updates
  FOR SELECT TO nexushub_schema_owner
  USING (current_setting('app.compaction_meta_scan', true) = '1');

CREATE OR REPLACE FUNCTION list_compaction_candidate_docs(min_updates INTEGER DEFAULT 20)
RETURNS TABLE(workspace_id UUID, document_id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
BEGIN
  PERFORM set_config('app.compaction_meta_scan', '1', true);
  RETURN QUERY
  SELECT u.workspace_id, u.document_id
  FROM doc_yjs_updates u
  GROUP BY u.workspace_id, u.document_id
  HAVING count(*) >= GREATEST(1, min_updates)
  ORDER BY count(*) DESC
  LIMIT 100;
  PERFORM set_config('app.compaction_meta_scan', '', true);
END;
$$;

CREATE OR REPLACE FUNCTION list_compaction_candidate_docs_v2(
  min_updates INTEGER DEFAULT 20,
  min_bytes BIGINT DEFAULT 262144
)
RETURNS TABLE(
  workspace_id UUID,
  document_id UUID,
  pending_count BIGINT,
  pending_bytes BIGINT,
  oldest_created_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
BEGIN
  PERFORM set_config('app.compaction_meta_scan', '1', true);
  RETURN QUERY
  SELECT
    u.workspace_id,
    u.document_id,
    count(*)::bigint AS pending_count,
    COALESCE(sum(octet_length(u.update_blob)), 0)::bigint AS pending_bytes,
    min(u.created_at) AS oldest_created_at
  FROM doc_yjs_updates u
  GROUP BY u.workspace_id, u.document_id
  HAVING count(*) >= GREATEST(1, min_updates)
      OR COALESCE(sum(octet_length(u.update_blob)), 0) >= GREATEST(1, min_bytes)
  ORDER BY count(*) DESC, COALESCE(sum(octet_length(u.update_blob)), 0) DESC
  LIMIT 100;
  PERFORM set_config('app.compaction_meta_scan', '', true);
END;
$$;

CREATE OR REPLACE FUNCTION get_doc_compaction_lag_stats()
RETURNS TABLE(
  pending_docs BIGINT,
  total_pending_updates BIGINT,
  total_pending_bytes BIGINT,
  max_doc_pending_updates BIGINT,
  max_doc_pending_bytes BIGINT,
  oldest_pending_age_sec DOUBLE PRECISION
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
BEGIN
  PERFORM set_config('app.compaction_meta_scan', '1', true);
  RETURN QUERY
  WITH per_doc AS (
    SELECT
      u.workspace_id,
      u.document_id,
      count(*)::bigint AS cnt,
      COALESCE(sum(octet_length(u.update_blob)), 0)::bigint AS bytes,
      min(u.created_at) AS oldest_at
    FROM doc_yjs_updates u
    GROUP BY u.workspace_id, u.document_id
  )
  SELECT
    count(*)::bigint AS pending_docs,
    COALESCE(sum(cnt), 0)::bigint AS total_pending_updates,
    COALESCE(sum(bytes), 0)::bigint AS total_pending_bytes,
    COALESCE(max(cnt), 0)::bigint AS max_doc_pending_updates,
    COALESCE(max(bytes), 0)::bigint AS max_doc_pending_bytes,
    COALESCE(EXTRACT(EPOCH FROM (now() - min(oldest_at))), 0)::double precision AS oldest_pending_age_sec
  FROM per_doc;
  PERFORM set_config('app.compaction_meta_scan', '', true);
END;
$$;

REVOKE ALL ON FUNCTION list_compaction_candidate_docs(INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_compaction_candidate_docs(INTEGER) TO worker_system_user;

REVOKE ALL ON FUNCTION list_compaction_candidate_docs_v2(INTEGER, BIGINT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_compaction_candidate_docs_v2(INTEGER, BIGINT) TO worker_system_user;

REVOKE ALL ON FUNCTION get_doc_compaction_lag_stats() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION get_doc_compaction_lag_stats() TO worker_system_user;
