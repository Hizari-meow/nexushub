-- GĐ6 Bước 0.2: Cấm GUEST làm owner trang Wiki ở mức PostgreSQL (cả trigger wiki_pages & documents).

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

  -- Cấm GUEST sở hữu bất kỳ trang wiki nào; trang PUBLISHED bắt buộc có owner ACTIVE không phải GUEST
  IF NEW.status = 'PUBLISHED' THEN
    IF v_owner_id IS NULL OR NOT EXISTS (
      SELECT 1
      FROM workspace_memberships wm
      WHERE wm.workspace_id = NEW.workspace_id
        AND wm.user_id = v_owner_id
        AND wm.status = 'ACTIVE'
        AND wm.role <> 'GUEST'
    ) THEN
      RAISE EXCEPTION 'PUBLISHED_WIKI_REQUIRES_ACTIVE_NON_GUEST_OWNER' USING ERRCODE = '23514';
    END IF;
  ELSIF EXISTS (
    SELECT 1
    FROM workspace_memberships wm
    WHERE wm.workspace_id = NEW.workspace_id
      AND wm.user_id = v_owner_id
      AND wm.role = 'GUEST'
  ) THEN
    RAISE EXCEPTION 'WIKI_OWNER_CANNOT_BE_GUEST' USING ERRCODE = '23514';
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

CREATE OR REPLACE FUNCTION enforce_published_wiki_doc_owner()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.type = 'WIKI_PAGE' AND NEW.deleted_at IS NULL THEN
    IF EXISTS (
      SELECT 1
      FROM workspace_memberships wm
      WHERE wm.workspace_id = NEW.workspace_id
        AND wm.user_id = NEW.owner_id
        AND wm.role = 'GUEST'
    ) THEN
      RAISE EXCEPTION 'WIKI_OWNER_CANNOT_BE_GUEST' USING ERRCODE = '23514';
    END IF;

    IF EXISTS (
      SELECT 1 FROM wiki_pages wp
      WHERE wp.document_id = NEW.id AND wp.status = 'PUBLISHED'
    ) AND NOT EXISTS (
      SELECT 1 FROM workspace_memberships wm
      WHERE wm.workspace_id = NEW.workspace_id
        AND wm.user_id = NEW.owner_id
        AND wm.status = 'ACTIVE'
        AND wm.role <> 'GUEST'
    ) THEN
      RAISE EXCEPTION 'PUBLISHED_WIKI_REQUIRES_ACTIVE_NON_GUEST_OWNER' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_published_wiki_doc_owner ON documents;
CREATE TRIGGER trg_published_wiki_doc_owner
  BEFORE INSERT OR UPDATE OF owner_id ON documents
  FOR EACH ROW
  EXECUTE FUNCTION enforce_published_wiki_doc_owner();
