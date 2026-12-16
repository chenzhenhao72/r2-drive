"""Validate standalone nginx template and token-free logs on an isolated fixture."""
import pathlib, secrets, subprocess, tempfile, time, unittest
ROOT=pathlib.Path(__file__).resolve().parents[2]
def run(*args): return subprocess.run(args,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=30)
class NginxTests(unittest.TestCase):
    def test_template_loads_and_access_log_omits_share_path(self):
        image=run('docker','image','inspect','-f','{{.Id}}','nginx:1.30.4-alpine')
        if image.returncode: self.skipTest('cached nginx image missing')
        img=image.stdout.decode().strip(); nonce=secrets.token_hex(6); name='ss-test-nginx-'+nonce
        try:
            with tempfile.TemporaryDirectory() as tmp:
                d=pathlib.Path(tmp); cert=d/'cert'; logs=d/'logs'; acme=d/'acme'; cert.mkdir(); logs.mkdir(); (acme/'.well-known/acme-challenge').mkdir(parents=True); (acme/'.well-known/acme-challenge/fixture-challenge').write_text('fixture-response')
                config=d/'nginx.conf'; config.write_text('events {}\nhttp { include /etc/nginx/conf.d/self-storage.conf; }\n')
                keys=run('openssl','req','-x509','-newkey','rsa:2048','-nodes','-subj','/CN=drive.example.com','-days','1','-keyout',str(cert/'privkey.pem'),'-out',str(cert/'fullchain.pem'))
                self.assertEqual(keys.returncode,0,'fixture certificate generation failed')
                mounts=['-v',str(config)+':/etc/nginx/nginx.conf:ro','-v',str(ROOT/'deploy/nginx-self-storage.conf')+':/etc/nginx/conf.d/self-storage.conf:ro','-v',str(cert)+':/etc/letsencrypt/live/drive.example.com:ro','-v',str(logs)+':/var/log/nginx','-v',str(acme)+':/var/lib/self-storage-acme:ro']
                test=run('docker','run','--rm','--network','none',*mounts,'--entrypoint','nginx',img,'-t')
                self.assertEqual(test.returncode,0,'nginx configuration validation failed: '+test.stderr.decode(errors='replace'))
                start=run('docker','run','-d','--name',name,'--label','io.r2drive.self-storage-test='+nonce,'--network','none',*mounts,img)
                self.assertEqual(start.returncode,0,'nginx fixture failed to start')
                challenge=run('docker','exec',name,'curl','-fsS','--max-time','3','http://127.0.0.1/.well-known/acme-challenge/fixture-challenge')
                self.assertEqual(challenge.returncode,0,'ACME fixture is not served')
                self.assertEqual(challenge.stdout.decode(),'fixture-response')
                missing=run('docker','exec',name,'curl','-sS','-o','/dev/null','-w','%{http_code}','http://127.0.0.1/.well-known/acme-challenge/missing')
                self.assertEqual(missing.stdout.decode(),'404')
                redirect=run('docker','exec',name,'curl','-sS','-o','/dev/null','-w','%{http_code} %{redirect_url}','http://127.0.0.1/plain-path')
                self.assertEqual(redirect.stdout.decode(),'301 https://drive.example.com/plain-path')
                marker='fixturebearer'+secrets.token_hex(8)
                for _ in range(10):
                    run('docker','exec',name,'curl','-fsS','-o','/dev/null','--max-time','3','http://127.0.0.1/s/'+marker+'?token='+marker)
                    log=logs/'self-storage.access.log'
                    if log.exists() and log.stat().st_size: break
                    time.sleep(.5)
                else: self.fail('nginx access log not written')
                content=log.read_text(); self.assertIn('GET 301',content); self.assertNotIn(marker,content); self.assertNotIn('/s/',content); self.assertNotIn('token=',content)
        finally:
            check=run('docker','inspect','-f','{{ index .Config.Labels "io.r2drive.self-storage-test" }}',name)
            if check.returncode==0 and check.stdout.decode().strip()==nonce: run('docker','rm','-f',name)
if __name__=='__main__': unittest.main(verbosity=2)
