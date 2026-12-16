import os, pathlib, subprocess, tempfile, unittest
ROOT=pathlib.Path(__file__).resolve().parents[2]
class ComposeV1Tests(unittest.TestCase):
    def test_compose_1292_accepts_v24_configuration(self):
        check=subprocess.run(['docker','image','inspect','docker/compose:1.29.2'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        if check.returncode: self.skipTest('docker/compose:1.29.2 image not installed')
        with tempfile.TemporaryDirectory() as d:
            pathlib.Path(d,'app.env').write_text((ROOT/'.env.example').read_text())
            pathlib.Path(d,'postgres.env').write_text((ROOT/'deploy/postgres.env.example').read_text())
            result=subprocess.run(['docker','run','--rm','--network','none','--platform','linux/amd64','-v',f'{ROOT}:/work:ro','-v',f'{d}:/fixtures:ro','-e','SELF_STORAGE_CONFIG_DIR=/fixtures','-e','SELF_STORAGE_POSTGRES_IMAGE=self-storage-postgres:18.6-aaaaaaaaaaaa','docker/compose:1.29.2','--env-file','/work/deploy/compose.env','--project-directory','/work','-p','self-storage','-f','/work/deploy/docker-compose.yml','config','-q'],capture_output=True,text=True,timeout=90)
            self.assertEqual(result.returncode,0,'compose 1.29.2 config failed: '+result.stderr)
            expanded_args=result.args[:-1]  # remove -q; inspect only the mount line, never secrets
            expanded=subprocess.run(expanded_args,capture_output=True,text=True,timeout=90)
            self.assertEqual(expanded.returncode,0,'compose config expansion failed')
            lines=[line.strip() for line in expanded.stdout.splitlines() if '/docker-entrypoint-initdb.d/10-app.sh' in line]
            self.assertEqual(lines,['- /work/deploy/postgres-init.sh:/docker-entrypoint-initdb.d/10-app.sh:ro'])
            self.assertTrue((ROOT/'deploy/postgres-init.sh').is_file(),'PostgreSQL init source is not a regular file')
            args=result.args.copy(); index=args.index('docker/compose:1.29.2'); args[index:index]=['-e','SELF_STORAGE_IMAGE=sha256:'+'b'*64]
            immutable=subprocess.run(args,capture_output=True,text=True,timeout=90)
            self.assertEqual(immutable.returncode,0,'compose 1.29.2 image-ID rollback config failed: '+immutable.stderr)
if __name__=='__main__': unittest.main(verbosity=2)
