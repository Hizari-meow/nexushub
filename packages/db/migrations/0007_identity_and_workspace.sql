-- Migration 0007 (Chạy dưới nexushub_schema_owner, NOSUPERUSER):
-- Hệ thống bảng Identity & Workspace (ADR-0007, SRS FR-AUTH-01..06, data-model.md §3.1)

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY,
  email TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISABLED')),
  failed_login_attempts INT NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower ON users (lower(email));

CREATE TABLE IF NOT EXISTS auth_identities (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('local', 'google', 'oidc')),
  provider_subject TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_subject)
);

CREATE TABLE IF NOT EXISTS workspace_memberships (
  id UUID PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('OWNER', 'ADMIN', 'MEMBER', 'GUEST')),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISABLED')),
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_ws_memberships_ws_status_role
  ON workspace_memberships (workspace_id, status, role);
CREATE INDEX IF NOT EXISTS idx_ws_memberships_user
  ON workspace_memberships (user_id, status);

CREATE TABLE IF NOT EXISTS workspace_invites (
  id UUID PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  email TEXT,
  role TEXT NOT NULL CHECK (role IN ('ADMIN', 'MEMBER', 'GUEST')),
  scoped_resource_grants JSONB NOT NULL DEFAULT '{"channelIds":[],"docIds":[],"wikiSpaceIds":[]}'::jsonb,
  token_hash TEXT NOT NULL UNIQUE,
  created_by UUID NOT NULL REFERENCES users(id),
  expires_at TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ,
  accepted_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ws_invites_ws_email
  ON workspace_invites (workspace_id, email);

CREATE TABLE IF NOT EXISTS refresh_sessions (
  id UUID PRIMARY KEY,
  workspace_id UUID REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_family_id UUID NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  replaced_by_session_id UUID,
  revoked_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_refresh_sessions_family ON refresh_sessions (token_family_id);
CREATE INDEX IF NOT EXISTS idx_refresh_sessions_user_revoked ON refresh_sessions (user_id, revoked_at);

CREATE TABLE IF NOT EXISTS guest_resource_grants (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  resource_type TEXT NOT NULL CHECK (resource_type IN ('CHANNEL', 'DOC', 'WIKI_SPACE')),
  resource_id UUID NOT NULL,
  granted_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id, resource_type, resource_id)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID REFERENCES workspaces(id) ON DELETE CASCADE,
  actor_user_id UUID,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  ip_address TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_ws_created ON audit_logs (workspace_id, created_at DESC);

-- Bật ENABLE + FORCE ROW LEVEL SECURITY trên 100% bảng mới có workspace_id
ALTER TABLE workspace_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_memberships FORCE ROW LEVEL SECURITY;

ALTER TABLE workspace_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_invites FORCE ROW LEVEL SECURITY;

ALTER TABLE refresh_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE refresh_sessions FORCE ROW LEVEL SECURITY;

ALTER TABLE guest_resource_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE guest_resource_grants FORCE ROW LEVEL SECURITY;

ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs FORCE ROW LEVEL SECURITY;

-- Policies cô lập tenant cho app_rls_user (bắt buộc qua withTenantTx / SET LOCAL app.workspace_id)
DROP POLICY IF EXISTS tenant_isolation_app ON workspace_memberships;
CREATE POLICY tenant_isolation_app ON workspace_memberships
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_app ON workspace_invites;
CREATE POLICY tenant_isolation_app ON workspace_invites
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_app ON refresh_sessions;
CREATE POLICY tenant_isolation_app ON refresh_sessions
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_app ON guest_resource_grants;
CREATE POLICY tenant_isolation_app ON guest_resource_grants
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_app ON audit_logs;
CREATE POLICY tenant_isolation_app ON audit_logs
  FOR ALL TO app_rls_user
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- Phân quyền rõ ràng cho app_rls_user (audit_logs chỉ SELECT + INSERT bất biến, không UPDATE/DELETE)
GRANT SELECT, INSERT, UPDATE, DELETE ON workspace_memberships, workspace_invites, refresh_sessions, guest_resource_grants TO app_rls_user;
GRANT SELECT, INSERT ON audit_logs TO app_rls_user;
GRANT USAGE, SELECT ON SEQUENCE audit_logs_id_seq TO app_rls_user;
-- app_rls_user cần đọc thông tin hiển thị thành viên trong workspace đã chọn (không cho sửa bảng users toàn cục)
GRANT SELECT ON users TO app_rls_user;

-- Phân quyền tối thiểu cho auth_lookup_user (chỉ dùng cho Pre-auth, Refresh Rotation & Audit Pre-auth)
GRANT USAGE ON SCHEMA public TO auth_lookup_user;
GRANT SELECT, INSERT ON users TO auth_lookup_user;
GRANT UPDATE (failed_login_attempts, locked_until, status) ON users TO auth_lookup_user;
GRANT SELECT, INSERT ON auth_identities TO auth_lookup_user;
GRANT SELECT ON workspaces TO auth_lookup_user;
GRANT SELECT ON workspace_memberships TO auth_lookup_user;
GRANT SELECT ON workspace_invites TO auth_lookup_user;
GRANT SELECT, INSERT ON refresh_sessions TO auth_lookup_user;
GRANT UPDATE (revoked_at, replaced_by_session_id) ON refresh_sessions TO auth_lookup_user;
GRANT INSERT ON audit_logs TO auth_lookup_user;
GRANT USAGE, SELECT ON SEQUENCE audit_logs_id_seq TO auth_lookup_user;

-- Policies hẹp cho auth_lookup_user trên các bảng có FORCE RLS
DROP POLICY IF EXISTS auth_lookup_memberships_select ON workspace_memberships;
CREATE POLICY auth_lookup_memberships_select ON workspace_memberships
  FOR SELECT TO auth_lookup_user
  USING (true);

DROP POLICY IF EXISTS auth_lookup_invites_select ON workspace_invites;
CREATE POLICY auth_lookup_invites_select ON workspace_invites
  FOR SELECT TO auth_lookup_user
  USING (accepted_at IS NULL AND expires_at > now());

DROP POLICY IF EXISTS auth_lookup_sessions_select ON refresh_sessions;
CREATE POLICY auth_lookup_sessions_select ON refresh_sessions
  FOR SELECT TO auth_lookup_user
  USING (true);

DROP POLICY IF EXISTS auth_lookup_sessions_insert ON refresh_sessions;
CREATE POLICY auth_lookup_sessions_insert ON refresh_sessions
  FOR INSERT TO auth_lookup_user
  WITH CHECK (true);

DROP POLICY IF EXISTS auth_lookup_sessions_update ON refresh_sessions;
CREATE POLICY auth_lookup_sessions_update ON refresh_sessions
  FOR UPDATE TO auth_lookup_user
  USING (revoked_at IS NULL)
  WITH CHECK (revoked_at IS NOT NULL);

DROP POLICY IF EXISTS auth_lookup_audit_insert ON audit_logs;
CREATE POLICY auth_lookup_audit_insert ON audit_logs
  FOR INSERT TO auth_lookup_user
  WITH CHECK (true);
