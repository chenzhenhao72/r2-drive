"""Exercise release script ordering with a disposable container and fake Docker."""
import hashlib,pathlib,subprocess,tempfile,unittest
ROOT=pathlib.Path(__file__).resolve().parents[2]
class ReleaseLifecycleTests(unittest.TestCase):
 def scenario(self,scenario,schema='LEGACY',current_lifecycle=''):
  with tempfile.TemporaryDirectory() as d:
   root=pathlib.Path(d);bindir=root/'bin';bindir.mkdir();(root/'running').write_text('true');(root/'schema').write_text(schema);(root/'scenario').write_text(scenario)
   archive=root/'fixture.tar';archive.write_bytes(b'test-only');sha=hashlib.sha256(archive.read_bytes()).hexdigest()
   def stub(name,body):
    p=bindir/name;p.write_text('#!/bin/sh\n'+body+'\n');p.chmod(0o755)
   stub('ss','exit 0')
   stub('curl','exit 0')
   stub('python3','''case "$1" in
 *preflight.py) echo preflight >> /fixture/calls; [ "$SCENARIO" = preflight_fail ] && exit 3; exit 0;;
 *pg-image-config.py) echo 'self-storage-postgres:18.6-aaaaaaaaaaaa sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'; exit 0;;
 *verify-image-archive.py) echo archive_verify >> /fixture/calls; [ "$SCENARIO" = unsafe_archive ] && exit 6; echo sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd; exit 0;;
 *check-db.py) exit 0;;
 -) exit 0;;
esac
exit 0''')
   stub('docker','''echo "docker $*" >> /fixture/calls
case "$1 $2" in
 'ps -aq') case "$*" in *project=selfstorage*) :;; *service=app*) echo appid;; *service=db*) echo dbid;; *project=self-storage*) echo appid;echo dbid;; esac;;
 'volume inspect'|'network inspect') exit 1;;
 'inspect -f') case "$*" in *Config.Labels*) echo managed;; *State.Running*) case "$*" in *dbid*) echo true;; *) cat /fixture/running;; esac;; *'.Image'*) case "$*" in *dbid*) echo sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa;; *) echo sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc;; esac;; *HostConfig.Memory*) echo 268435456;; *'.Mounts'*) echo self-storage-pg18-data;; *PortBindings*) echo null;; esac;;
 'inspect appid') exit 0;;
 'image inspect') case "$*" in
   *lifecycle*) case "$*" in *cccccccc*) printf '%s\\n' "$CURRENT_LIFECYCLE";; *) echo logical-retention-v1;; esac;;
   *self-storage-app:release*) case "$*" in *'.Id'*) echo sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd linux/amd64;; *'-f'*) echo managed;; esac;;
   *'-f'*) echo sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa linux/amd64;;
 esac;;
 'run --rm') printf 'postgres (PostgreSQL) 18.6\\nPGDATA=/var/lib/postgresql/18/docker\\n';;
 'stop appid') if [ "$SCENARIO" = migration_stop_fail ] && grep -q new_app_start /fixture/calls; then echo stop_failed >> /fixture/calls; exit 33; fi; echo false > /fixture/running; echo stop_app >> /fixture/calls;;
 'start appid') echo true > /fixture/running; echo start_original >> /fixture/calls;;
 'exec -i') case "$*" in *psql*) cat /fixture/schema;; *pg_restore*) cat >/dev/null;; esac;;
 'exec dbid') case "$*" in *pg_dump*) [ "$(cat /fixture/running)" = false ] || exit 44; echo pg_dump >> /fixture/calls; printf 'fixture-dump';; esac;;
 'load -i') echo image_load >> /fixture/calls;;
esac
exit 0''')
   stub('docker-compose','''case "$*" in
 'version --short') echo 1.29.2;;
 *'up -d --no-deps app'*) echo new_app_start >> /fixture/calls; [ "$(cat /fixture/scenario)" = migration_fail_no_commit ] || echo UPGRADED > /fixture/schema; echo true > /fixture/running; case "$(cat /fixture/scenario)" in migration_fail|migration_fail_no_commit|migration_stop_fail) exit 5;; esac;;
esac
exit 0''')
   cmd='PATH=/fixture/bin:$PATH bash /repo/deploy/deploy.sh /fixture/fixture.tar '+sha
   r=subprocess.run(['docker','run','--rm','--network','none','--platform','linux/amd64','-e','SCENARIO='+scenario,'-e','CURRENT_LIFECYCLE='+current_lifecycle,'-v',str(ROOT)+':/repo:ro','-v',d+':/fixture','--entrypoint','bash','node:24.20.0-bookworm-slim','-c',cmd],capture_output=True,text=True,timeout=90)
   calls=(root/'calls').read_text() if (root/'calls').exists() else ''
   return r,calls,(root/'running').read_text().strip(),(root/'schema').read_text().strip()
 def test_stop_then_full_preflight_then_backup_then_start(self):
  r,c,_,_=self.scenario('normal'); self.assertEqual(r.returncode,0,r.stderr)
  self.assertLess(c.index('stop_app'),c.index('preflight')); self.assertLess(c.index('preflight'),c.index('pg_dump')); self.assertLess(c.index('pg_dump'),c.index('new_app_start'))
 def test_preflight_failure_can_restore_legacy_only_before_003(self):
  r,c,running,_=self.scenario('preflight_fail'); self.assertNotEqual(r.returncode,0); self.assertEqual(running,'true'); self.assertIn('start_original',c); self.assertNotIn('pg_dump',c)
 def test_preflight_failure_after_003_never_starts_legacy(self):
  r,c,running,_=self.scenario('preflight_fail',schema='UPGRADED'); self.assertNotEqual(r.returncode,0); self.assertEqual(running,'false'); self.assertNotIn('start_original',c)
 def test_failed_migration_does_not_restart_old_image(self):
  r,c,running,state=self.scenario('migration_fail'); self.assertNotEqual(r.returncode,0); self.assertEqual(state,'UPGRADED'); self.assertEqual(running,'false'); self.assertNotIn('start_original',c)
 def test_failed_migration_without_commit_still_never_auto_restarts_old(self):
  r,c,running,state=self.scenario('migration_fail_no_commit'); self.assertNotEqual(r.returncode,0); self.assertEqual(state,'LEGACY'); self.assertEqual(running,'false'); self.assertNotIn('start_original',c)
 def test_failed_migration_stop_failure_is_not_reported_as_stopped(self):
  r,c,running,_=self.scenario('migration_stop_fail'); self.assertNotEqual(r.returncode,0); self.assertEqual(running,'true'); self.assertIn('stop_failed',c); self.assertNotIn('应用保持停止',r.stderr); self.assertIn('未确认停止',r.stderr); self.assertNotIn('start_original',c)
 def test_bad_archive_rejected_before_stopping_original(self):
  r,c,running,_=self.scenario('unsafe_archive'); self.assertNotEqual(r.returncode,0); self.assertEqual(running,'true'); self.assertNotIn('stop_app',c); self.assertNotIn('preflight',c)
 def test_preflight_failure_can_restore_compatible_image_after_003(self):
  r,c,running,_=self.scenario('preflight_fail',schema='UPGRADED',current_lifecycle='logical-retention-v1'); self.assertNotEqual(r.returncode,0); self.assertEqual(running,'true'); self.assertIn('start_original',c)
 def test_preflight_failure_with_unknown_schema_does_not_restore_old(self):
  r,c,running,_=self.scenario('preflight_fail',schema='BROKEN'); self.assertNotEqual(r.returncode,0); self.assertEqual(running,'false'); self.assertNotIn('start_original',c)
if __name__=='__main__':unittest.main(verbosity=2)
