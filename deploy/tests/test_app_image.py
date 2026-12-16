"""Build current inputs, then test app and PostgreSQL on an isolated network."""
import json, os, pathlib, secrets, subprocess, tempfile, time, unittest
ROOT=pathlib.Path(__file__).resolve().parents[2]

def run(*args, data=None, timeout=120):
    return subprocess.run(args,input=data,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=timeout)

class AppImageTests(unittest.TestCase):
    def test_image_boots_and_applies_migration_without_r2_network(self):
        pg_image=run('docker','image','inspect','-f','{{.Id}} {{.Os}}/{{.Architecture}}','postgres:18.6-alpine')
        if pg_image.returncode: self.skipTest('PostgreSQL 18.6 test image not installed')
        lock=run('python3',str(ROOT/'deploy/lockfile.py'),str(ROOT))
        self.assertEqual(lock.returncode,0,'lockfile is missing, vulnerable, or inconsistent')
        fingerprint=run('python3',str(ROOT/'deploy/source-fingerprint.py'),str(ROOT))
        self.assertEqual(fingerprint.returncode,0,'cannot compute source fingerprint')
        source_sha=fingerprint.stdout.decode().strip()
        p_id,p_platform=pg_image.stdout.decode().strip().split(); self.assertEqual(p_platform,'linux/amd64')
        nonce=secrets.token_hex(6); net='ss-test-net-'+nonce; db='ss-test-app-db-'+nonce; app='ss-test-app-'+nonce
        label='io.r2drive.self-storage-test='+nonce
        test_tag='self-storage-test-app:run-'+nonce
        override=os.environ.get('SELF_STORAGE_TEST_IMAGE'); image=override or test_tag
        created_tag=False; a_id=''
        def call(*args):
            result=run('docker',*args)
            self.assertEqual(result.returncode,0,'Docker operation failed (details suppressed)')
            return result.stdout.decode().strip()
        try:
            if not override:
                self.assertNotEqual(run('docker','image','inspect',test_tag).returncode,0,'test image tag collision')
                created_tag=True
                result=run('docker','buildx','build','--platform','linux/amd64','--load','--build-arg','SELF_STORAGE_SOURCE_SHA='+source_sha,'--tag',test_tag,str(ROOT),timeout=600)
                self.assertEqual(result.returncode,0,'current-source local image build failed; diagnostics suppressed')
            info=run('docker','image','inspect','-f','{{.Id}} {{.Os}}/{{.Architecture}}',image)
            self.assertEqual(info.returncode,0,'test image is missing')
            a_id,a_platform=info.stdout.decode().strip().split(); self.assertEqual(a_platform,'linux/amd64')
            actual=run('docker','image','inspect','-f','{{ index .Config.Labels "io.r2drive.self-storage.source-sha" }}',image)
            self.assertEqual(actual.stdout.decode().strip(),source_sha,'image is stale or was not built by this deployment package')
            self.assertEqual(run('python3',str(ROOT/'deploy/source-fingerprint.py'),str(ROOT)).stdout.decode().strip(),source_sha,'source changed during image build')
            call('network','create','--internal','--label',label,net)
            with tempfile.TemporaryDirectory() as tmp:
                pgpass=secrets.token_hex(24)
                pgenv=pathlib.Path(tmp,'db.env'); appenv=pathlib.Path(tmp,'app.env')
                pgenv.write_text('POSTGRES_PASSWORD='+secrets.token_hex(24)+'\nAPP_DATABASE_PASSWORD='+pgpass+'\n')
                appenv.write_text('\n'.join(['APP_DATABASE_PASSWORD='+pgpass,'ADMIN_INITIAL_PASSWORD='+secrets.token_hex(16),'DEMO_INITIAL_PASSWORD='+secrets.token_hex(16),'HOST=0.0.0.0','PORT=3000','COOKIE_SECURE=true','PUBLIC_ORIGIN=https://drive.example.com','R2_ENDPOINT=https://'+'a'*32+'.r2.cloudflarestorage.com','R2_REGION=auto','R2_BUCKET=self-storage-test','R2_ACCESS_KEY_ID='+secrets.token_hex(16),'R2_SECRET_ACCESS_KEY='+secrets.token_hex(32)])+'\n')
                pgenv.chmod(0o600); appenv.chmod(0o600)
                call('run','-d','--name',db,'--label',label,'--network',net,'--network-alias','db','--memory','256m','--platform','linux/amd64','--tmpfs','/var/lib/postgresql:rw,size=512m','--env-file',str(pgenv),'-e','POSTGRES_USER=bootstrap_admin','-e','POSTGRES_DB=postgres','-v',str(ROOT/'deploy/postgres-init.sh')+':/docker-entrypoint-initdb.d/10-app.sh:ro',p_id)
                for _ in range(90):
                    if run('docker','exec',db,'psql','-XAt','-U','self_storage','-d','self_storage','-c','SELECT 1').returncode==0: break
                    time.sleep(1)
                else: self.fail('disposable database did not start')
                call('run','-d','--name',app,'--label',label,'--network',net,'--memory','384m','--platform','linux/amd64','--read-only','--tmpfs','/tmp','--cap-drop','ALL','--security-opt','no-new-privileges','--env-file',str(appenv),a_id)
                def get(path):
                    code="const h=require('http');const r=h.get('http://127.0.0.1:3000'+process.argv[1],x=>{let b='';x.on('data',c=>b+=c);x.on('end',()=>{if(x.statusCode!==200)process.exit(1);process.stdout.write(b)})});r.on('error',()=>process.exit(1));r.setTimeout(2000,()=>r.destroy())"
                    return run('docker','exec',app,'node','-e',code,path)
                for _ in range(90):
                    health=get('/api/health')
                    if health.returncode==0:
                        try:
                            if json.loads(health.stdout).get('database')=='ready': break
                        except ValueError: pass
                    time.sleep(1)
                else:
                    status=run('docker','inspect','-f','{{.State.Status}} {{.State.ExitCode}}',app).stdout.decode().strip()
                    self.fail('app image failed health endpoint: '+status)
                me=json.loads(get('/api/auth/me').stdout)
                self.assertIsNone(me['user']); self.assertIsNone(me['csrfToken'])
                self.assertEqual(get('/').returncode,0)
                runtime_check="const f=require('fs');process.exit(!f.existsSync('/app/server/migrations/001_initial.sql')||f.existsSync('/app/web/.privacy-fix')||f.existsSync('/app/web/.handoff-backup')||f.existsSync('/app/server/tests')?1:0)"
                self.assertEqual(run('docker','exec',app,'node','-e',runtime_check).returncode,0,'runtime contains handoff data or lacks migrations')
                count=call('exec',db,'psql','-XAt','-U','self_storage','-d','self_storage','-c','SELECT count(*) FROM schema_migrations')
                self.assertGreaterEqual(int(count),1)
                self.assertEqual(run('docker','exec',app,'node','/app/deploy/healthcheck.cjs').returncode,0,'healthcheck must pass with DB ready')
                call('stop',db)
                for _ in range(30):
                    if run('docker','exec',app,'node','/app/deploy/healthcheck.cjs').returncode != 0: break
                    time.sleep(1)
                else: self.fail('healthcheck remained healthy after DB was stopped')
                self.assertEqual(run('python3',str(ROOT/'deploy/source-fingerprint.py'),str(ROOT)).stdout.decode().strip(),source_sha,'source changed during integration test')
        finally:
            for name in (app,db):
                check=run('docker','inspect','-f','{{ index .Config.Labels "io.r2drive.self-storage-test" }}',name)
                if check.returncode==0 and check.stdout.decode().strip()==nonce: run('docker','rm','-f',name)
            check=run('docker','network','inspect','-f','{{ index .Labels "io.r2drive.self-storage-test" }}',net)
            if check.returncode==0 and check.stdout.decode().strip()==nonce: run('docker','network','rm',net)
            if created_tag:
                current=run('docker','image','inspect','-f','{{.Id}}',test_tag)
                if current.returncode==0 and (not a_id or current.stdout.decode().strip()==a_id): run('docker','image','rm',test_tag)
if __name__=='__main__': unittest.main(verbosity=2)
