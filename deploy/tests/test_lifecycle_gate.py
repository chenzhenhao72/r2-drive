import os, pathlib, subprocess, tempfile, unittest
ROOT=pathlib.Path(__file__).resolve().parents[1]
class LifecycleGateTests(unittest.TestCase):
 def shell(self, cmd, state='LEGACY', label='', query_exit='0', acl_label='',device_label=''):
  with tempfile.TemporaryDirectory() as d:
   f=pathlib.Path(d,'docker'); f.write_text('''#!/bin/sh
case "$1 $2" in
 'image inspect') if echo "$*" | grep -q permissions; then echo "$MOCK_ACL_LABEL"; elif echo "$*" | grep -q device-chat; then echo "$MOCK_DEVICE_LABEL"; else printf '%s\\n' "$MOCK_LABEL"; fi;;
 'exec -i') [ "$QUERY_EXIT" = 0 ] || exit "$QUERY_EXIT"; printf '%s\\n' "$MOCK_STATE";;
esac
''');f.chmod(0o755)
   env=dict(os.environ,PATH=d+':'+os.environ['PATH'],MOCK_STATE=state,MOCK_LABEL=label,MOCK_ACL_LABEL=acl_label,QUERY_EXIT=query_exit,MOCK_DEVICE_LABEL=device_label)
   return subprocess.run(['bash','-c','source "$1"; '+cmd,'_',str(ROOT/'common.sh')],env=env,capture_output=True,text=True)
 def test_runtime_declares_lifecycle_only_with_migration_copy_and_build_guard(self):
  dockerfile=(ROOT.parent/'Dockerfile').read_text();build,runtime=dockerfile.split(' AS runtime',1)
  self.assertIn("find server/migrations -maxdepth 1 -name '003_*.sql' -type f",build)
  self.assertIn('io.r2drive.self-storage.lifecycle=logical-retention-v1',runtime)
  self.assertIn('/app/server/migrations ./server/migrations',runtime)
 def test_schema_003_requires_exact_lifecycle_capability(self):
  for label,expected in [('',False),('physical-delete',False),('logical-retention-v2',False),('logical-retention-v1',True)]:
   r=self.shell('image_allowed_for_schema sha256:fixture UPGRADED',label=label)
   with self.subTest(label=label):self.assertEqual(r.returncode==0,expected)
 def test_unknown_or_partial_state_fails_closed_even_with_label(self):
  for state in ('PARTIAL','UNKNOWN','BAD',''):
   with self.subTest(state=state):self.assertNotEqual(self.shell('image_allowed_for_schema sha256:fixture "$MOCK_STATE"',state=state,label='logical-retention-v1').returncode,0)
 def test_legacy_can_start_only_before_003_and_empty_requires_new(self):
  self.assertEqual(self.shell('image_allowed_for_schema sha256:fixture LEGACY').returncode,0)
  self.assertNotEqual(self.shell('image_allowed_for_schema sha256:fixture EMPTY').returncode,0)
  self.assertEqual(self.shell('image_allowed_for_schema sha256:fixture EMPTY',label='logical-retention-v1').returncode,0)
 def test_permissions_schema_rejects_role_only_release(self):
  self.assertEqual(self.shell('db_schema_state dbid',state='PERMISSIONS').stdout.strip(),'PERMISSIONS')
  self.assertNotEqual(self.shell('image_allowed_for_schema sha256:old PERMISSIONS',label='logical-retention-v1').returncode,0)
  self.assertEqual(self.shell('image_allowed_for_schema sha256:new PERMISSIONS',label='logical-retention-v1',acl_label='acl-v1').returncode,0)
 def test_device_schema_rejects_previous_chat_images(self):
  args=dict(label='logical-retention-v1',acl_label='acl-v1')
  self.assertEqual(self.shell('db_schema_state dbid',state='DEVICE_CHAT').stdout.strip(),'DEVICE_CHAT')
  self.assertNotEqual(self.shell('image_allowed_for_schema sha256:old DEVICE_CHAT',**args).returncode,0)
  self.assertEqual(self.shell('image_allowed_for_schema sha256:new DEVICE_CHAT',device_label='v2',**args).returncode,0)
 def test_schema_query_failure_or_invalid_output_stops(self):
  self.assertEqual(self.shell('db_schema_state dbid',state='UPGRADED').stdout.strip(),'UPGRADED')
  self.assertNotEqual(self.shell('db_schema_state dbid',state='oops').returncode,0)
  self.assertNotEqual(self.shell('db_schema_state dbid',query_exit='1').returncode,0)
if __name__=='__main__':unittest.main(verbosity=2)
