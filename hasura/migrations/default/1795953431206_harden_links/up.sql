-- Short links: only http(s) targets, bounded field sizes, a fixed slug format and a cap on how many
-- links one account owns.
--
-- The field rules run in a trigger rather than as CHECK constraints. Postgres checks a CHECK
-- constraint (even one added NOT VALID) on every UPDATE of a row, so a row stored before this
-- migration that breaks a rule could no longer count a click or be switched off. The trigger runs
-- on INSERT, and on an UPDATE that changes target_url, slug, description or metadata, and checks
-- only the columns that changed. So older rows keep working (the click counter that an insert into
-- links.clicks bumps, title, is_active), while every new value is checked. A notice at migration
-- time counts the older rows that break a rule; this lists them:
--   SELECT id, slug FROM links.links
--   WHERE NOT (links.is_valid_target_url(target_url) AND links.is_valid_slug(slug)
--              AND links.is_valid_description(description) AND links.is_valid_metadata(metadata));
--
-- Each refusal is a check_violation whose message starts with the rule's name
-- (links_target_url_http, links_slug_format or links_field_sizes).

-- An absolute http(s) URL of at most 2048 characters: a host part with no userinfo, whitespace or
-- control characters, then an optional path, query or fragment with no whitespace or control
-- characters. Any other scheme (javascript:, data:, file:, ...) is refused.
CREATE OR REPLACE FUNCTION links.is_valid_target_url(url text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
    SELECT url IS NOT NULL
        AND char_length(url) <= 2048
        AND url ~* '^https?://[^[:space:][:cntrl:]/?#@\\]+([/?#][^[:space:][:cntrl:]]*)?$'
$$;

-- 1 to 64 characters: letters, digits, '-' and '_', starting with a letter or digit.
CREATE OR REPLACE FUNCTION links.is_valid_slug(slug text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
    SELECT slug IS NOT NULL AND slug ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'
$$;

-- title is already VARCHAR(255); description and metadata had no bound at all.
CREATE OR REPLACE FUNCTION links.is_valid_description(description text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
    SELECT description IS NULL OR char_length(description) <= 2000
$$;

CREATE OR REPLACE FUNCTION links.is_valid_metadata(metadata jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
    SELECT metadata IS NULL OR octet_length(metadata::text) <= 4096
$$;

CREATE OR REPLACE FUNCTION links.validate_link_fields()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    -- An INSERT checks every column; an UPDATE checks only the columns whose value it changes.
    is_insert boolean := TG_OP = 'INSERT';
BEGIN
    IF (is_insert OR NEW.target_url IS DISTINCT FROM OLD.target_url)
        AND NOT links.is_valid_target_url(NEW.target_url) THEN
        RAISE EXCEPTION 'links_target_url_http: target_url must be an absolute http or https URL of at most 2048 characters, without userinfo'
            USING ERRCODE = 'check_violation', SCHEMA = TG_TABLE_SCHEMA, TABLE = TG_TABLE_NAME,
                  COLUMN = 'target_url', CONSTRAINT = 'links_target_url_http';
    END IF;

    IF (is_insert OR NEW.slug IS DISTINCT FROM OLD.slug)
        AND NOT links.is_valid_slug(NEW.slug) THEN
        RAISE EXCEPTION 'links_slug_format: slug must be 1 to 64 letters, digits, "-" or "_", starting with a letter or digit'
            USING ERRCODE = 'check_violation', SCHEMA = TG_TABLE_SCHEMA, TABLE = TG_TABLE_NAME,
                  COLUMN = 'slug', CONSTRAINT = 'links_slug_format';
    END IF;

    IF (is_insert OR NEW.description IS DISTINCT FROM OLD.description)
        AND NOT links.is_valid_description(NEW.description) THEN
        RAISE EXCEPTION 'links_field_sizes: description must be at most 2000 characters'
            USING ERRCODE = 'check_violation', SCHEMA = TG_TABLE_SCHEMA, TABLE = TG_TABLE_NAME,
                  COLUMN = 'description', CONSTRAINT = 'links_field_sizes';
    END IF;

    -- Compared as stored text: jsonb equality calls 1 and 1.000 equal although their text (which
    -- the size rule measures) differs.
    IF (is_insert OR NEW.metadata::text IS DISTINCT FROM OLD.metadata::text)
        AND NOT links.is_valid_metadata(NEW.metadata) THEN
        RAISE EXCEPTION 'links_field_sizes: metadata must be at most 4096 bytes as JSON text'
            USING ERRCODE = 'check_violation', SCHEMA = TG_TABLE_SCHEMA, TABLE = TG_TABLE_NAME,
                  COLUMN = 'metadata', CONSTRAINT = 'links_field_sizes';
    END IF;

    RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS validate_link_fields ON links.links;
CREATE TRIGGER validate_link_fields
    BEFORE INSERT OR UPDATE OF target_url, slug, description, metadata ON links.links
    FOR EACH ROW EXECUTE FUNCTION links.validate_link_fields();

DO $$
DECLARE
    older_rows bigint;
BEGIN
    SELECT count(*) INTO older_rows
    FROM links.links
    WHERE NOT (links.is_valid_target_url(target_url) AND links.is_valid_slug(slug)
               AND links.is_valid_description(description) AND links.is_valid_metadata(metadata));
    IF older_rows > 0 THEN
        RAISE NOTICE 'links.links has % row(s) stored before the link field rules that break one: they keep working, clicks included, and a change to their target_url, slug, description or metadata must meet the rules', older_rows;
    END IF;
END
$$;

-- Per-account cap on owned links: 1000 unless the links.max_links_per_user setting says otherwise,
-- for example: ALTER DATABASE <name> SET links.max_links_per_user = '200';
-- It also covers moving a link to another owner.
CREATE OR REPLACE FUNCTION links.enforce_link_quota()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    max_links integer := coalesce(nullif(current_setting('links.max_links_per_user', true), '')::integer, 1000);
    owned integer;
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.user_id IS NOT DISTINCT FROM OLD.user_id THEN
        RETURN NEW;
    END IF;

    -- One writer per owner at a time, so two concurrent inserts cannot both pass the count.
    PERFORM pg_advisory_xact_lock(hashtextextended('links.links/' || NEW.user_id::text, 0));

    SELECT count(*) INTO owned FROM links.links WHERE user_id = NEW.user_id AND id <> NEW.id;
    IF owned >= max_links THEN
        RAISE EXCEPTION 'link quota reached (% links per account)', max_links
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS enforce_link_quota ON links.links;
CREATE TRIGGER enforce_link_quota
    BEFORE INSERT OR UPDATE OF user_id ON links.links
    FOR EACH ROW EXECUTE FUNCTION links.enforce_link_quota();
