import os,pathlib,subprocess,tempfile,unittest
ROOT=pathlib.Path(__file__).resolve().parents[1]
class ReleaseTagGuardTests(unittest.TestCase):
 def guard(self,scenario):
  with tempfile.TemporaryDirectory() as d:
   f=pathlib.Path(d,'docker');f.write_text('''#!/bin/sh
case "$1 $2" in
 "image inspect") case "$*" in *-f*) [ "$SCENARIO" = owned ] && echo managed || echo foreign;; *) [ "$SCENARIO" != absent ] || exit 1;; esac;;
esac
exit 0
''');f.chmod(0o755)
   env=dict(os.environ,PATH=d+':'+os.environ['PATH'],SCENARIO=scenario)
   return subprocess.run(['bash','-c','source "$1"; guard_release_tag','_',str(ROOT/'common.sh')],env=env,capture_output=True,text=True)
 def test_absent_or_owned_tag_passes(self):
  self.assertEqual(self.guard('absent').returncode,0);self.assertEqual(self.guard('owned').returncode,0)
 def test_foreign_tag_stops_before_load(self): self.assertNotEqual(self.guard('foreign').returncode,0)
 def test_deploy_checks_tag_immediately_before_loading(self):
  script=(ROOT/'deploy.sh').read_text();self.assertIn('guard_release_tag\nif ! docker load -i',script)
if __name__=='__main__':unittest.main(verbosity=2)
