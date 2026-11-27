-- Migration 0004: Đảm bảo app_rls_user (và PUBLIC, worker_system_user) KHÔNG có quyền trực tiếp
-- trên bất kỳ bảng partition con nào của messages (cả hiện tại lẫn mới tạo qua ensure_messages_partitions).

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
    -- Khoá chặt quyền truy cập trực tiếp vào bảng con; mọi truy vấn phải đi qua bảng cha messages (đang bật FORCE RLS)
    EXECUTE format(
      'REVOKE ALL ON TABLE public.%I FROM PUBLIC, app_rls_user, worker_system_user',
      part_name
    );
    created_parts := array_append(created_parts, part_name);
  END LOOP;

  RETURN created_parts;
END;
$$;

ALTER FUNCTION public.ensure_messages_partitions(INT) OWNER TO nexushub_schema_owner;
REVOKE ALL ON FUNCTION public.ensure_messages_partitions(INT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.ensure_messages_partitions(INT) FROM app_rls_user;
GRANT EXECUTE ON FUNCTION public.ensure_messages_partitions(INT) TO worker_system_user;

-- Thu hồi mọi quyền trực tiếp trên tất cả các partition con đã tồn tại của public.messages
DO $$
DECLARE
  child_part RECORD;
BEGIN
  FOR child_part IN
    SELECT c.relname
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    JOIN pg_class p ON p.oid = i.inhparent
    JOIN pg_namespace n ON n.oid = p.relnamespace
    WHERE n.nspname = 'public' AND p.relname = 'messages'
  LOOP
    EXECUTE format(
      'REVOKE ALL ON TABLE public.%I FROM PUBLIC, app_rls_user, worker_system_user',
      child_part.relname
    );
  END LOOP;
END
$$;
