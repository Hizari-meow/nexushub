-- Migration 0020 (GĐ5 Tìm kiếm Toàn cục — chạy dưới nexushub_schema_owner, NOSUPERUSER NOBYPASSRLS):
-- 1) Bảng outbox mỏng `search_outbox_events` (có phiên bản tăng đơn điệu + available_at hỗ trợ debounce Yjs)
--    và bảng trạng thái phiên bản/tombstone `search_index_state` (xoá luôn thắng, chống hồi sinh do sự kiện lệch thứ tự).
-- 2) Bật ENABLE + FORCE ROW LEVEL SECURITY trên cả 2 bảng mới; khoá chặt quyền trực tiếp trên các partition con của `messages`.
-- 3) Cấp quyền đọc cột tối thiểu (không đọc password_hash, không ghi bảng nghiệp vụ) cho `search_indexer_user`.
-- 4) Trigger tự động ghi nhận sự kiện mỏng vào `search_outbox_events` mà không làm tăng số câu SQL từ phía API (`sendMessage` giữ nguyên 6 SQL).

CREATE SEQUENCE IF NOT EXISTS public.search_entity_version_seq AS BIGINT START WITH 1 INCREMENT BY 1;
GRANT USAGE, SELECT ON SEQUENCE public.search_entity_version_seq TO app_rls_user, worker_system_user, auth_lookup_user, search_indexer_user;

CREATE TABLE IF NOT EXISTS public.search_outbox_events (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('MESSAGE', 'WIKI_PAGE', 'DOC', 'CHANNEL', 'MEMBER')),
  entity_id UUID NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('UPSERT', 'DELETE')),
  entity_version BIGINT NOT NULL,
  available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DONE', 'DLQ')),
  retry_count INT NOT NULL DEFAULT 0,
  processed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_search_outbox_pending
  ON public.search_outbox_events (available_at ASC, id ASC)
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_search_outbox_coalesce
  ON public.search_outbox_events (workspace_id, entity_type, entity_id)
  WHERE status = 'PENDING' AND op = 'UPSERT';

CREATE TABLE IF NOT EXISTS public.search_index_state (
  workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  doc_key TEXT NOT NULL,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('MESSAGE', 'WIKI_PAGE', 'DOC', 'CHANNEL', 'MEMBER')),
  entity_id UUID NOT NULL,
  last_version BIGINT NOT NULL DEFAULT 0,
  is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, doc_key)
);

-- Bắt buộc ENABLE + FORCE ROW LEVEL SECURITY (CI-RLS-CHECK)
ALTER TABLE public.search_outbox_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.search_outbox_events FORCE ROW LEVEL SECURITY;

ALTER TABLE public.search_index_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.search_index_state FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_app ON public.search_outbox_events;
CREATE POLICY tenant_isolation_app ON public.search_outbox_events
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_app ON public.search_index_state;
CREATE POLICY tenant_isolation_app ON public.search_index_state
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

GRANT SELECT, INSERT ON public.search_outbox_events TO app_rls_user;
GRANT USAGE, SELECT ON SEQUENCE public.search_outbox_events_id_seq TO app_rls_user;
GRANT SELECT ON public.search_index_state TO app_rls_user;

-- Cho phép hàm trigger SECURITY DEFINER (sở hữu bởi nexushub_schema_owner) chèn vào search_outbox_events
-- và tra cứu metadata tối thiểu trên các bảng FORCE RLS chỉ trong phạm vi thân hàm trigger (`app.search_trigger_active = '1'`)
DROP POLICY IF EXISTS schema_owner_search_trigger_rw ON public.search_outbox_events;
CREATE POLICY schema_owner_search_trigger_rw ON public.search_outbox_events
  FOR ALL TO nexushub_schema_owner
  USING (current_setting('app.search_trigger_active', true) = '1')
  WITH CHECK (current_setting('app.search_trigger_active', true) = '1');

DROP POLICY IF EXISTS schema_owner_search_trigger_select ON public.documents;
CREATE POLICY schema_owner_search_trigger_select ON public.documents
  FOR SELECT TO nexushub_schema_owner
  USING (current_setting('app.search_trigger_active', true) = '1');

DROP POLICY IF EXISTS schema_owner_search_trigger_select ON public.wiki_pages;
CREATE POLICY schema_owner_search_trigger_select ON public.wiki_pages
  FOR SELECT TO nexushub_schema_owner
  USING (current_setting('app.search_trigger_active', true) = '1');

