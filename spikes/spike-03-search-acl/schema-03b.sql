CREATE EXTENSION IF NOT EXISTS unaccent;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Hàm IMMUTABLE chỉ dùng unaccent mặc định của PostgreSQL (để kiểm chứng đ/Đ)
CREATE OR REPLACE FUNCTION builtin_unaccent_imm(input text)
RETURNS text
LANGUAGE sql
IMMUTABLE PARALLEL SAFE STRICT
AS $$
  SELECT lower(public.unaccent('public.unaccent'::regdictionary, input));
$$;

-- Hàm IMMUTABLE chuẩn hoá đầy đủ tiếng Việt cho PostgreSQL (đ/Đ -> d + unaccent)
CREATE OR REPLACE FUNCTION vn_fold(input text)
RETURNS text
LANGUAGE sql
IMMUTABLE PARALLEL SAFE STRICT
AS $$
  SELECT lower(
    public.unaccent(
      'public.unaccent'::regdictionary,
      replace(replace(input, 'đ', 'd'), 'Đ', 'd')
    )
  );
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'spike_app_rls') THEN
    CREATE ROLE spike_app_rls LOGIN PASSWORD 'spike_rls_pass' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

DROP TABLE IF EXISTS search_corpus CASCADE;
DROP TABLE IF EXISTS doc_grants CASCADE;
DROP TABLE IF EXISTS wiki_space_grants CASCADE;
DROP TABLE IF EXISTS wiki_spaces CASCADE;
DROP TABLE IF EXISTS channel_members CASCADE;
DROP TABLE IF EXISTS channels CASCADE;
DROP TABLE IF EXISTS workspace_memberships CASCADE;

CREATE TABLE workspace_memberships (
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL, -- 'OWNER' | 'ADMIN' | 'MEMBER' | 'GUEST'
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE channels (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  visibility TEXT NOT NULL -- 'PUBLIC' | 'PRIVATE'
);

CREATE TABLE channel_members (
  workspace_id TEXT NOT NULL,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  PRIMARY KEY (workspace_id, channel_id, user_id)
);
CREATE INDEX idx_channel_members_user ON channel_members (workspace_id, user_id, channel_id);

CREATE TABLE wiki_spaces (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  visibility TEXT NOT NULL -- 'WORKSPACE' | 'RESTRICTED'
);

CREATE TABLE wiki_space_grants (
  workspace_id TEXT NOT NULL,
  space_id TEXT NOT NULL REFERENCES wiki_spaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  PRIMARY KEY (workspace_id, space_id, user_id)
);
CREATE INDEX idx_wiki_space_grants_user ON wiki_space_grants (workspace_id, user_id, space_id);

CREATE TABLE doc_grants (
  workspace_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  PRIMARY KEY (workspace_id, doc_id, user_id)
);
CREATE INDEX idx_doc_grants_user ON doc_grants (workspace_id, user_id, doc_id);

CREATE TABLE search_corpus (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  kind TEXT NOT NULL, -- 'MESSAGE' | 'WIKI_PAGE' | 'DOC'
  channel_id TEXT NULL,
  space_id TEXT NULL,
  doc_visibility TEXT NULL, -- 'WORKSPACE' | 'RESTRICTED' (for DOC)
  is_archived BOOLEAN NOT NULL DEFAULT FALSE,
  deleted_at TIMESTAMPTZ NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  folded_text TEXT GENERATED ALWAYS AS (vn_fold(title || ' ' || content)) STORED,
  tsv_vn TSVECTOR GENERATED ALWAYS AS (to_tsvector('simple', vn_fold(title || ' ' || content))) STORED
);

CREATE INDEX idx_search_corpus_ws_active ON search_corpus (workspace_id, is_archived) WHERE deleted_at IS NULL;

-- Bật ENABLE + FORCE ROW LEVEL SECURITY trên MỌI bảng có workspace_id
ALTER TABLE workspace_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_wm ON workspace_memberships
  USING (workspace_id = current_setting('app.workspace_id', true));

ALTER TABLE channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE channels FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_ch ON channels
  USING (workspace_id = current_setting('app.workspace_id', true));

ALTER TABLE channel_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_members FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_cm ON channel_members
  USING (workspace_id = current_setting('app.workspace_id', true));

ALTER TABLE wiki_spaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE wiki_spaces FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_ws ON wiki_spaces
  USING (workspace_id = current_setting('app.workspace_id', true));

ALTER TABLE wiki_space_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE wiki_space_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_wsg ON wiki_space_grants
  USING (workspace_id = current_setting('app.workspace_id', true));

ALTER TABLE doc_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE doc_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_dg ON doc_grants
  USING (workspace_id = current_setting('app.workspace_id', true));

ALTER TABLE search_corpus ENABLE ROW LEVEL SECURITY;
ALTER TABLE search_corpus FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_sc ON search_corpus
  USING (workspace_id = current_setting('app.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('app.workspace_id', true));

GRANT USAGE ON SCHEMA public TO spike_app_rls;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO spike_app_rls;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO spike_app_rls;
