-- Migration 0005: Chuẩn hoá quy ước chạy migration dưới role không phải superuser (nexushub_schema_owner).
-- Sau bước bootstrap 0001..0005, mọi migration nghiệp vụ tiếp theo (0006+) phải chạy bằng nexushub_schema_owner.

ALTER ROLE nexushub_schema_owner LOGIN PASSWORD 'nexushub_schema_dev_pass';

GRANT USAGE, CREATE ON SCHEMA public TO nexushub_schema_owner;

ALTER TABLE IF EXISTS public.schema_migrations OWNER TO nexushub_schema_owner;
ALTER TABLE IF EXISTS public.workspaces OWNER TO nexushub_schema_owner;
ALTER TABLE IF EXISTS public.channels OWNER TO nexushub_schema_owner;
ALTER TABLE IF EXISTS public.channel_sequences OWNER TO nexushub_schema_owner;
ALTER TABLE IF EXISTS public.channel_members OWNER TO nexushub_schema_owner;
ALTER TABLE IF EXISTS public.outbox_events OWNER TO nexushub_schema_owner;
ALTER SEQUENCE IF EXISTS public.outbox_events_id_seq OWNER TO nexushub_schema_owner;
