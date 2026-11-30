#!/bin/bash
set -e

# Runs ONCE, only when the postgres_data volume is empty. Must be executable (chmod +x).
# Gives Judge0 its own user + database so it can't read the codeduel tables.
# CREATEDB: Judge0 runs `rails db:create` on every start, which must fail with "already exists",
# not "permission denied", or it never creates its tables.
psql -v ON_ERROR_STOP=1 -v password="$JUDGE0_DB_PASSWORD" --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-'EOSQL'
	CREATE USER judge0 WITH CREATEDB PASSWORD :'password';
	CREATE DATABASE judge0 OWNER judge0;
EOSQL
