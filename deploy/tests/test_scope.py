import os, pathlib, subprocess, tempfile, unittest
ROOT=pathlib.Path(__file__).resolve().parents[1]
class ScopeTests(unittest.TestCase):
    def setUp(self): self.assertTrue((ROOT/'common.sh').exists(),'scope guard is missing')
    def run_guard(self, scenario):
        with tempfile.TemporaryDirectory() as tmp:
            d=pathlib.Path(tmp); docker=d/'docker'
            docker.write_text('''#!/bin/sh\ncase "$1 $2" in\n  "ps -aq") case "$*" in *project=selfstorage*) [ "$SCENARIO" = legacy ] && echo legacy;; *project=self-storage*) [ "$SCENARIO" = foreign ] && echo foreign;; esac;;\n  "inspect -f") echo foreign;;\n  "volume inspect"|"network inspect") exit 1;;\nesac\nexit 0\n'''); docker.chmod(0o755)
            env=dict(os.environ,PATH=str(d)+':'+os.environ['PATH'],SCENARIO=scenario)
            return subprocess.run(['bash','-c','source "$1"; guard_scope','_',str(ROOT/'common.sh')],env=env,capture_output=True,text=True)
    def test_guard_accepts_no_collisions(self): self.assertEqual(self.run_guard('empty').returncode,0)
    def test_guard_rejects_legacy_project(self): self.assertNotEqual(self.run_guard('legacy').returncode,0)
    def test_guard_rejects_foreign_label(self): self.assertNotEqual(self.run_guard('foreign').returncode,0)
if __name__=='__main__': unittest.main(verbosity=2)