DROP POLICY IF EXISTS schema_owner_search_trigger_select ON public.messages;
CREATE POLICY schema_owner_search_trigger_select ON public.messages
  FOR SELECT TO nexushub_schema_owner
  USING (current_setting('app.search_trigger_active', true) = '1');

DROP POLICY IF EXISTS schema_owner_search_trigger_select ON public.workspace_memberships;
CREATE POLICY schema_owner_search_trigger_select ON public.workspace_memberships
  FOR SELECT TO nexushub_schema_owner
  USING (current_setting('app.search_trigger_active', true) = '1');

-- Cập nhật ensure_messages_partitions để đảm bảo cả search_indexer_user cũng có 0 quyền trực tiếp trên partition con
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
    EXECUTE format(
      'REVOKE ALL ON TABLE public.%I FROM PUBLIC, app_rls_user, worker_system_user, search_indexer_user',
      part_name
    );
    created_parts := array_append(created_parts, part_name);
  END LOOP;

  RETURN created_parts;
END;
$$;

REVOKE ALL ON FUNCTION public.ensure_messages_partitions(INT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.ensure_messages_partitions(INT) FROM app_rls_user;
REVOKE ALL ON FUNCTION public.ensure_messages_partitions(INT) FROM search_indexer_user;
GRANT EXECUTE ON FUNCTION public.ensure_messages_partitions(INT) TO worker_system_user;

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
      'REVOKE ALL ON TABLE public.%I FROM PUBLIC, app_rls_user, worker_system_user, search_indexer_user',
      child_part.relname
    );
  END LOOP;
END
$$;

-- =============================================================================
-- QUYỀN TỐI THIỂU CHO `search_indexer_user` (NOBYPASSRLS, CHỈ ĐỌC CỘT CẦN THIẾT)
-- =============================================================================
GRANT USAGE ON SCHEMA public TO search_indexer_user;

-- Tuyệt đối KHÔNG cấp SELECT trên users.password_hash!
GRANT SELECT (id, slug, name) ON public.workspaces TO search_indexer_user;
GRANT SELECT (id, email, display_name, status) ON public.users TO search_indexer_user;
GRANT SELECT (id, workspace_id, user_id, role, status, joined_at) ON public.workspace_memberships TO search_indexer_user;
GRANT SELECT (id, workspace_id, type, name, created_at) ON public.channels TO search_indexer_user;
GRANT SELECT (id, workspace_id, channel_id, seq, sender_id, content, deleted_at, edited_at, created_at) ON public.messages TO search_indexer_user;
GRANT SELECT (id, workspace_id, title, type, owner_id, acl_mode, default_role, deleted_at, created_at, updated_at) ON public.documents TO search_indexer_user;
GRANT SELECT (id, workspace_id, document_id, snapshot_version, state_blob, plain_text_extract) ON public.doc_snapshots TO search_indexer_user;
GRANT SELECT (id, workspace_id, document_id, update_blob) ON public.doc_yjs_updates TO search_indexer_user;
GRANT SELECT (id, workspace_id, slug, name, acl_mode) ON public.wiki_spaces TO search_indexer_user;
GRANT SELECT (document_id, workspace_id, space_id, status, archived_at, updated_at) ON public.wiki_pages TO search_indexer_user;

-- Policies cô lập tenant bắt buộc `SET LOCAL app.workspace_id` đối với search_indexer_user trên toàn bộ bảng nguồn
DROP POLICY IF EXISTS search_indexer_select ON public.workspace_memberships;
CREATE POLICY search_indexer_select ON public.workspace_memberships
  FOR SELECT TO search_indexer_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS search_indexer_select ON public.channels;
CREATE POLICY search_indexer_select ON public.channels
  FOR SELECT TO search_indexer_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS search_indexer_select ON public.messages;
CREATE POLICY search_indexer_select ON public.messages
  FOR SELECT TO search_indexer_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS search_indexer_select ON public.documents;
CREATE POLICY search_indexer_select ON public.documents
  FOR SELECT TO search_indexer_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS search_indexer_select ON public.doc_snapshots;
CREATE POLICY search_indexer_select ON public.doc_snapshots
  FOR SELECT TO search_indexer_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS search_indexer_select ON public.doc_yjs_updates;
CREATE POLICY search_indexer_select ON public.doc_yjs_updates
  FOR SELECT TO search_indexer_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS search_indexer_select ON public.wiki_spaces;
CREATE POLICY search_indexer_select ON public.wiki_spaces
  FOR SELECT TO search_indexer_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS search_indexer_select ON public.wiki_pages;
