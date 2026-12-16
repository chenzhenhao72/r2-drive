import importlib.util, pathlib, tempfile, unittest
ROOT=pathlib.Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('source_fingerprint',ROOT/'source-fingerprint.py'); mod=importlib.util.module_from_spec(spec)
if (ROOT/'source-fingerprint.py').exists(): spec.loader.exec_module(mod)
class SourceFingerprintTests(unittest.TestCase):
    def setUp(self): self.assertTrue((ROOT/'source-fingerprint.py').exists(),'source fingerprint implementation missing')
    def test_tracks_build_inputs_but_ignores_dist_and_handoff(self):
        with tempfile.TemporaryDirectory() as d:
            r=pathlib.Path(d)
            for name in ('Dockerfile','.dockerignore','package.json','package-lock.json','deploy/start.mjs','deploy/healthcheck.cjs','server/src/index.ts','web/src/main.ts'):
                f=r/name; f.parent.mkdir(parents=True,exist_ok=True); f.write_text('one')
            before=mod.source_hash(r)
            for name in ('server/dist/generated.js','web/.handoff-backup/evidence','web/.privacy-fix/secret-snapshot','server/tests/work.patch','server/tests/work-verification.txt','web/node_modules/cache'):
                f=r/name; f.parent.mkdir(parents=True,exist_ok=True); f.write_text('ignored')
            self.assertEqual(mod.source_hash(r),before)
            (r/'server/src/index.ts').write_text('two'); self.assertNotEqual(mod.source_hash(r),before)
if __name__=='__main__': unittest.main(verbosity=2)
