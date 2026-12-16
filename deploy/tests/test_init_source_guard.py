import os,pathlib,subprocess,tempfile,unittest
ROOT=pathlib.Path(__file__).resolve().parents[1]
class InitSourceGuardTests(unittest.TestCase):
 def guard(self,kind):
  with tempfile.TemporaryDirectory() as tmp:
   base=pathlib.Path(tmp); d=base/'project/deploy';d.mkdir(parents=True);bindir=base/'bin';bindir.mkdir()
   compose=bindir/'docker-compose';compose.write_text('#!/bin/sh\n[ "$1 $2" = "version --short" ] && echo 1.29.2\nexit 0\n');compose.chmod(0o755)
   init=d/'postgres-init.sh'
   if kind=='file':init.write_text('#!/bin/sh\n')
   if kind=='directory':init.mkdir()
   if kind=='symlink':init.symlink_to('/dev/null')
   env=dict(os.environ,PATH=str(bindir)+':'+os.environ['PATH'])
   return subprocess.run(['bash','-c','source "$1"; PROJECT_DIR="$2"; DEPLOY_DIR="$2/deploy"; check_compose','_',str(ROOT/'common.sh'),str(base/'project')],env=env,capture_output=True,text=True)
 def test_regular_init_source_passes(self):self.assertEqual(self.guard('file').returncode,0)
 def test_missing_directory_or_symlink_source_fails(self):
  for kind in ('missing','directory','symlink'):
   with self.subTest(kind=kind):self.assertNotEqual(self.guard(kind).returncode,0)
if __name__=='__main__':unittest.main(verbosity=2)
