-- Migration 0010 (Chạy dưới nexushub_schema_owner, NOSUPERUSER):
-- TTL 30 ngày cho message_idempotency_keys: chỉ mục theo created_at + hàm dọn theo lô SECURITY DEFINER.

CREATE INDEX IF NOT EXISTS idx_msg_idempotency_created_at
  ON public.message_idempotency_keys (created_at);

ALTER TABLE public.message_idempotency_keys OWNER TO nexushub_schema_owner;

DROP POLICY IF EXISTS cleanup_select_owner ON public.message_idempotency_keys;
CREATE POLICY cleanup_select_owner ON public.message_idempotency_keys
  FOR SELECT TO nexushub_schema_owner
  USING (created_at < now() - interval '1 day');

DROP POLICY IF EXISTS cleanup_delete_owner ON public.message_idempotency_keys;
CREATE POLICY cleanup_delete_owner ON public.message_idempotency_keys
  FOR DELETE TO nexushub_schema_owner
  USING (created_at < now() - interval '1 day');

CREATE OR REPLACE FUNCTION public.cleanup_expired_idempotency_keys(
  retention_days INT DEFAULT 30,
  batch_size INT DEFAULT 5000
)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  deleted_count INT;
BEGIN
  IF retention_days < 1 THEN
    RAISE EXCEPTION 'retention_days must be >= 1';
  END IF;
  IF batch_size < 1 OR batch_size > 50000 THEN
    RAISE EXCEPTION 'batch_size must be between 1 and 50000';
  END IF;

  WITH doomed AS (
    SELECT ctid
    FROM public.message_idempotency_keys
    WHERE created_at < now() - make_interval(days => retention_days)
    ORDER BY created_at ASC
    LIMIT batch_size
  )
  DELETE FROM public.message_idempotency_keys m
  USING doomed d
  WHERE m.ctid = d.ctid;

  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count;
END
$$;

ALTER FUNCTION public.cleanup_expired_idempotency_keys(INT, INT) OWNER TO nexushub_schema_owner;

REVOKE ALL ON FUNCTION public.cleanup_expired_idempotency_keys(INT, INT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cleanup_expired_idempotency_keys(INT, INT) FROM app_rls_user;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_idempotency_keys(INT, INT) TO worker_system_user;
