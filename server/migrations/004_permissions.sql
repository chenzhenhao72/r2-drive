-- Additive: existing primary-role IDs, node owners and share tokens stay unchanged.
CREATE TABLE storage_catalog (
  key text PRIMARY KEY, label text NOT NULL, section text NOT NULL, resource boolean NOT NULL
);
INSERT INTO storage_catalog VALUES
  ('files.list','浏览文件','文件',true), ('files.preview','预览原画质','文件',true),
  ('files.download','下载文件','文件',true), ('files.upload','上传文件','文件',true),
  ('files.mkdir','新建目录','文件',true), ('files.rename','重命名','文件',true),
  ('files.move','移动文件','文件',true), ('files.trash','移入回收站','文件',true),
  ('shares.manage','创建、查看及撤销自己的对外分享','分享',true),
  ('trash.list','浏览回收站','回收站',true), ('trash.restore','从回收站恢复','回收站',true),
  ('trash.archive','从回收站归档','回收站',true),
  ('archive.usage','查看归档占用统计','归档',true), ('archive.list','查看归档','归档',true), ('archive.restore','恢复归档到回收站','归档',true),
  ('users.list','查看用户','用户管理',false), ('users.create','创建待分配账号','用户管理',false),
  ('users.status','启用或停用非特权账号','用户管理',false);

ALTER TABLE users ADD COLUMN permission_pending boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD CONSTRAINT storage_pending_not_admin CHECK (NOT permission_pending OR role='USER');
CREATE TABLE storage_user_roles (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_id uuid NOT NULL,
  effective_role text GENERATED ALWAYS AS ('USER'::text) STORED,
  PRIMARY KEY (user_id,role_id),
  FOREIGN KEY (role_id,effective_role) REFERENCES roles(id,effective_role)
);
CREATE INDEX storage_user_roles_role_idx ON storage_user_roles(role_id,user_id);
CREATE VIEW storage_memberships AS
  SELECT id AS user_id,role_id FROM users WHERE NOT permission_pending
  UNION
  SELECT m.user_id,m.role_id FROM storage_user_roles m JOIN users u ON u.id=m.user_id
    WHERE u.role='USER' AND NOT u.permission_pending;

CREATE TABLE storage_role_rules (
  role_id uuid NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  action text NOT NULL REFERENCES storage_catalog(key),
  scope text NOT NULL CHECK (scope IN ('mine','all')),
  PRIMARY KEY (role_id,action)
);
INSERT INTO storage_role_rules (role_id,action,scope)
  SELECT r.id,c.key,'mine' FROM roles r CROSS JOIN storage_catalog c
  WHERE r.effective_role='USER' AND c.resource AND (c.section <> '归档' OR c.key='archive.usage');
CREATE TABLE storage_user_rules (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action text NOT NULL REFERENCES storage_catalog(key),
  scope text NOT NULL CHECK (scope IN ('mine','all')),
  effect text NOT NULL CHECK (effect IN ('ALLOW','DENY')),
  PRIMARY KEY (user_id,action,scope)
);
CREATE TABLE storage_node_rules (
  node_id uuid NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  subject_type text NOT NULL CHECK (subject_type IN ('ROLE','USER')),
  subject_id uuid NOT NULL,
  action text NOT NULL REFERENCES storage_catalog(key),
  effect text NOT NULL CHECK (effect IN ('ALLOW','DENY')),
  PRIMARY KEY (node_id,subject_type,subject_id,action)
);
CREATE INDEX storage_node_rules_subject_idx ON storage_node_rules(subject_type,subject_id,node_id);
ALTER TABLE nodes ADD COLUMN created_by uuid REFERENCES users(id);
UPDATE nodes SET created_by=owner_id WHERE owner_id IS NOT NULL AND kind='folder';
ALTER TABLE uploads ADD COLUMN created_by uuid REFERENCES users(id);
UPDATE uploads SET created_by=owner_id WHERE owner_id IS NOT NULL AND status NOT LIKE 'THUMBNAIL%' AND object_key NOT LIKE '%/thumbnails/%';
ALTER TABLE shares ADD COLUMN created_by uuid REFERENCES users(id);
CREATE UNIQUE INDEX storage_share_active_creator_idx ON shares(node_id,created_by)
  WHERE revoked_at IS NULL AND created_by IS NOT NULL;

-- A virtual root has an owner but no node. A global action has neither.
-- Recursion walks only the target's owning tree; UNION also terminates on corrupt cycles.
CREATE FUNCTION storage_has_permission(actor_id uuid, action_key text, root_owner uuid, resource_id uuid)
RETURNS boolean LANGUAGE sql STABLE AS $$
WITH RECURSIVE
  actor AS (SELECT id,role FROM users WHERE id=actor_id AND status='ACTIVE' AND NOT permission_pending),
  action AS (SELECT resource FROM storage_catalog WHERE key=action_key),
  target AS (
    SELECT n.owner_id FROM nodes n, action WHERE action.resource AND resource_id IS NOT NULL AND n.id=resource_id
      AND (root_owner IS NULL OR root_owner=n.owner_id)
    UNION ALL SELECT root_owner FROM action
      WHERE resource_id IS NULL AND (NOT action.resource OR root_owner IS NOT NULL)
  ),
  ancestors AS (
    SELECT n.id,n.parent_id,n.owner_id FROM nodes n JOIN target t ON t.owner_id=n.owner_id WHERE n.id=resource_id
    UNION
    SELECT n.id,n.parent_id,n.owner_id FROM nodes n JOIN ancestors a ON a.parent_id=n.id AND a.owner_id=n.owner_id
  ),
  member AS (SELECT role_id FROM storage_memberships WHERE user_id=actor_id),
  effects AS (
    SELECT 'ALLOW' AS effect FROM storage_role_rules r JOIN member m ON m.role_id=r.role_id CROSS JOIN target t
      WHERE r.action=action_key AND (r.scope='all' OR t.owner_id=actor_id)
    UNION ALL
    SELECT r.effect FROM storage_user_rules r CROSS JOIN target t
      WHERE r.user_id=actor_id AND r.action=action_key AND (r.scope='all' OR t.owner_id=actor_id)
    UNION ALL
    SELECT r.effect FROM storage_node_rules r JOIN ancestors a ON a.id=r.node_id
      WHERE r.action=action_key AND ((r.subject_type='USER' AND r.subject_id=actor_id)
        OR (r.subject_type='ROLE' AND r.subject_id IN (SELECT role_id FROM member)))
  )
SELECT EXISTS (SELECT 1 FROM target) AND COALESCE((SELECT role='ADMIN' OR (
  EXISTS (SELECT 1 FROM effects WHERE effect='ALLOW') AND NOT EXISTS (SELECT 1 FROM effects WHERE effect='DENY')
) FROM actor),false)
$$;
