-- Versioned account/retention schema; no existing user, object or share is removed.
CREATE TABLE roles (
  id uuid PRIMARY KEY,
  name text NOT NULL UNIQUE,
  description text NOT NULL DEFAULT '',
  system_key text UNIQUE CHECK (system_key IS NULL OR system_key IN ('ADMIN','USER')),
  effective_role text GENERATED ALWAYS AS (CASE WHEN system_key = 'ADMIN' THEN 'ADMIN' ELSE 'USER' END) STORED,
  UNIQUE (id, effective_role)
);
INSERT INTO roles(id,name,description,system_key) VALUES
  (gen_random_uuid(),'管理员','系统管理员','ADMIN'),
  (gen_random_uuid(),'普通用户','普通用户','USER');

ALTER TABLE users ADD COLUMN role_id uuid;
ALTER TABLE users ADD COLUMN status text NOT NULL DEFAULT 'ACTIVE';
ALTER TABLE users ADD CONSTRAINT users_status_check CHECK (status IN ('ACTIVE','DISABLED','DELETED'));
ALTER TABLE users ADD CONSTRAINT users_effective_role_check CHECK (role IN ('ADMIN','USER'));
UPDATE users u SET role_id=r.id FROM roles r WHERE r.system_key=u.role;
ALTER TABLE users ALTER COLUMN role_id SET NOT NULL;
ALTER TABLE users ADD CONSTRAINT users_role_consistency_fk FOREIGN KEY (role_id,role) REFERENCES roles(id,effective_role);

-- Older application inserts and existing tests omit role_id; map them to the
-- corresponding builtin without allowing a mismatched effective role.
CREATE FUNCTION users_default_builtin_role() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.role_id IS NULL THEN
    SELECT id INTO NEW.role_id FROM roles WHERE system_key=NEW.role;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER users_default_builtin_role_trigger
  BEFORE INSERT OR UPDATE OF role_id, role ON users
  FOR EACH ROW EXECUTE FUNCTION users_default_builtin_role();

ALTER TABLE nodes ADD COLUMN archived_at timestamptz;
ALTER TABLE nodes ADD COLUMN archive_batch uuid;
ALTER TABLE nodes ADD COLUMN archive_reason text;
CREATE INDEX nodes_archive_owner_idx ON nodes(owner_id,archived_at DESC,id) WHERE archived_at IS NOT NULL;

ALTER TABLE shares ADD COLUMN share_expires_at timestamptz;
ALTER TABLE shares ADD COLUMN revoked_reason text;
CREATE INDEX shares_expiry_idx ON shares(share_expires_at) WHERE revoked_at IS NULL AND share_expires_at IS NOT NULL;

CREATE TABLE app_settings (
  key text PRIMARY KEY,
  value text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
