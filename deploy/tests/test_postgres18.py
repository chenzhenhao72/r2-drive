"""Real PostgreSQL 18 round trip, entirely local, throwaway, and network-isolated."""
import pathlib, secrets, subprocess, tempfile, time, unittest
ROOT=pathlib.Path(__file__).resolve().parents[2]

def run(*args, data=None, timeout=120):
    return subprocess.run(args, input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)

class Postgres18Tests(unittest.TestCase):
    def test_role_migration_dump_and_isolated_restore(self):
        image = run('docker','image','inspect','-f','{{.Id}}','postgres:18.6-alpine')
        if image.returncode: self.skipTest('postgres:18.6-alpine image not installed')
        image_id = image.stdout.decode().strip()
        nonce=secrets.token_hex(6)
        source='ss-test-src-'+nonce; restore='ss-test-restore-'+nonce
        marker='io.r2drive.self-storage-test='+nonce
        names=(source,restore)
        def docker(*args, data=None):
            result=run('docker',*args,data=data)
            self.assertEqual(result.returncode,0,'Docker/PG operation failed (details suppressed)')
            return result.stdout.decode().strip()
        def wait(name,user,db):
            for _ in range(90):
                if run('docker','exec',name,'psql','-XAt','-U',user,'-d',db,'-c','SELECT 1').returncode == 0: return
                time.sleep(1)
            self.fail('PostgreSQL readiness timeout')
        try:
            with tempfile.TemporaryDirectory() as tmp:
                env=pathlib.Path(tmp,'pg.env')
                env.write_text('POSTGRES_PASSWORD='+secrets.token_hex(24)+'\nAPP_DATABASE_PASSWORD='+secrets.token_hex(24)+'\n')
                env.chmod(0o600)
                docker('run','-d','--name',source,'--label',marker,'--network','none','--memory','256m','--platform','linux/amd64','--tmpfs','/var/lib/postgresql:rw,size=512m','--env-file',str(env),'-e','POSTGRES_USER=bootstrap_admin','-e','POSTGRES_DB=postgres','-e','POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256','-v',str(ROOT/'deploy/postgres-init.sh')+':/docker-entrypoint-initdb.d/10-app.sh:ro',image_id)
                wait(source,'self_storage','self_storage')
                role=docker('exec',source,'psql','-XAt','-U','bootstrap_admin','-d','postgres','-c',"SELECT NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND rolcanlogin FROM pg_roles WHERE rolname='self_storage'")
                self.assertEqual(role,'t')
                datadir=docker('exec',source,'psql','-XAt','-U','bootstrap_admin','-d','postgres','-c','SHOW data_directory')
                self.assertEqual(datadir,'/var/lib/postgresql/18/docker')
                migration=(ROOT/'server/migrations/001_initial.sql').read_bytes()
                docker('exec','-i',source,'psql','-X','-v','ON_ERROR_STOP=1','-U','self_storage','-d','self_storage',data=migration)
                sql="INSERT INTO users(id,username,password_hash,role) VALUES ('00000000-0000-0000-0000-000000000001','fixture','fixture','USER');"
                docker('exec',source,'psql','-X','-v','ON_ERROR_STOP=1','-U','self_storage','-d','self_storage','-c',sql)
                dump=run('docker','exec',source,'pg_dump','-U','self_storage','-d','self_storage','-Fc','--no-owner','--no-acl')
                self.assertEqual(dump.returncode,0,'pg_dump failed')
                self.assertGreater(len(dump.stdout),100)
                self.assertEqual(run('docker','exec','-i',source,'pg_restore','--list',data=dump.stdout).returncode,0)
                docker('run','-d','--name',restore,'--label',marker,'--network','none','--memory','256m','--platform','linux/amd64','--tmpfs','/var/lib/postgresql:rw,size=512m','-e','POSTGRES_USER=rehearsal','-e','POSTGRES_DB=rehearsal','-e','POSTGRES_HOST_AUTH_METHOD=trust',image_id)
                wait(restore,'rehearsal','rehearsal')
                docker('exec','-i',restore,'pg_restore','--exit-on-error','--no-owner','--no-acl','-U','rehearsal','-d','rehearsal',data=dump.stdout)
                count=docker('exec',restore,'psql','-XAt','-U','rehearsal','-d','rehearsal','-c',"SELECT count(*) FROM (VALUES ('users'),('sessions'),('nodes'),('uploads'),('shares')) AS t(n) WHERE to_regclass('public.'||n) IS NOT NULL")
                self.assertEqual(count,'5')
                self.assertEqual(docker('exec',restore,'psql','-XAt','-U','rehearsal','-d','rehearsal','-c','SELECT count(*) FROM users'),'1')
        finally:
            for name in names:
                check=run('docker','inspect','-f','{{ index .Config.Labels "io.r2drive.self-storage-test" }}',name)
                if check.returncode == 0 and check.stdout.decode().strip() == nonce:
                    run('docker','rm','-f',name)
if __name__=='__main__': unittest.main(verbosity=2)
