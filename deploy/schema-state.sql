\set ON_ERROR_STOP on
BEGIN READ ONLY;
SET LOCAL lock_timeout = '5s';
DO $$ BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('self-storage-initialize')) THEN
    RAISE EXCEPTION 'application schema initialization is in progress';
  END IF;
END $$;
SELECT to_regclass('public.schema_migrations') IS NOT NULL AS has_migrations \gset
\if :has_migrations
SELECT CASE
  WHEN EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND backend_type='client backend') THEN 'BUSY'
  WHEN EXISTS (SELECT 1 FROM public.schema_migrations WHERE version !~ '^[0-9]{1,9}$') THEN 'PARTIAL'
  WHEN EXISTS (SELECT 1 FROM public.schema_migrations WHERE version='102') <>
       (to_regclass('public.chat_device_poll') IS NOT NULL) THEN 'PARTIAL'
  WHEN EXISTS (SELECT 1 FROM public.schema_migrations WHERE version='102')
    AND ((SELECT count(*) FROM public.schema_migrations WHERE version IN ('004','100','101')) <> 3
      OR (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='chat_messages'
        AND column_name IN ('badge_eligible','seen_at','device_digest','delivered_at','device_receipt_commitment')) <> 5) THEN 'PARTIAL'
  WHEN EXISTS (SELECT 1 FROM public.schema_migrations WHERE version='004') THEN
    CASE WHEN EXISTS (SELECT 1 FROM public.schema_migrations WHERE version='003')
      AND to_regclass('public.storage_memberships') IS NOT NULL AND to_regclass('public.storage_node_rules') IS NOT NULL
      AND to_regclass('public.storage_user_rules') IS NOT NULL AND to_regclass('public.storage_role_rules') IS NOT NULL
      AND to_regclass('public.storage_catalog') IS NOT NULL AND to_regclass('public.storage_user_roles') IS NOT NULL
      AND (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND
        ((table_name='users' AND column_name='permission_pending') OR
         (table_name IN ('nodes','uploads','shares') AND column_name='created_by'))) = 4
      AND to_regprocedure('public.storage_has_permission(uuid,text,uuid,uuid)') IS NOT NULL
    THEN CASE WHEN to_regclass('public.chat_device_poll') IS NOT NULL THEN 'DEVICE_CHAT' ELSE 'PERMISSIONS' END ELSE 'PARTIAL' END
  WHEN to_regclass('public.storage_catalog') IS NOT NULL OR to_regclass('public.storage_node_rules') IS NOT NULL THEN 'PARTIAL'
  WHEN EXISTS (SELECT 1 FROM public.schema_migrations WHERE CASE WHEN version ~ '^[0-9]{1,9}$' THEN version::integer >= 3 ELSE false END) THEN 'UPGRADED'
  WHEN to_regclass('public.roles') IS NOT NULL OR to_regclass('public.app_settings') IS NOT NULL OR EXISTS (
    SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND (
      (table_name='users' AND column_name IN ('role_id','status')) OR
      (table_name='nodes' AND column_name IN ('archived_at','archive_batch','archive_reason')) OR
      (table_name='shares' AND column_name IN ('share_expires_at','revoked_reason'))
    )) THEN 'PARTIAL'
  ELSE 'LEGACY' END;
\else
SELECT CASE
  WHEN EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND backend_type='client backend') THEN 'BUSY'
  WHEN EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f')) THEN 'PARTIAL'
  ELSE 'EMPTY' END;
\endif
COMMIT;
