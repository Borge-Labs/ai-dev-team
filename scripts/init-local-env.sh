#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
umask 077

host_uid="$(id -u)"
host_gid="$(id -g)"
case "$host_uid:$host_gid" in
  *[!0-9:]*|0:*|*:0)
    echo "Run this initializer as a non-root user with a non-root primary group." >&2
    exit 1
    ;;
esac

require_openssl() {
  if ! command -v openssl >/dev/null 2>&1; then
    echo "openssl is required to generate local credentials" >&2
    exit 1
  fi
}

env_value() {
  awk -v key="$1" '
    index($0, key "=") == 1 { value = substr($0, length(key) + 2); found = 1 }
    END { if (found) print value }
  ' .env
}

credential_needs_replacement() {
  value="$(env_value "$1")"
  normalized="$(printf '%s' "$value" | tr '[:upper:]' '[:lower:]' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  case "$normalized" in
    ""|change-me|change-me-*|changeme|replace-me|replace-me-*|replace-this|your-password|your-secret|your-postgres-password|your-token|example-me|example-me-*|placeholder-me|placeholder-me-*) return 0 ;;
    *) return 1 ;;
  esac
}

validate_existing_credential() {
  key="$1"
  minimum_length="$2"
  value="$(env_value "$key")"
  trimmed="$(printf '%s' "$value" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  if [ "$value" != "$trimmed" ]; then
    echo "$key in .env must not begin or end with whitespace; update it or remove the line and rerun the initializer." >&2
    exit 1
  fi
  if [ "${#trimmed}" -lt "$minimum_length" ]; then
    echo "$key in .env must be at least $minimum_length characters; update it or blank/remove the line and rerun the initializer." >&2
    exit 1
  fi
}

if [ ! -f .env ]; then
  require_openssl

  admin_password="$(openssl rand -hex 16)"
  session_secret="$(openssl rand -hex 32)"
  postgres_password="$(openssl rand -hex 24)"
  internal_token="$(openssl rand -hex 32)"
  temporary_file="$(mktemp .env.tmp.XXXXXX)"
  trap 'rm -f "$temporary_file"' EXIT HUP INT TERM

  awk \
    -v admin_password="$admin_password" \
    -v session_secret="$session_secret" \
    -v postgres_password="$postgres_password" \
    -v internal_token="$internal_token" \
    -v host_uid="$host_uid" \
    -v host_gid="$host_gid" '
      /^ADMIN_PASSWORD=/ { print "ADMIN_PASSWORD=" admin_password; next }
      /^SESSION_SECRET=/ { print "SESSION_SECRET=" session_secret; next }
      /^POSTGRES_PASSWORD=/ { print "POSTGRES_PASSWORD=" postgres_password; next }
      /^AI_DEV_TEAM_UID=/ { print "AI_DEV_TEAM_UID=" host_uid; next }
      /^AI_DEV_TEAM_GID=/ { print "AI_DEV_TEAM_GID=" host_gid; next }
      /^AI_DEV_TEAM_INTERNAL_TOKEN=/ { print "AI_DEV_TEAM_INTERNAL_TOKEN=" internal_token; next }
      { print }
    ' .env.example > "$temporary_file"
  mv "$temporary_file" .env
  trap - EXIT HUP INT TERM
  echo "Created .env with generated local credentials."
  echo "ADMIN_PASSWORD=$admin_password"
