-- Migration 0003: Khoá chặt quyền thực thi và chủ sở hữu hàm ensure_messages_partitions
-- Chủ sở hữu là role không có quyền SUPERUSER / BYPASSRLS (nexushub_schema_owner).

DO $$
DECLARE
  child_part RECORD;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexushub_schema_owner') THEN
    CREATE ROLE nexushub_schema_owner NOLOGIN
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;

  -- Cho phép role chủ sở hữu không phải superuser tạo partition mới trong schema public
  GRANT USAGE, CREATE ON SCHEMA public TO nexushub_schema_owner;

  -- Chuyển quyền sở hữu bảng partitioned messages và các partition hiện có sang nexushub_schema_owner
  -- để SECURITY DEFINER ensure_messages_partitions chạy được mà không cần SUPERUSER
  EXECUTE 'ALTER TABLE public.messages OWNER TO nexushub_schema_owner';
  FOR child_part IN
    SELECT c.relname
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    JOIN pg_class p ON p.oid = i.inhparent
    JOIN pg_namespace n ON n.oid = p.relnamespace
    WHERE n.nspname = 'public' AND p.relname = 'messages'
  LOOP
    EXECUTE format('ALTER TABLE public.%I OWNER TO nexushub_schema_owner', child_part.relname);
  END LOOP;
END
$$;

ALTER FUNCTION public.ensure_messages_partitions(INT) OWNER TO nexushub_schema_owner;

REVOKE ALL ON FUNCTION public.ensure_messages_partitions(INT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.ensure_messages_partitions(INT) FROM app_rls_user;
GRANT EXECUTE ON FUNCTION public.ensure_messages_partitions(INT) TO worker_system_user;
