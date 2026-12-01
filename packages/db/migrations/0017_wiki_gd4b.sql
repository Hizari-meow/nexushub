-- GĐ4b Wiki (Phạm vi thu hẹp): wiki_spaces, wiki_space_members, wiki_pages, wiki_page_links
-- Tuân thủ: ENABLE + FORCE ROW LEVEL SECURITY, ràng buộc owner active cho PUBLISHED,
-- chống vòng lặp cây cha-con (parent cycle guard), và quyền tối thiểu cho worker_system_user.

CREATE TABLE IF NOT EXISTS wiki_spaces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  acl_mode TEXT NOT NULL DEFAULT 'WORKSPACE' CHECK (acl_mode IN ('WORKSPACE', 'RESTRICTED')),
  verify_interval_days INTEGER NOT NULL DEFAULT 90 CHECK (verify_interval_days BETWEEN 1 AND 3650),
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_wiki_spaces_ws
  ON wiki_spaces (workspace_id, created_at ASC);

CREATE TABLE IF NOT EXISTS wiki_space_members (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  space_id UUID NOT NULL REFERENCES wiki_spaces(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('ADMIN', 'EDITOR', 'VIEWER')),
  granted_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, space_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_wiki_space_members_user
  ON wiki_space_members (workspace_id, user_id);

CREATE TABLE IF NOT EXISTS wiki_pages (
  document_id UUID PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  space_id UUID NOT NULL REFERENCES wiki_spaces(id) ON DELETE CASCADE,
  parent_document_id UUID REFERENCES documents(id) ON DELETE RESTRICT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'PUBLISHED', 'ARCHIVED')),
  published_at TIMESTAMPTZ,
  verified_at TIMESTAMPTZ,
  verified_by UUID REFERENCES users(id),
  verify_due_at TIMESTAMPTZ,
  is_stale BOOLEAN NOT NULL DEFAULT FALSE,
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (parent_document_id IS NULL OR parent_document_id <> document_id),
  CHECK (status <> 'PUBLISHED' OR (published_at IS NOT NULL AND verify_due_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_wiki_pages_tree
  ON wiki_pages (workspace_id, space_id, parent_document_id, sort_order, created_at);

CREATE INDEX IF NOT EXISTS idx_wiki_pages_stale_scan
  ON wiki_pages (verify_due_at, workspace_id, document_id)
  WHERE status = 'PUBLISHED' AND is_stale = FALSE;

CREATE TABLE IF NOT EXISTS wiki_page_links (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  source_document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  target_document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, source_document_id, target_document_id),
  CHECK (source_document_id <> target_document_id)
);

CREATE INDEX IF NOT EXISTS idx_wiki_page_links_target
  ON wiki_page_links (workspace_id, target_document_id);

-- Ràng buộc DB 1: Trang PUBLISHED bắt buộc phải thuộc về owner đang ACTIVE trong workspace,
-- và chống vòng lặp / sai space khi gán parent_document_id.
CREATE OR REPLACE FUNCTION enforce_wiki_page_integrity()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_owner_id UUID;
  v_doc_ws_id UUID;
  v_parent_space_id UUID;
  v_parent_ws_id UUID;
  v_cycle BOOLEAN;
BEGIN
  SELECT d.owner_id, d.workspace_id
    INTO v_owner_id, v_doc_ws_id
  FROM documents d
  WHERE d.id = NEW.document_id;

  IF v_doc_ws_id IS NULL OR v_doc_ws_id <> NEW.workspace_id THEN
    RAISE EXCEPTION 'WIKI_PAGE_WORKSPACE_MISMATCH' USING ERRCODE = '23514';
  END IF;

  IF NEW.status = 'PUBLISHED' THEN
    IF v_owner_id IS NULL OR NOT EXISTS (
      SELECT 1
      FROM workspace_memberships wm
      WHERE wm.workspace_id = NEW.workspace_id
        AND wm.user_id = v_owner_id
        AND wm.status = 'ACTIVE'
    ) THEN
      RAISE EXCEPTION 'PUBLISHED_WIKI_REQUIRES_ACTIVE_OWNER' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.parent_document_id IS NOT NULL THEN
    SELECT wp.space_id, wp.workspace_id
      INTO v_parent_space_id, v_parent_ws_id
    FROM wiki_pages wp
    WHERE wp.document_id = NEW.parent_document_id;

    IF v_parent_ws_id IS NULL OR v_parent_ws_id <> NEW.workspace_id OR v_parent_space_id <> NEW.space_id THEN
      RAISE EXCEPTION 'WIKI_PARENT_SPACE_MISMATCH' USING ERRCODE = '23514';
    END IF;

    WITH RECURSIVE anc AS (
      SELECT wp.parent_document_id AS pid
      FROM wiki_pages wp
      WHERE wp.document_id = NEW.parent_document_id
      UNION ALL
      SELECT wp.parent_document_id
      FROM wiki_pages wp
      JOIN anc ON wp.document_id = anc.pid
      WHERE wp.parent_document_id IS NOT NULL
    )
    SELECT EXISTS(SELECT 1 FROM anc WHERE pid = NEW.document_id) INTO v_cycle;

    IF v_cycle THEN
      RAISE EXCEPTION 'WIKI_PARENT_CYCLE_DETECTED' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_wiki_page_integrity ON wiki_pages;
CREATE TRIGGER trg_wiki_page_integrity
  BEFORE INSERT OR UPDATE OF status, parent_document_id, space_id, workspace_id ON wiki_pages
  FOR EACH ROW
  EXECUTE FUNCTION enforce_wiki_page_integrity();

-- Ràng buộc DB 2: Chuyển owner tài liệu wiki đang PUBLISHED sang user không ACTIVE bị từ chối ở mức DB.
CREATE OR REPLACE FUNCTION enforce_published_wiki_doc_owner()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.type = 'WIKI_PAGE' AND NEW.deleted_at IS NULL THEN
    IF EXISTS (
      SELECT 1 FROM wiki_pages wp
      WHERE wp.document_id = NEW.id AND wp.status = 'PUBLISHED'
    ) AND NOT EXISTS (
      SELECT 1 FROM workspace_memberships wm
      WHERE wm.workspace_id = NEW.workspace_id
        AND wm.user_id = NEW.owner_id
        AND wm.status = 'ACTIVE'
    ) THEN
      RAISE EXCEPTION 'PUBLISHED_WIKI_REQUIRES_ACTIVE_OWNER' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_published_wiki_doc_owner ON documents;
CREATE TRIGGER trg_published_wiki_doc_owner
  BEFORE UPDATE OF owner_id ON documents
  FOR EACH ROW
  EXECUTE FUNCTION enforce_published_wiki_doc_owner();

-- Ràng buộc DB 3: Cấm vô hiệu hoá hoặc xoá thành viên nếu vẫn đang sở hữu trang wiki PUBLISHED.
CREATE OR REPLACE FUNCTION prevent_orphan_published_wiki_owner()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF (TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND NEW.status <> 'ACTIVE')) THEN
    IF EXISTS (
      SELECT 1
      FROM wiki_pages wp
      JOIN documents d ON d.id = wp.document_id
      WHERE wp.workspace_id = OLD.workspace_id
        AND d.workspace_id = OLD.workspace_id
        AND d.owner_id = OLD.user_id
        AND d.deleted_at IS NULL
        AND wp.status = 'PUBLISHED'
    ) THEN
      RAISE EXCEPTION 'CANNOT_REVOKE_OWNER_OF_PUBLISHED_WIKI_PAGES' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_orphan_published_wiki_owner ON workspace_memberships;
