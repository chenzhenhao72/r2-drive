#!/bin/sh
set -eu
: "${APP_DATABASE_PASSWORD:?missing application database password}"
# psql's getenv avoids placing the password in a command argument or SQL log.
psql -X -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<'SQL'
\getenv app_password APP_DATABASE_PASSWORD
CREATE ROLE self_storage LOGIN PASSWORD :'app_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE DATABASE self_storage OWNER self_storage;
REVOKE ALL ON DATABASE self_storage FROM PUBLIC;
SQL
