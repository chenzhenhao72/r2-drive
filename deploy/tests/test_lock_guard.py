import importlib.util, json, pathlib, tempfile, unittest
ROOT=pathlib.Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('lock_guard',ROOT/'lockfile.py'); mod=importlib.util.module_from_spec(spec)
if (ROOT/'lockfile.py').exists(): spec.loader.exec_module(mod)
class LockGuardTests(unittest.TestCase):
    def setUp(self): self.assertTrue((ROOT/'lockfile.py').exists(),'lock guard missing')
    def test_rejects_vulnerable_or_inconsistent_lockfile(self):
        with tempfile.TemporaryDirectory() as d:
            root=pathlib.Path(d); (root/'server').mkdir()
            def save(declared,locked,server_lock=None):
                (root/'server/package.json').write_text(json.dumps({'dependencies':{'@fastify/static':declared}}))
                (root/'package-lock.json').write_text(json.dumps({'packages':{'server':{'dependencies':{'@fastify/static':server_lock or declared}},'node_modules/@fastify/static':{'version':locked}}}))
            save('10.1.10','10.1.10'); self.assertEqual(len(mod.validate_lock(root)),64)
            for args in [('8.3.0','8.3.0'),('10.1.10','8.3.0'),('10.1.10','10.1.10','8.3.0')]:
                save(*args)
                with self.subTest(args=args), self.assertRaises(ValueError): mod.validate_lock(root)
if __name__=='__main__': unittest.main(verbosity=2)
