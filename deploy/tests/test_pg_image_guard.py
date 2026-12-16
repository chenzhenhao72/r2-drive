import os, pathlib, subprocess, tempfile, unittest
ROOT=pathlib.Path(__file__).resolve().parents[1]
class PgImageGuardTests(unittest.TestCase):
    def guard(self, version, pgdata):
        with tempfile.TemporaryDirectory() as d:
            file=pathlib.Path(d,'docker')
            file.write_text('''#!/bin/sh
case "$1 $2" in
  "image inspect") echo "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa linux/amd64";;
  "run --rm") printf 'postgres (PostgreSQL) %s\\nPGDATA=%s\\n' "$MOCK_VERSION" "$MOCK_PGDATA";;
esac
'''); file.chmod(0o755)
            env=dict(os.environ,PATH=d+':'+os.environ['PATH'],MOCK_VERSION=version,MOCK_PGDATA=pgdata,SELF_STORAGE_POSTGRES_IMAGE='self-storage-postgres:18.6-aaaaaaaaaaaa',SELF_STORAGE_POSTGRES_IMAGE_ID='sha256:'+'a'*64)
            return subprocess.run(['bash','-c','source "$1"; check_pg_image','_',str(ROOT/'common.sh')],env=env,capture_output=True,text=True)
    def test_correct_major_patch_and_pgdata(self): self.assertEqual(self.guard('18.6','/var/lib/postgresql/18/docker').returncode,0)
    def test_fake_18_tag_with_pg17_fails(self): self.assertNotEqual(self.guard('17.6','/var/lib/postgresql/data').returncode,0)
    def test_incorrect_pgdata_fails(self): self.assertNotEqual(self.guard('18.6','/var/lib/postgresql/data').returncode,0)
    def test_incorrect_patch_fails(self): self.assertNotEqual(self.guard('18.5','/var/lib/postgresql/18/docker').returncode,0)
if __name__=='__main__': unittest.main(verbosity=2)
