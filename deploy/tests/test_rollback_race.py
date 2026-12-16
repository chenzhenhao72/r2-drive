import pathlib,secrets,subprocess,tempfile,unittest
ROOT=pathlib.Path(__file__).resolve().parents[2]
class RollbackRaceTests(unittest.TestCase):
 def scenario(self,mode,flag='--schema-compatible',schema='LEGACY',old_lifecycle='',current_lifecycle=''):
  with tempfile.TemporaryDirectory() as d:
   root=pathlib.Path(d);bindir=root/'bin';bindir.mkdir();(root/'running').write_text('true')
   def script(name,body):
    p=bindir/name;p.write_text('#!/bin/sh\n'+body+'\n');p.chmod(0o755)
   script('python3',"[ \\\"$1\\\" = '-c' ] && exit 0; printf '%s %s\\n' 'self-storage-postgres:18.6-aaaaaaaaaaaa' 'sha256:"+'a'*64+"'")
   script('docker','''echo "docker $*" >> /fixture/calls
case "$1 $2" in
 'ps -aq') case "$*" in *project=selfstorage*) [ "$SCENARIO" = legacy ] && echo legacy;; *service=app*) echo appid;; *service=db*) echo dbid;; *project=self-storage*) echo appid;echo dbid;; esac;;
 'volume inspect'|'network inspect') exit 1;;
 'inspect -f') case "$*" in *Config.Labels*) echo managed;; *State.Running*) cat /fixture/running;; *'.Image'*) echo sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc;; esac;;
 'inspect appid') exit 0;;
 'image inspect') case "$*" in *purge-guard*) [ "$SCENARIO" = no_cap ] && echo unverified || echo v1;; *lifecycle*) case "$*" in *bbbbbbbb*) echo "$OLD_LIFECYCLE";; *cccccccc*) echo "$CURRENT_LIFECYCLE";; esac;; *-f*) echo sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa linux/amd64;; esac;;
 'run --rm') printf 'postgres (PostgreSQL) 18.6\\nPGDATA=/var/lib/postgresql/18/docker\\n';;
 'stop appid') echo false > /fixture/running; [ "$SCENARIO" = race ] && echo pending > /fixture/pending;;
 'start appid') echo true > /fixture/running;;
 'exec -i') [ "$SCHEMA_FAIL" = 1 ] && exit 51; printf '%s\\n' "$SCHEMA_STATE";;
 'exec dbid') [ "$(cat /fixture/running)" = false ] || exit 30; [ "$SCENARIO" = query_fail ] && exit 31; if [ -f /fixture/pending ]; then echo PENDING; else echo CLEAR; fi;;
esac
exit 0''')
   script('docker-compose','''echo "compose $*" >> /fixture/calls; case "$*" in 'version --short') echo 1.29.2;; esac; exit 0''')
   script('curl','exit 0')
   cmd="mkdir -p /var/lib/self-storage; printf '%s\\n' 'sha256:"+'b'*64+"' > /var/lib/self-storage/rollback-image-id; chmod 600 /var/lib/self-storage/rollback-image-id; PATH=/fixture/bin:$PATH bash /repo/deploy/rollback.sh "+flag
   r=subprocess.run(['docker','run','--rm','--network','none','--platform','linux/amd64','-e','SCENARIO='+mode,'-e','SCHEMA_STATE='+schema,'-e','SCHEMA_FAIL='+('1' if mode=='schema_fail' else '0'),'-e','OLD_LIFECYCLE='+old_lifecycle,'-e','CURRENT_LIFECYCLE='+current_lifecycle,'-v',str(ROOT)+':/repo:ro','-v',d+':/fixture','--entrypoint','bash','node:24.20.0-bookworm-slim','-c',cmd],capture_output=True,text=True,timeout=90)
   calls=(root/'calls').read_text() if (root/'calls').exists() else ''
   return r,calls,(root/'running').read_text().strip()
 def test_racing_purge_committed_during_stop_blocks_and_resumes_original(self):
  r,calls,running=self.scenario('race');self.assertNotEqual(r.returncode,0);self.assertEqual(running,'true')
  self.assertLess(calls.index('docker stop appid'),calls.index('docker exec dbid'));self.assertLess(calls.index('docker exec dbid'),calls.index('docker start appid'));self.assertNotIn('up -d',calls)
 def test_query_failure_restores_original_and_aborts(self):
  r,calls,running=self.scenario('query_fail');self.assertNotEqual(r.returncode,0);self.assertEqual(running,'true');self.assertIn('docker start appid',calls);self.assertNotIn('up -d',calls)
 def test_unverified_old_image_restores_original_and_aborts(self):
  r,calls,running=self.scenario('no_cap');self.assertNotEqual(r.returncode,0);self.assertEqual(running,'true');self.assertIn('docker start appid',calls);self.assertNotIn('up -d',calls)
 def test_clean_verified_rollback_only_recreates_app(self):
  r,calls,_=self.scenario('clean');self.assertEqual(r.returncode,0,r.stderr);self.assertLess(calls.index('docker stop appid'),calls.index('docker exec dbid'));self.assertIn('up -d --no-deps --force-recreate app',calls);self.assertNotIn('volume rm',calls)
 def test_003_blocks_old_image_even_with_schema_compatible(self):
  r,calls,running=self.scenario('clean',schema='UPGRADED',current_lifecycle='logical-retention-v1');self.assertNotEqual(r.returncode,0);self.assertEqual(running,'true');self.assertNotIn('up -d',calls);self.assertIn('docker start appid',calls)
 def test_logical_retention_candidate_does_not_require_legacy_purge_label(self):
  r,calls,_=self.scenario('no_cap',schema='UPGRADED',old_lifecycle='logical-retention-v1',current_lifecycle='logical-retention-v1');self.assertEqual(r.returncode,0,r.stderr);self.assertIn('up -d --no-deps --force-recreate app',calls)

 def test_003_allows_only_matching_lifecycle_candidate(self):
  r,calls,_=self.scenario('clean',schema='UPGRADED',old_lifecycle='logical-retention-v1',current_lifecycle='logical-retention-v1');self.assertEqual(r.returncode,0,r.stderr);self.assertIn('up -d --no-deps --force-recreate app',calls)
 def test_failed_purge_query_never_restores_legacy_after_003(self):
  r,calls,running=self.scenario('query_fail',schema='UPGRADED');self.assertNotEqual(r.returncode,0);self.assertEqual(running,'false');self.assertNotIn('docker start appid',calls)
 def test_failed_schema_query_never_restarts_any_image(self):
  r,calls,running=self.scenario('schema_fail');self.assertNotEqual(r.returncode,0);self.assertEqual(running,'false');self.assertNotIn('docker start appid',calls)

 def test_stop_only_and_legacy_collision(self):
  r,calls,running=self.scenario('clean','--stop');self.assertEqual(r.returncode,0,r.stderr);self.assertEqual(running,'false');self.assertNotIn('docker exec dbid',calls)
  r,calls,running=self.scenario('legacy','--stop');self.assertNotEqual(r.returncode,0);self.assertEqual(running,'true');self.assertNotIn('docker stop',calls)
if __name__=='__main__':unittest.main(verbosity=2)
