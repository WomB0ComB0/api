FROM hasura/graphql-engine:v2.45.12.cli-migrations-v3

COPY metadata /hasura-metadata
COPY migrations /hasura-migrations

# The entrypoint applies the migrations, then the metadata, before it serves anything. Only the
# operations in metadata/query_collections.yaml run for non-admin roles; that list is the whole
# public API, so it is on unless the deployment turns it off.
ENV HASURA_GRAPHQL_METADATA_DIR=/hasura-metadata \
    HASURA_GRAPHQL_MIGRATIONS_DIR=/hasura-migrations \
    HASURA_GRAPHQL_ENABLE_ALLOWLIST=true \
    HASURA_GRAPHQL_SERVER_HOST=* \
    HASURA_GRAPHQL_ENABLE_TELEMETRY=false \
    HASURA_GRAPHQL_UNAUTHORIZED_ROLE=anonymous

EXPOSE 8080
