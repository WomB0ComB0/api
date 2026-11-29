-- Links stored before hasura/migrations ran, each breaking the link field rules the migration adds.
-- run.sh loads this after database/init and before Hasura applies the migrations, and
-- permissions.test.ts checks that these rows keep working while new values are still checked.
INSERT INTO core.users (email, name, password_hash, role, is_active)
VALUES ('legacy-owner@example.test', 'Legacy owner', 'unused', 'admin', true);

INSERT INTO links.links (user_id, slug, target_url, title, description, metadata)
SELECT id, 'legacy.mailto', 'mailto:owner@example.test', 'Old mail link',
       repeat('d', 2500), jsonb_build_object('note', repeat('m', 5000))
FROM core.users WHERE email = 'legacy-owner@example.test';

INSERT INTO links.links (user_id, slug, target_url, title)
SELECT id, 'legacy.phone', 'tel:+15550100', 'Old phone link'
FROM core.users WHERE email = 'legacy-owner@example.test';
