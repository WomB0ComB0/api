DROP TRIGGER IF EXISTS enforce_link_quota ON links.links;
DROP FUNCTION IF EXISTS links.enforce_link_quota();

DROP TRIGGER IF EXISTS validate_link_fields ON links.links;
DROP FUNCTION IF EXISTS links.validate_link_fields();
DROP FUNCTION IF EXISTS links.is_valid_target_url(text);
DROP FUNCTION IF EXISTS links.is_valid_slug(text);
DROP FUNCTION IF EXISTS links.is_valid_description(text);
DROP FUNCTION IF EXISTS links.is_valid_metadata(jsonb);
