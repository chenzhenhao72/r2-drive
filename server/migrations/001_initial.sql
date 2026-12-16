CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY,
  username text UNIQUE NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sessions (
  id text PRIMARY KEY,
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  csrf_token text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS nodes (
  id uuid PRIMARY KEY,
  owner_id uuid REFERENCES users(id),
  parent_id uuid REFERENCES nodes(id),
  kind text NOT NULL,
  name text NOT NULL,
  mime_type text,
  size_bytes bigint NOT NULL DEFAULT 0,
  object_key text,
  thumbnail_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  trash_batch uuid,
  original_parent_id uuid
);
CREATE TABLE IF NOT EXISTS uploads (
  id uuid PRIMARY KEY,
  owner_id uuid REFERENCES users(id),
  parent_id uuid REFERENCES nodes(id),
  filename text NOT NULL,
  mime_type text NOT NULL,
  size_bytes bigint NOT NULL,
  object_key text NOT NULL UNIQUE,
  r2_upload_id text NOT NULL,
  status text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  node_id uuid REFERENCES nodes(id)
);
CREATE TABLE IF NOT EXISTS shares (
  id uuid PRIMARY KEY,
  node_id uuid REFERENCES nodes(id),
  token text NOT NULL UNIQUE,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS nodes_active_unique_name
  ON nodes (owner_id, COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), name)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS nodes_active_owner_parent_date
  ON nodes (owner_id, parent_id, created_at DESC, id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS nodes_trash_owner_batch
  ON nodes (owner_id, trash_batch, deleted_at DESC, id) WHERE deleted_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS nodes_parent_idx ON nodes (parent_id);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id);
CREATE INDEX IF NOT EXISTS shares_node_idx ON shares (node_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS uploads_owner_status_idx ON uploads (owner_id, status);