CREATE TRIGGER trg_prevent_orphan_published_wiki_owner
  BEFORE UPDATE OF status OR DELETE ON workspace_memberships
  FOR EACH ROW
  EXECUTE FUNCTION prevent_orphan_published_wiki_owner();

-- Bật ENABLE + FORCE ROW LEVEL SECURITY cho cả 4 bảng mới
ALTER TABLE wiki_spaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE wiki_spaces FORCE ROW LEVEL SECURITY;
ALTER TABLE wiki_space_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE wiki_space_members FORCE ROW LEVEL SECURITY;
ALTER TABLE wiki_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE wiki_pages FORCE ROW LEVEL SECURITY;
ALTER TABLE wiki_page_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE wiki_page_links FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_app ON wiki_spaces;
CREATE POLICY tenant_isolation_app ON wiki_spaces
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_app ON wiki_space_members;
CREATE POLICY tenant_isolation_app ON wiki_space_members
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_app ON wiki_pages;
CREATE POLICY tenant_isolation_app ON wiki_pages
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_app ON wiki_page_links;
CREATE POLICY tenant_isolation_app ON wiki_page_links
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON wiki_spaces, wiki_space_members, wiki_pages, wiki_page_links TO app_rls_user;

-- Quyền tối thiểu cho worker_system_user chạy job đánh dấu trang wiki quá hạn xác minh (stale):
-- Chỉ được SELECT 5 cột điều phối & UPDATE (is_stale, updated_at) trên wiki_pages đang PUBLISHED;
-- tuyệt đối không đọc/sửa tiêu đề, nội dung, ACL, DRAFT hay ARCHIVED.
DROP POLICY IF EXISTS worker_stale_select ON wiki_pages;
CREATE POLICY worker_stale_select ON wiki_pages
  FOR SELECT TO worker_system_user
  USING (status = 'PUBLISHED' AND verify_due_at IS NOT NULL);

DROP POLICY IF EXISTS worker_stale_update ON wiki_pages;
CREATE POLICY worker_stale_update ON wiki_pages
  FOR UPDATE TO worker_system_user
  USING (status = 'PUBLISHED' AND is_stale = FALSE AND verify_due_at IS NOT NULL)
  WITH CHECK (status = 'PUBLISHED' AND is_stale = TRUE);

GRANT SELECT (document_id, workspace_id, status, is_stale, verify_due_at) ON wiki_pages TO worker_system_user;
GRANT UPDATE (is_stale, updated_at) ON wiki_pages TO worker_system_user;