CREATE POLICY search_indexer_select ON public.wiki_pages
  FOR SELECT TO search_indexer_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- Quyền hẹp trên `search_outbox_events` (chỉ đọc dòng PENDING và UPDATE 4 cột trạng thái) & `search_index_state`
GRANT SELECT ON public.search_outbox_events TO search_indexer_user;
GRANT UPDATE (status, retry_count, available_at, processed_at) ON public.search_outbox_events TO search_indexer_user;

DROP POLICY IF EXISTS search_indexer_outbox_select ON public.search_outbox_events;
CREATE POLICY search_indexer_outbox_select ON public.search_outbox_events
  FOR SELECT TO search_indexer_user
  USING (
    status = 'PENDING'
    OR (status = 'DONE' AND processed_at >= now() - interval '1 minute')
    OR status = 'DLQ'
  );

DROP POLICY IF EXISTS search_indexer_outbox_update ON public.search_outbox_events;
CREATE POLICY search_indexer_outbox_update ON public.search_outbox_events
  FOR UPDATE TO search_indexer_user
  USING (status = 'PENDING')
  WITH CHECK (status IN ('PENDING', 'DONE', 'DLQ'));

GRANT SELECT, INSERT, UPDATE ON public.search_index_state TO search_indexer_user;
DROP POLICY IF EXISTS search_indexer_state_rw ON public.search_index_state;
CREATE POLICY search_indexer_state_rw ON public.search_index_state
  FOR ALL TO search_indexer_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- =============================================================================
-- HÀM & TRIGGER GHI SỰ KIỆN MỎNG VÀO `search_outbox_events`
-- =============================================================================
CREATE OR REPLACE FUNCTION public.enqueue_search_outbox_item(
  p_workspace_id UUID,
  p_entity_type TEXT,
  p_entity_id UUID,
  p_op TEXT,
  p_debounce_ms INT DEFAULT 0
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_prev_flag TEXT;
  v_ver BIGINT;
  v_avail TIMESTAMPTZ;
  v_updated INT := 0;
BEGIN
  v_prev_flag := COALESCE(current_setting('app.search_trigger_active', true), '');
  PERFORM set_config('app.search_trigger_active', '1', true);

  v_ver := nextval('public.search_entity_version_seq');
  v_avail := CASE WHEN p_debounce_ms > 0
    THEN now() + (p_debounce_ms::text || ' milliseconds')::interval
    ELSE now()
  END;

  IF p_op = 'UPSERT' AND p_debounce_ms > 0 THEN
    UPDATE public.search_outbox_events
    SET entity_version = v_ver,
        available_at = v_avail
    WHERE workspace_id = p_workspace_id
      AND entity_type = p_entity_type
      AND entity_id = p_entity_id
      AND status = 'PENDING'
      AND op = 'UPSERT';
    GET DIAGNOSTICS v_updated = ROW_COUNT;
  END IF;

  IF v_updated = 0 THEN
    INSERT INTO public.search_outbox_events (
      workspace_id,
      entity_type,
      entity_id,
      op,
      entity_version,
      available_at
    ) VALUES (
      p_workspace_id,
      p_entity_type,
      p_entity_id,
      p_op,
      v_ver,
      v_avail
    );
  END IF;

  PERFORM set_config('app.search_trigger_active', v_prev_flag, true);
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_search_outbox_item(UUID, TEXT, UUID, TEXT, INT) FROM PUBLIC;

-- 1) Trigger trên `messages` (ADR-0012: tin xoá mềm đặt deleted_at IS NOT NULL -> phát sự kiện DELETE ngay)
CREATE OR REPLACE FUNCTION public.trg_search_messages_fn()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.enqueue_search_outbox_item(OLD.workspace_id, 'MESSAGE', OLD.id, 'DELETE', 0);
    RETURN OLD;
  END IF;

  IF NEW.deleted_at IS NOT NULL THEN
    PERFORM public.enqueue_search_outbox_item(NEW.workspace_id, 'MESSAGE', NEW.id, 'DELETE', 0);
  ELSE
    PERFORM public.enqueue_search_outbox_item(NEW.workspace_id, 'MESSAGE', NEW.id, 'UPSERT', 0);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_search_messages ON public.messages;
CREATE TRIGGER trg_search_messages
  AFTER INSERT OR UPDATE OF content, deleted_at OR DELETE ON public.messages
  FOR EACH ROW EXECUTE FUNCTION public.trg_search_messages_fn();

