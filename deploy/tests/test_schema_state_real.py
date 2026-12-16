"""Migration-state gate against a disposable PostgreSQL, never the shared DB."""
import pathlib,secrets,subprocess,time,unittest
ROOT=pathlib.Path(__file__).resolve().parents[2]
def run(*args,data=None,timeout=45):return subprocess.run(args,input=data,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=timeout)
class RealSchemaStateTests(unittest.TestCase):
 def test_legacy_003_partial_and_migration_lock(self):
  inspect=run('docker','image','inspect','-f','{{.Id}} {{.Os}}/{{.Architecture}}','postgres:18.6-alpine')
  if inspect.returncode:self.skipTest('PostgreSQL 18.6 image unavailable')
  image,platform=inspect.stdout.decode().strip().split();self.assertEqual(platform,'linux/amd64')
  nonce=secrets.token_hex(6);name='ss-retention-schema-'+nonce; label='io.r2drive.self-storage-test='+nonce
  def sql(script,db='fixture',user='app_fixture'):
   return run('docker','exec','-i',name,'psql','-XAtq','-v','ON_ERROR_STOP=1','-U',user,'-d',db,data=script.encode())
  def assert_sql(script,db='fixture'):
   result=sql(script,db);self.assertEqual(result.returncode,0,'fixture SQL failed (details suppressed)');return result.stdout.decode().strip()
  def state(db='fixture'):
   result=sql((ROOT/'deploy/schema-state.sql').read_text(),db);self.assertEqual(result.returncode,0,'schema-state SQL failed (details suppressed)');return result.stdout.decode().strip()
  try:
   result=run('docker','run','-d','--name',name,'--label',label,'--network','none','--memory','256m','--platform','linux/amd64','--tmpfs','/var/lib/postgresql:rw,size=512m','-e','POSTGRES_HOST_AUTH_METHOD=trust','-e','POSTGRES_USER=fixture','-e','POSTGRES_DB=fixture',image)
   self.assertEqual(result.returncode,0,'disposable PostgreSQL start failed')
   for _ in range(60):
    if sql('SELECT 1',user='fixture').returncode==0:break
    time.sleep(1)
   else:self.fail('disposable PostgreSQL readiness timeout')
   self.assertEqual(sql('CREATE ROLE app_fixture LOGIN;',user='fixture').returncode,0)
   self.assertEqual(sql('ALTER DATABASE fixture OWNER TO app_fixture; ALTER SCHEMA public OWNER TO app_fixture;',user='fixture').returncode,0)
   self.assertEqual(assert_sql("SELECT rolsuper FROM pg_roles WHERE rolname=current_user;"),'f')
   self.assertEqual(state(),'EMPTY')
   assert_sql('CREATE TABLE schema_migrations(version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());')
   for name_sql in ('001_initial.sql','002_purge_state.sql'):
    assert_sql((ROOT/'server/migrations'/name_sql).read_text())
   assert_sql("INSERT INTO schema_migrations(version) VALUES ('001'),('002');")
   self.assertEqual(state(),'LEGACY')
   assert_sql("INSERT INTO users(id,username,password_hash,role) VALUES ('00000000-0000-4000-8000-000000000001','fixture','fixture','ADMIN');")
   migration=ROOT/'server/migrations/003_accounts_retention.sql'
   if not migration.exists():self.skipTest('migration 003 not yet delivered by owner')
   failed=sql('BEGIN;\n'+migration.read_text()+"\nSELECT definitely_missing_column FROM users; COMMIT;")
   self.assertNotEqual(failed.returncode,0,'fault injection must fail migration')
   self.assertEqual(state(),'LEGACY','failed 003 transaction must leave the legacy schema marker')
   self.assertEqual(assert_sql("SELECT COUNT(*) FROM users WHERE id='00000000-0000-4000-8000-000000000001' AND password_hash='fixture';"),'1')
   assert_sql('BEGIN;\n'+migration.read_text()+"\nINSERT INTO schema_migrations(version) VALUES('003'); COMMIT;")
   self.assertEqual(state(),'UPGRADED')
   acl=(ROOT/'server/migrations/004_permissions.sql').read_text()
   assert_sql(acl)
   self.assertEqual(state(),'PARTIAL','unrecorded ACL objects block the old image')
   assert_sql("INSERT INTO schema_migrations(version) VALUES('004');")
   self.assertEqual(state(),'PERMISSIONS')
   assert_sql('ALTER TABLE uploads DROP COLUMN created_by;')
   self.assertEqual(state(),'PARTIAL','004 without required attribution is unsafe')
   assert_sql('ALTER TABLE uploads ADD COLUMN created_by uuid REFERENCES users(id);')
   self.assertEqual(state(),'PERMISSIONS')
   self.assertEqual(assert_sql("SELECT COUNT(*) FROM users WHERE id='00000000-0000-4000-8000-000000000001' AND password_hash='fixture';"),'1')
   for ver in ('100','101','102'):
    migration=next((ROOT/'server/migrations').glob(ver+'_*.sql'))
    assert_sql(migration.read_text())
    if ver=='102': self.assertEqual(state(),'PARTIAL')
    assert_sql("INSERT INTO schema_migrations(version) VALUES('"+ver+"');")
   self.assertEqual(state(),'DEVICE_CHAT')
   self.assertEqual(sql('CREATE DATABASE partial OWNER app_fixture;',db='postgres',user='fixture').returncode,0)
   assert_sql('CREATE TABLE users(id integer, role_id uuid);',db='partial')
   self.assertEqual(state('partial'),'PARTIAL')
   competing=subprocess.Popen(['docker','exec',name,'psql','-XAtq','-U','app_fixture','-d','fixture','-c','SELECT pg_sleep(4)'],stdout=subprocess.PIPE,stderr=subprocess.PIPE)
   try:
    for _ in range(30):
     if state()=='BUSY': break
     time.sleep(.1)
    else:self.fail('a competing database client must mark the state BUSY')
   finally:
    try:competing.communicate(timeout=8)
    except subprocess.TimeoutExpired:competing.kill();competing.communicate(timeout=5)
   p=subprocess.Popen(['docker','exec','-i',name,'psql','-XAtq','-U','app_fixture','-d','fixture'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
   try:
    p.stdin.write(b"BEGIN; SELECT pg_advisory_xact_lock(hashtext('self-storage-initialize')); SELECT pg_sleep(8); COMMIT;\n");p.stdin.flush()
    time.sleep(1)
    self.assertNotEqual(sql((ROOT/'deploy/schema-state.sql').read_text()).returncode,0,'concurrent migration must block schema check')
   finally:
    p.terminate()
    try:p.communicate(timeout=5)
    except subprocess.TimeoutExpired:p.kill();p.communicate(timeout=5)
  finally:
   check=run('docker','inspect','-f','{{ index .Config.Labels "io.r2drive.self-storage-test" }}',name)
   if check.returncode==0 and check.stdout.decode().strip()==nonce:run('docker','rm','-f',name)
if __name__=='__main__':unittest.main(verbosity=2)
