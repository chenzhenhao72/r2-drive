"""Actual postgres 17 image deliberately mislabeled: fail before deployment."""
import os, pathlib, shutil, subprocess, tempfile, unittest
ROOT=pathlib.Path(__file__).resolve().parents[1]
PG17='postgres@sha256:4717f90960a225c2d1c5dac50508c401230f693ff626e06e84e6db0a68ded508'
def run(*args,**kwargs): return subprocess.run(args,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=120,**kwargs)
class RealPgVersionTests(unittest.TestCase):
    def guard(self,reference):
        inspected=run('docker','image','inspect','-f','{{.Id}} {{.Os}}/{{.Architecture}}',reference)
        if inspected.returncode: self.skipTest('required PostgreSQL image is not installed')
        image_id,platform=inspected.stdout.decode().strip().split(); self.assertEqual(platform,'linux/amd64')
        tag='self-storage-postgres:18.6-'+image_id[7:19]
        previous=run('docker','image','inspect','-f','{{.Id}}',tag); created=previous.returncode!=0
        if not created: self.assertEqual(previous.stdout.decode().strip(),image_id)
        try:
            if created: self.assertEqual(run('docker','tag',image_id,tag).returncode,0)
            env=dict(os.environ,SELF_STORAGE_POSTGRES_IMAGE=tag,SELF_STORAGE_POSTGRES_IMAGE_ID=image_id)
            return run('bash','-c','source "$1"; check_pg_image','_',str(ROOT/'common.sh'),env=env)
        finally:
            if created:
                current=run('docker','image','inspect','-f','{{.Id}}',tag)
                if current.returncode==0 and current.stdout.decode().strip()==image_id: run('docker','image','rm',tag)
    def test_official_pg18_binary_and_pgdata_pass(self):
        p=self.guard('postgres:18.6-alpine'); self.assertEqual(p.returncode,0,p.stderr.decode())
    def test_official_pg17_under_fake_18_tag_is_rejected(self):
        p=self.guard(PG17); self.assertNotEqual(p.returncode,0); self.assertIn('二进制版本或 PGDATA',p.stderr.decode())
    def test_pg17_binary_rejected_under_fake_18_tag_when_platform_gate_is_mocked(self):
        # Test-only: the cached real PG17 image is arm64. Substitute only the
        # architecture inspection result to exercise the independent version
        # gate, and execute its actual binary in a no-network container.
        ref='postgres:17-alpine'; result=run('docker','image','inspect','-f','{{.Id}} {{.Os}}/{{.Architecture}}',ref)
        if result.returncode: self.skipTest('local PG17 image missing')
        image_id,platform=result.stdout.decode().strip().split()
        if platform!='linux/arm64': self.skipTest('expected local arm64 PG17 fixture')
        tag='self-storage-postgres:18.6-'+image_id[7:19]; old=run('docker','image','inspect','-f','{{.Id}}',tag); created=old.returncode!=0
        if not created: self.assertEqual(old.stdout.decode().strip(),image_id)
        try:
            if created: self.assertEqual(run('docker','tag',image_id,tag).returncode,0)
            with tempfile.TemporaryDirectory() as tmp:
                wrapper=pathlib.Path(tmp,'docker'); real=shutil.which('docker')
                wrapper.write_text("#!/bin/sh\ncase \"$1 $2\" in\n  'image inspect') echo \"$SELF_STORAGE_POSTGRES_IMAGE_ID linux/amd64\";;\n  'run --rm') exec \"$REAL_DOCKER\" run --rm --network none --platform linux/arm64 --read-only --memory 64m --tmpfs /var/lib/postgresql:rw,size=16m --entrypoint sh \"$SELF_STORAGE_POSTGRES_IMAGE\" -c 'postgres --version; printf \"PGDATA=%s\\\n\" \"$PGDATA\"';;\nesac\n")
                wrapper.chmod(0o755); env=dict(os.environ,PATH=tmp+':'+os.environ['PATH'],REAL_DOCKER=real,SELF_STORAGE_POSTGRES_IMAGE=tag,SELF_STORAGE_POSTGRES_IMAGE_ID=image_id)
                p=run('bash','-c','source \"$1\"; check_pg_image','_',str(ROOT/'common.sh'),env=env)
                self.assertNotEqual(p.returncode,0); self.assertIn('二进制版本或 PGDATA',p.stderr.decode())
        finally:
            if created:
                current=run('docker','image','inspect','-f','{{.Id}}',tag)
                if current.returncode==0 and current.stdout.decode().strip()==image_id: run('docker','image','rm',tag)
if __name__=='__main__': unittest.main(verbosity=2)
