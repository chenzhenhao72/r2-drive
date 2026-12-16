import pathlib, subprocess, unittest
ROOT=pathlib.Path(__file__).resolve().parents[2]
class OperationLockTests(unittest.TestCase):
 def test_concurrent_release_and_rollback_lock_fails_closed(self):
  script='''set -eu
bash -c 'source /repo/deploy/common.sh; acquire_operation_lock; touch /tmp/locked; sleep 3' & owner=$!
i=0; while [ ! -f /tmp/locked ] && [ "$i" -lt 30 ]; do sleep 0.1; i=$((i+1)); done
[ -f /tmp/locked ] || exit 2
if bash -c 'source /repo/deploy/common.sh; acquire_operation_lock' >/dev/null 2>&1; then exit 3; fi
wait "$owner"
'''
  r=subprocess.run(['docker','run','--rm','--network','none','--platform','linux/amd64','-v',str(ROOT)+':/repo:ro','--entrypoint','bash','node:24.20.0-bookworm-slim','-c',script],capture_output=True,text=True,timeout=30)
  self.assertEqual(r.returncode,0,'concurrent operations were not serialized: '+r.stderr)
if __name__=='__main__':unittest.main(verbosity=2)