else
  replace_admin=0
  replace_session=0
  replace_postgres=0
  replace_internal=0
  credential_needs_replacement ADMIN_PASSWORD && replace_admin=1
  credential_needs_replacement SESSION_SECRET && replace_session=1
  credential_needs_replacement POSTGRES_PASSWORD && replace_postgres=1
  credential_needs_replacement AI_DEV_TEAM_INTERNAL_TOKEN && replace_internal=1

  admin_password=""
  session_secret=""
  postgres_password=""
  internal_token=""
  if [ "$replace_admin$replace_session$replace_postgres$replace_internal" != "0000" ]; then
    require_openssl
    admin_password="$(openssl rand -hex 16)"
    session_secret="$(openssl rand -hex 32)"
    postgres_password="$(openssl rand -hex 24)"
    internal_token="$(openssl rand -hex 32)"
  fi
  temporary_file="$(mktemp .env.tmp.XXXXXX)"
  trap 'rm -f "$temporary_file"' EXIT HUP INT TERM
  awk \
    -v host_uid="$host_uid" \
    -v host_gid="$host_gid" \
    -v replace_admin="$replace_admin" \
    -v replace_session="$replace_session" \
    -v replace_postgres="$replace_postgres" \
    -v replace_internal="$replace_internal" \
    -v admin_password="$admin_password" \
    -v session_secret="$session_secret" \
    -v postgres_password="$postgres_password" \
    -v internal_token="$internal_token" '
    BEGIN { saw_uid = 0; saw_gid = 0; saw_admin = 0; saw_session = 0; saw_postgres = 0; saw_internal = 0 }
    /^ADMIN_PASSWORD=/ { print replace_admin ? "ADMIN_PASSWORD=" admin_password : $0; saw_admin = 1; next }
    /^SESSION_SECRET=/ { print replace_session ? "SESSION_SECRET=" session_secret : $0; saw_session = 1; next }
    /^POSTGRES_PASSWORD=/ { print replace_postgres ? "POSTGRES_PASSWORD=" postgres_password : $0; saw_postgres = 1; next }
    /^AI_DEV_TEAM_INTERNAL_TOKEN=/ { print replace_internal ? "AI_DEV_TEAM_INTERNAL_TOKEN=" internal_token : $0; saw_internal = 1; next }
    /^AI_DEV_TEAM_UID=/ { print "AI_DEV_TEAM_UID=" host_uid; saw_uid = 1; next }
    /^AI_DEV_TEAM_GID=/ { print "AI_DEV_TEAM_GID=" host_gid; saw_gid = 1; next }
    { print }
    END {
      if (!saw_admin && replace_admin) print "ADMIN_PASSWORD=" admin_password
      if (!saw_session && replace_session) print "SESSION_SECRET=" session_secret
      if (!saw_postgres && replace_postgres) print "POSTGRES_PASSWORD=" postgres_password
      if (!saw_internal && replace_internal) print "AI_DEV_TEAM_INTERNAL_TOKEN=" internal_token
      if (!saw_uid) print "AI_DEV_TEAM_UID=" host_uid
      if (!saw_gid) print "AI_DEV_TEAM_GID=" host_gid
    }
  ' .env > "$temporary_file"
  mv "$temporary_file" .env
  trap - EXIT HUP INT TERM
  validate_existing_credential ADMIN_PASSWORD 12
  validate_existing_credential SESSION_SECRET 32
  if [ "$replace_admin$replace_session$replace_postgres$replace_internal" = "0000" ]; then
    echo "Keeping existing credentials in .env."
  else
    echo "Preserved existing credentials and generated missing or placeholder values in .env."
    if [ "$replace_admin" = "1" ]; then
      echo "ADMIN_PASSWORD=$admin_password"
    fi
  fi
fi
echo "Compose services will run as ${host_uid}:${host_gid}."

sample_dir="workspaces/sample"
if [ ! -e "$sample_dir/.git" ]; then
  if [ -d "$sample_dir" ] && [ -n "$(find "$sample_dir" -mindepth 1 -maxdepth 1 -print -quit)" ]; then
    echo "Skipping sample repository: $sample_dir already contains files." >&2
  else
    mkdir -p "$sample_dir/src" "$sample_dir/test"
    cat > "$sample_dir/package.json" <<'EOF'
{
  "name": "ai-dev-team-sample",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test"
  }
}
EOF
    cat > "$sample_dir/package-lock.json" <<'EOF'
{
  "name": "ai-dev-team-sample",
  "lockfileVersion": 3,
  "requires": true,
  "packages": {
    "": {
      "name": "ai-dev-team-sample"
    }
  }
}
EOF
    cat > "$sample_dir/src/math.js" <<'EOF'
export function add(left, right) {
  return left + right;
}
EOF
    cat > "$sample_dir/test/math.test.js" <<'EOF'
import assert from "node:assert/strict";
import test from "node:test";
import { add } from "../src/math.js";

test("add returns the sum", () => {
  assert.equal(add(2, 3), 5);
});
EOF
    git -C "$sample_dir" init -q
    git -C "$sample_dir" config user.name "AI Dev Team local demo"
    git -C "$sample_dir" config user.email "local-demo@example.invalid"
    git -C "$sample_dir" add package.json package-lock.json src/math.js test/math.test.js
    git -C "$sample_dir" commit -q -m "Create local demo repository"
    echo "Created $sample_dir."
  fi
fi
