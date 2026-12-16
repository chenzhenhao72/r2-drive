import importlib.util, pathlib, subprocess, tempfile, unittest
ROOT=pathlib.Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('archive',ROOT/'verify-image-archive.py'); module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
def run(*args): return subprocess.run(args,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
class RealPgArchiveTests(unittest.TestCase):
    def test_saved_dedicated_pg_image_has_only_own_tag_and_exact_id(self):
        old=run('docker','image','inspect','-f','{{.Id}} {{.Os}}/{{.Architecture}}','postgres:18.6-alpine')
        if old.returncode: self.skipTest('postgres:18.6-alpine is not installed')
        image_id, platform=old.stdout.decode().strip().split(); self.assertEqual(platform,'linux/amd64')
        tag='self-storage-postgres:18.6-'+image_id[7:19]
        before=run('docker','image','inspect','-f','{{.Id}}',tag)
        if before.returncode==0: self.assertEqual(before.stdout.decode().strip(),image_id,'dedicated tag collision')
        created=before.returncode!=0
        try:
            if created: self.assertEqual(run('docker','tag',image_id,tag).returncode,0)
            with tempfile.TemporaryDirectory() as tmp:
                archive=pathlib.Path(tmp,'pg.tar')
                self.assertEqual(run('docker','image','save','-o',str(archive),tag).returncode,0)
                module.verify(archive,tag,image_id)
        finally:
            if created:
                current=run('docker','image','inspect','-f','{{.Id}}',tag)
                if current.returncode==0 and current.stdout.decode().strip()==image_id: run('docker','image','rm',tag)
if __name__=='__main__': unittest.main(verbosity=2)