-- 2) Trigger trên `channels` (khi đổi tên hoặc loại kênh thì đồng bộ lại cả các tin nhắn chưa xoá trong kênh)
CREATE OR REPLACE FUNCTION public.trg_search_channels_fn()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r RECORD;
  v_prev_flag TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.enqueue_search_outbox_item(OLD.workspace_id, 'CHANNEL', OLD.id, 'DELETE', 0);
    RETURN OLD;
  END IF;

  PERFORM public.enqueue_search_outbox_item(NEW.workspace_id, 'CHANNEL', NEW.id, 'UPSERT', 0);

  IF TG_OP = 'UPDATE' AND (OLD.type IS DISTINCT FROM NEW.type OR OLD.name IS DISTINCT FROM NEW.name) THEN
    v_prev_flag := COALESCE(current_setting('app.search_trigger_active', true), '');
    PERFORM set_config('app.search_trigger_active', '1', true);
    FOR r IN
      SELECT m.id
      FROM public.messages m
      WHERE m.workspace_id = NEW.workspace_id AND m.channel_id = NEW.id AND m.deleted_at IS NULL
    LOOP
      PERFORM public.enqueue_search_outbox_item(NEW.workspace_id, 'MESSAGE', r.id, 'UPSERT', 0);
    END LOOP;
    PERFORM set_config('app.search_trigger_active', v_prev_flag, true);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_search_channels ON public.channels;
CREATE TRIGGER trg_search_channels
  AFTER INSERT OR UPDATE OF name, type OR DELETE ON public.channels
  FOR EACH ROW EXECUTE FUNCTION public.trg_search_channels_fn();

-- 3) Trigger trên `documents` (cả STANDALONE DOC và WIKI_PAGE)
CREATE OR REPLACE FUNCTION public.trg_search_documents_fn()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_type TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_type := CASE WHEN OLD.type = 'WIKI_PAGE' THEN 'WIKI_PAGE' ELSE 'DOC' END;
    PERFORM public.enqueue_search_outbox_item(OLD.workspace_id, v_type, OLD.id, 'DELETE', 0);
    RETURN OLD;
  END IF;

  v_type := CASE WHEN NEW.type = 'WIKI_PAGE' THEN 'WIKI_PAGE' ELSE 'DOC' END;
  IF NEW.deleted_at IS NOT NULL THEN
    PERFORM public.enqueue_search_outbox_item(NEW.workspace_id, v_type, NEW.id, 'DELETE', 0);
  ELSE
    PERFORM public.enqueue_search_outbox_item(NEW.workspace_id, v_type, NEW.id, 'UPSERT', 0);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_search_documents ON public.documents;
CREATE TRIGGER trg_search_documents
  AFTER INSERT OR UPDATE OF title, type, owner_id, acl_mode, deleted_at OR DELETE ON public.documents
  FOR EACH ROW EXECUTE FUNCTION public.trg_search_documents_fn();

-- 4) Trigger trên `doc_yjs_updates` & `doc_snapshots` (trích văn bản Yjs có debounce 600ms gộp nhiều nhịp gõ)
CREATE OR REPLACE FUNCTION public.trg_search_doc_yjs_fn()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_doc_type TEXT;
  v_prev_flag TEXT;
BEGIN
  v_prev_flag := COALESCE(current_setting('app.search_trigger_active', true), '');
  PERFORM set_config('app.search_trigger_active', '1', true);
  SELECT d.type INTO v_doc_type
  FROM public.documents d
  WHERE d.workspace_id = NEW.workspace_id AND d.id = NEW.document_id;
  PERFORM set_config('app.search_trigger_active', v_prev_flag, true);

  IF v_doc_type IS NOT NULL THEN
    PERFORM public.enqueue_search_outbox_item(
      NEW.workspace_id,
      CASE WHEN v_doc_type = 'WIKI_PAGE' THEN 'WIKI_PAGE' ELSE 'DOC' END,
      NEW.document_id,
      'UPSERT',
      600
    );
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_search_doc_yjs ON public.doc_yjs_updates;
CREATE TRIGGER trg_search_doc_yjs
  AFTER INSERT ON public.doc_yjs_updates
  FOR EACH ROW EXECUTE FUNCTION public.trg_search_doc_yjs_fn();

DROP TRIGGER IF EXISTS trg_search_doc_snapshots ON public.doc_snapshots;
CREATE TRIGGER trg_search_doc_snapshots
  AFTER INSERT ON public.doc_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.trg_search_doc_yjs_fn();

