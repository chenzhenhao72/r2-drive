import importlib.util, hashlib, json, pathlib, tempfile, unittest
ROOT=pathlib.Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('manifest',ROOT/'write-build-manifest.py'); m=importlib.util.module_from_spec(spec)
if (ROOT/'write-build-manifest.py').exists(): spec.loader.exec_module(m)
class ManifestTests(unittest.TestCase):
    def setUp(self): self.assertTrue((ROOT/'write-build-manifest.py').exists(),'build manifest writer missing')
    def test_manifest_records_artifact_and_content_hashes(self):
        with tempfile.TemporaryDirectory() as tmp:
            tar=pathlib.Path(tmp,'app.tar'); tar.write_bytes(b'fixture')
            f=pathlib.Path(tmp,'manifest.json')
            m.write_manifest(tar,f,'sha256:'+'a'*64,'sha256:'+'b'*64,'c'*64,'d'*64)
            obj=json.loads(f.read_text())
            self.assertEqual(obj['platform'],'linux/amd64')
            self.assertEqual(obj['artifact']['sha256'],hashlib.sha256(b'fixture').hexdigest())
            self.assertEqual(obj['imageId'],'sha256:'+'a'*64)
            self.assertEqual(obj['baseImageId'],'sha256:'+'b'*64)
            self.assertEqual(obj['dependencyLockSha256'],'c'*64)
            self.assertEqual(obj['sourceSha256'],'d'*64)
            self.assertEqual(obj['fastifyStaticVersion'],'10.1.10')
            self.assertIn('@sha256:',obj['baseImage'])
if __name__=='__main__': unittest.main(verbosity=2)
