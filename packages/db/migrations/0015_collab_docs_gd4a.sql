-- GĐ4a: Soạn thảo Cộng tác (TipTap MIT + Yjs CRDT + Safe Compaction + Named Versions + FORCE RLS)

CREATE TABLE IF NOT EXISTS documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'STANDALONE' CHECK (type IN ('STANDALONE', 'WIKI_PAGE')),
  owner_id UUID NOT NULL REFERENCES users(id),
  acl_mode TEXT NOT NULL DEFAULT 'WORKSPACE' CHECK (acl_mode IN ('WORKSPACE', 'RESTRICTED', 'INHERIT_SPACE')),
  default_role TEXT NOT NULL DEFAULT 'EDITOR' CHECK (default_role IN ('EDITOR', 'COMMENTER', 'VIEWER')),
  snapshot_version INTEGER NOT NULL DEFAULT 0,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_documents_ws_type
  ON documents (workspace_id, type, updated_at DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS doc_acls (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('OWNER', 'EDITOR', 'COMMENTER', 'VIEWER')),
  granted_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, document_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_doc_acls_doc
  ON doc_acls (workspace_id, document_id);

-- Không dùng cột seq tự cấp; dùng BIGSERIAL id + pg_advisory_xact_lock + DELETE WHERE id = ANY($mergedIds) (ADR-0004)
CREATE TABLE IF NOT EXISTS doc_yjs_updates (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  update_blob BYTEA NOT NULL,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_doc_yjs_updates_doc
  ON doc_yjs_updates (workspace_id, document_id, id);

CREATE TABLE IF NOT EXISTS doc_snapshots (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  snapshot_version INTEGER NOT NULL,
  merged_update_count INTEGER NOT NULL DEFAULT 0,
  state_blob BYTEA NOT NULL,
  plain_text_extract TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, document_id, snapshot_version)
);

CREATE INDEX IF NOT EXISTS idx_doc_snapshots_latest
  ON doc_snapshots (workspace_id, document_id, snapshot_version DESC);

CREATE TABLE IF NOT EXISTS doc_named_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  state_blob BYTEA NOT NULL,
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_doc_named_versions_doc
  ON doc_named_versions (workspace_id, document_id, created_at DESC);

-- Bật ENABLE + FORCE ROW LEVEL SECURITY trên toàn bộ 5 bảng có workspace_id
ALTER TABLE documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE documents FORCE ROW LEVEL SECURITY;
ALTER TABLE doc_acls ENABLE ROW LEVEL SECURITY;
ALTER TABLE doc_acls FORCE ROW LEVEL SECURITY;
ALTER TABLE doc_yjs_updates ENABLE ROW LEVEL SECURITY;
ALTER TABLE doc_yjs_updates FORCE ROW LEVEL SECURITY;
ALTER TABLE doc_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE doc_snapshots FORCE ROW LEVEL SECURITY;
ALTER TABLE doc_named_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE doc_named_versions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_app ON documents;
CREATE POLICY tenant_isolation_app ON documents
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_app ON doc_acls;
CREATE POLICY tenant_isolation_app ON doc_acls
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_app ON doc_yjs_updates;
CREATE POLICY tenant_isolation_app ON doc_yjs_updates
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_app ON doc_snapshots;
CREATE POLICY tenant_isolation_app ON doc_snapshots
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_app ON doc_named_versions;
CREATE POLICY tenant_isolation_app ON doc_named_versions
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON documents, doc_acls, doc_yjs_updates, doc_snapshots, doc_named_versions TO app_rls_user;
GRANT USAGE, SELECT ON SEQUENCE doc_yjs_updates_id_seq, doc_snapshots_id_seq TO app_rls_user;

-- Policy & GRANT tối thiểu cho worker_system_user chạy Compaction dưới FORCE RLS + SET LOCAL
DROP POLICY IF EXISTS tenant_compactor_worker ON documents;
CREATE POLICY tenant_compactor_worker ON documents
  FOR ALL TO worker_system_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_compactor_worker ON doc_yjs_updates;
CREATE POLICY tenant_compactor_worker ON doc_yjs_updates
  FOR ALL TO worker_system_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_compactor_worker ON doc_snapshots;
CREATE POLICY tenant_compactor_worker ON doc_snapshots
  FOR ALL TO worker_system_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

GRANT SELECT ON documents TO worker_system_user;
GRANT UPDATE (snapshot_version, updated_at) ON documents TO worker_system_user;
GRANT SELECT, DELETE ON doc_yjs_updates TO worker_system_user;
GRANT SELECT, INSERT ON doc_snapshots TO worker_system_user;
GRANT USAGE, SELECT ON SEQUENCE doc_snapshots_id_seq TO worker_system_user;

-- Hàm SECURITY DEFINER hẹp giúp Worker tìm tài liệu cần compaction mà không đọc nội dung across tenants
CREATE OR REPLACE FUNCTION list_compaction_candidate_docs(min_updates INTEGER DEFAULT 20)
RETURNS TABLE(workspace_id UUID, document_id UUID)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT u.workspace_id, u.document_id
  FROM doc_yjs_updates u
  GROUP BY u.workspace_id, u.document_id
  HAVING count(*) >= GREATEST(1, min_updates)
  ORDER BY count(*) DESC
  LIMIT 100;
$$;

REVOKE ALL ON FUNCTION list_compaction_candidate_docs(INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_compaction_candidate_docs(INTEGER) TO worker_system_user;
