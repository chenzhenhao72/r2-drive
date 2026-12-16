import pathlib, re, unittest
ROOT=pathlib.Path(__file__).resolve().parents[2]
class TemplateTests(unittest.TestCase):
    def test_share_bearer_never_appears_in_site_access_log_format(self):
        text=(ROOT/'deploy/nginx-self-storage.conf').read_text()
        line=next(l for l in text.splitlines() if l.strip().startswith('log_format '))
        vars=set(re.findall(r'\$[a-z_]+',line))
        self.assertEqual(vars,{'$remote_addr','$request_method','$status','$request_time'})
        self.assertEqual(text.count('access_log /var/log/nginx/self-storage.access.log self_storage_access;'),2)
        self.assertEqual(text.count('error_log /dev/null crit;'),2)
    def test_new_origin_is_consistent_across_production_templates(self):
        origin='https://drive.example.com'
        old='drive.'+'old.example.org'
        files=[ROOT/'deploy/preflight.py',ROOT/'deploy/docker-compose.yml',ROOT/'deploy/nginx-self-storage.conf',ROOT/'deploy/deploy.sh',ROOT/'deploy/cloudflare-attestation.example.json',ROOT/'docs/DEPLOYMENT.md']
        for f in files:
            with self.subTest(file=f.name):
                text=f.read_text(); self.assertNotIn(old,text); self.assertIn('drive.example.com',text)
        self.assertIn(origin,(ROOT/'deploy/docker-compose.yml').read_text())

    def test_runtime_image_contains_migrations_and_pins_node_digest(self):
        dockerfile=(ROOT/'Dockerfile').read_text(); ignore=(ROOT/'.dockerignore').read_text().splitlines()
        self.assertEqual(dockerfile.count('node:24.20.0-bookworm-slim@sha256:6642ef280aebc09c4541bee0b15c9f89f0f3f3c247ddee79ae1d37eddfdcbbaa'),2)
        self.assertIn('/app/server/migrations ./server/migrations',dockerfile)
        self.assertNotIn('*.sql',ignore)
if __name__=='__main__': unittest.main(verbosity=2)
