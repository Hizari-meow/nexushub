-- Migration 0008 (Chạy dưới nexushub_schema_owner, NOSUPERUSER):
-- Siết GRANT theo từng cột cho auth_lookup_user: KHÔNG cho phép SELECT password_hash trực tiếp từ bảng users.

REVOKE ALL ON users, auth_identities, workspaces, workspace_memberships, workspace_invites, refresh_sessions
  FROM auth_lookup_user;

-- Chỉ cấp quyền đọc đúng các cột danh tính/trạng thái cần thiết (TUYỆT ĐỐI không cấp SELECT trên password_hash)
GRANT SELECT (id, email, display_name, status, failed_login_attempts) ON users TO auth_lookup_user;
GRANT INSERT (id, email, password_hash, display_name) ON users TO auth_lookup_user;
GRANT UPDATE (failed_login_attempts, status) ON users TO auth_lookup_user;

GRANT SELECT (id, user_id, provider, provider_subject), INSERT (id, user_id, provider, provider_subject)
  ON auth_identities TO auth_lookup_user;

GRANT SELECT (id, slug, name, created_at) ON workspaces TO auth_lookup_user;
GRANT SELECT (id, workspace_id, user_id, role, status) ON workspace_memberships TO auth_lookup_user;
GRANT SELECT (id, workspace_id, token_hash, accepted_at, expires_at) ON workspace_invites TO auth_lookup_user;

GRANT SELECT (id, workspace_id, user_id, token_family_id, token_hash, revoked_at, expires_at),
      INSERT (id, workspace_id, user_id, token_family_id, token_hash, expires_at),
      UPDATE (revoked_at, replaced_by_session_id)
  ON refresh_sessions TO auth_lookup_user;

-- Hàm xác thực tra cứu duy nhất 1 người dùng theo email (SECURITY DEFINER do nexushub_schema_owner sở hữu, không liệt kê được password_hash của user khác)
CREATE OR REPLACE FUNCTION public.auth_verify_user_lookup(p_email TEXT)
RETURNS TABLE(
  id UUID,
  email TEXT,
  password_hash TEXT,
  display_name TEXT,
  status TEXT,
  failed_login_attempts INT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_email IS NULL OR length(trim(p_email)) = 0 THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT u.id, u.email, u.password_hash, u.display_name, u.status, u.failed_login_attempts
  FROM public.users u
  WHERE lower(u.email) = lower(trim(p_email))
  LIMIT 1;
END;
$$;

REVOKE ALL ON FUNCTION public.auth_verify_user_lookup(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_verify_user_lookup(TEXT) TO auth_lookup_user;
