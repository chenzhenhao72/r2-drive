"""Exercise actual Docker ignore rules against synthetic handoff files."""
import pathlib, secrets, subprocess, tempfile, unittest
ROOT=pathlib.Path(__file__).resolve().parents[2]
def run(*args,timeout=180): return subprocess.run(args,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=timeout)
class DockerContextTests(unittest.TestCase):
    def test_handoff_and_verification_artifacts_are_excluded(self):
        if run('docker','image','inspect','node:24.20.0-bookworm-slim').returncode: self.skipTest('node test image unavailable')
        nonce=secrets.token_hex(6); tag='self-storage-context-test:run-'+nonce
        self.assertNotEqual(run('docker','image','inspect',tag).returncode,0,'test tag collision')
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root=pathlib.Path(tmp); (root/'.dockerignore').write_bytes((ROOT/'.dockerignore').read_bytes())
                for name in ('web/.privacy-fix/secret-snapshot','web/.handoff-backup/changes.patch','server/tests/storage.patch','server/tests/storage-verification.txt','.runtime/deploy-retention-baseline/history','server/src/index.ts'):
                    f=root/name; f.parent.mkdir(parents=True,exist_ok=True); f.write_text('fixture')
                (root/'Dockerfile').write_text('FROM node:24.20.0-bookworm-slim\nLABEL io.r2drive.self-storage-test='+nonce+'\nCOPY . /fixture\nRUN test ! -e /fixture/.runtime && test ! -e /fixture/web/.privacy-fix && test ! -e /fixture/web/.handoff-backup && test ! -e /fixture/server/tests/storage.patch && test ! -e /fixture/server/tests/storage-verification.txt && test -f /fixture/server/src/index.ts\n')
                result=run('docker','buildx','build','--platform','linux/amd64','--network','none','--load','-t',tag,str(root))
                self.assertEqual(result.returncode,0,'Docker included a handoff/verification artifact or fixture build failed')
        finally:
            check=run('docker','image','inspect','-f','{{ index .Config.Labels "io.r2drive.self-storage-test" }}',tag)
            if check.returncode==0 and check.stdout.decode().strip()==nonce: run('docker','image','rm',tag)
if __name__=='__main__': unittest.main(verbosity=2)