-- 5) Trigger trên `wiki_pages` (chuyển DRAFT -> PUBLISHED đưa vào index; chuyển ARCHIVED/DRAFT rút khỏi index)
CREATE OR REPLACE FUNCTION public.trg_search_wiki_pages_fn()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.enqueue_search_outbox_item(OLD.workspace_id, 'WIKI_PAGE', OLD.document_id, 'DELETE', 0);
    RETURN OLD;
  END IF;

  PERFORM public.enqueue_search_outbox_item(NEW.workspace_id, 'WIKI_PAGE', NEW.document_id, 'UPSERT', 0);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_search_wiki_pages ON public.wiki_pages;
CREATE TRIGGER trg_search_wiki_pages
  AFTER INSERT OR UPDATE OF status, space_id OR DELETE ON public.wiki_pages
  FOR EACH ROW EXECUTE FUNCTION public.trg_search_wiki_pages_fn();

-- 6) Trigger trên `wiki_spaces` (khi đổi tên hoặc acl_mode WORKSPACE <-> RESTRICTED thì cập nhật lại các trang PUBLISHED thuộc space)
CREATE OR REPLACE FUNCTION public.trg_search_wiki_spaces_fn()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r RECORD;
  v_prev_flag TEXT;
BEGIN
  IF TG_OP = 'UPDATE' AND (OLD.name IS DISTINCT FROM NEW.name OR OLD.acl_mode IS DISTINCT FROM NEW.acl_mode) THEN
    v_prev_flag := COALESCE(current_setting('app.search_trigger_active', true), '');
    PERFORM set_config('app.search_trigger_active', '1', true);
    FOR r IN
      SELECT wp.document_id
      FROM public.wiki_pages wp
      WHERE wp.workspace_id = NEW.workspace_id AND wp.space_id = NEW.id AND wp.status = 'PUBLISHED'
    LOOP
      PERFORM public.enqueue_search_outbox_item(NEW.workspace_id, 'WIKI_PAGE', r.document_id, 'UPSERT', 0);
    END LOOP;
    PERFORM set_config('app.search_trigger_active', v_prev_flag, true);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_search_wiki_spaces ON public.wiki_spaces;
CREATE TRIGGER trg_search_wiki_spaces
  AFTER UPDATE OF name, acl_mode ON public.wiki_spaces
  FOR EACH ROW EXECUTE FUNCTION public.trg_search_wiki_spaces_fn();

-- 7) Trigger trên `workspace_memberships` & `users` (danh bạ thành viên workspace)
CREATE OR REPLACE FUNCTION public.trg_search_memberships_fn()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.enqueue_search_outbox_item(OLD.workspace_id, 'MEMBER', OLD.id, 'DELETE', 0);
    RETURN OLD;
  END IF;

  IF NEW.status <> 'ACTIVE' THEN
    PERFORM public.enqueue_search_outbox_item(NEW.workspace_id, 'MEMBER', NEW.id, 'DELETE', 0);
  ELSE
    PERFORM public.enqueue_search_outbox_item(NEW.workspace_id, 'MEMBER', NEW.id, 'UPSERT', 0);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_search_memberships ON public.workspace_memberships;
CREATE TRIGGER trg_search_memberships
  AFTER INSERT OR UPDATE OF role, status OR DELETE ON public.workspace_memberships
  FOR EACH ROW EXECUTE FUNCTION public.trg_search_memberships_fn();

CREATE OR REPLACE FUNCTION public.trg_search_users_fn()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r RECORD;
  v_prev_flag TEXT;
BEGIN
  IF TG_OP = 'UPDATE' AND (OLD.display_name IS DISTINCT FROM NEW.display_name OR OLD.status IS DISTINCT FROM NEW.status) THEN
    v_prev_flag := COALESCE(current_setting('app.search_trigger_active', true), '');
    PERFORM set_config('app.search_trigger_active', '1', true);
    FOR r IN
      SELECT m.workspace_id, m.id, m.status
      FROM public.workspace_memberships m
      WHERE m.user_id = NEW.id
    LOOP
      IF NEW.status <> 'ACTIVE' OR r.status <> 'ACTIVE' THEN
        PERFORM public.enqueue_search_outbox_item(r.workspace_id, 'MEMBER', r.id, 'DELETE', 0);
      ELSE
        PERFORM public.enqueue_search_outbox_item(r.workspace_id, 'MEMBER', r.id, 'UPSERT', 0);
      END IF;
    END LOOP;
    PERFORM set_config('app.search_trigger_active', v_prev_flag, true);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_search_users ON public.users;
CREATE TRIGGER trg_search_users
  AFTER UPDATE OF display_name, status ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.trg_search_users_fn();
