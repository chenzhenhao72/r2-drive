import importlib.util
import os
import pathlib
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('preflight', ROOT / 'preflight.py')
p = importlib.util.module_from_spec(spec)
# The test runner reports an ordinary assertion, rather than an import error,
# while the implementation does not yet exist.
if (ROOT / 'preflight.py').exists():
    spec.loader.exec_module(p)

class PreflightTests(unittest.TestCase):
    def setUp(self):
        self.assertTrue((ROOT / 'preflight.py').exists(), 'deployment preflight implementation is missing')

    def test_bucket_privacy_fails_closed(self):
        p.check_private_bucket({'enabled':False}, {'domains':[]})
        p.check_private_bucket({'enabled':False}, {'domains':[{'enabled':False}]})
        for managed, custom in [({'enabled':True},{'domains':[]}), ({},{'domains':[]}), ({'enabled':False},{}), ({'enabled':False},{'domains':[{'enabled':True}]})]:
            with self.assertRaises(p.CheckError): p.check_private_bucket(managed,custom)

    def test_manual_attestation_requires_fresh_root_protected_hashed_evidence(self):
        import datetime, hashlib, json
        with tempfile.TemporaryDirectory() as d:
            root=pathlib.Path(d); evidence=root/'evidence'; evidence.mkdir(mode=0o700)
            now=datetime.datetime.now(datetime.timezone.utc)
            hashes={}
            for name in ('cors.png','public-access.png'):
                file=evidence/name; file.write_bytes(b'\x89PNG\r\n\x1a\nfixture'); os.chmod(file,0o600)
                hashes[name]=hashlib.sha256(file.read_bytes()).hexdigest()
            app={'R2_BUCKET':'self-storage'}; cf={'CF_ACCOUNT_ID':'a'*32}
            record={'checkedAt':now.isoformat(),'operator':'operator','accountId':cf['CF_ACCOUNT_ID'],'bucket':app['R2_BUCKET'],'cors':{'rules':[{'allowed':{'origins':[p.ORIGIN],'methods':['GET','HEAD','PUT'],'headers':['Content-Type']},'exposeHeaders':['ETag']}]},'r2DevEnabled':False,'customDomains':[],'evidenceSha256':hashes}
            path=root/'cloudflare-attestation.json'
            def save(): path.write_text(json.dumps(record)); os.chmod(path,0o600)
            save(); p.check_attestation(root,app,cf,owner=os.getuid(),now=now)
            record['checkedAt']=(now-datetime.timedelta(minutes=11)).isoformat(); save()
            with self.assertRaises(p.CheckError): p.check_attestation(root,app,cf,owner=os.getuid(),now=now)
            record['checkedAt']=now.isoformat(); record['r2DevEnabled']=True; save()
            with self.assertRaises(p.CheckError): p.check_attestation(root,app,cf,owner=os.getuid(),now=now)
            record['r2DevEnabled']=False; save(); os.chmod(evidence/'public-access.png',0o644)
            with self.assertRaises(p.CheckError): p.check_attestation(root,app,cf,owner=os.getuid(),now=now)

    def test_fresh_ax_evidence_requires_matching_visible_cloudflare_state(self):
        import datetime, hashlib, json
        with tempfile.TemporaryDirectory() as d:
            root=pathlib.Path(d); evidence=root/'evidence'; evidence.mkdir(mode=0o700); now=datetime.datetime.now(datetime.timezone.utc)
            account='a'*32; app={'R2_BUCKET':'self-storage'}; cf={'CF_ACCOUNT_ID':account}
            header='Captured-At-UTC: '+now.isoformat()+'\n'
            snapshots={
              'cors.ax.txt': header+'AXWebArea URL: https://dash.cloudflare.com/'+account+'/r2/buckets/self-storage/settings\n text https://drive.example.com GET HEAD PUT Content-Type ETag\n',
              'public-access.ax.txt': header+'AXWebArea URL: https://dash.cloudflare.com/'+account+'/r2/buckets/self-storage/settings\n text Public development URL r2.dev Disabled\n text Custom Domains None\n'}
            record={'checkedAt':now.isoformat(),'operator':'operator','accountId':account,'bucket':'self-storage','cors':{'rules':[{'allowed':{'origins':[p.ORIGIN],'methods':['GET','HEAD','PUT'],'headers':['Content-Type']},'exposeHeaders':['ETag']}]},'r2DevEnabled':False,'customDomains':[],'evidenceMode':'ax','evidenceSha256':{}}
            def save():
                for name, text in snapshots.items():
                    f=evidence/name; f.write_text(text); os.chmod(f,0o600); record['evidenceSha256'][name]=hashlib.sha256(f.read_bytes()).hexdigest()
                a=root/'cloudflare-attestation.json'; a.write_text(json.dumps(record)); os.chmod(a,0o600)
            save(); p.check_attestation(root,app,cf,owner=os.getuid(),now=now)
            original=snapshots['public-access.ax.txt']
            snapshots['public-access.ax.txt']=original.replace('Public development URL r2.dev Disabled','已对此存储桶禁用公共开发 URL。'); save()
            p.check_attestation(root,app,cf,owner=os.getuid(),now=now)
            snapshots['public-access.ax.txt']=original.replace('Public development URL r2.dev Disabled','已对此存储桶启用公共开发 URL。'); save()
            with self.assertRaises(p.CheckError): p.check_attestation(root,app,cf,owner=os.getuid(),now=now)
            snapshots['public-access.ax.txt']=original.replace('r2.dev Disabled','r2.dev Enabled'); save()
            with self.assertRaises(p.CheckError): p.check_attestation(root,app,cf,owner=os.getuid(),now=now)

    def test_postgres_image_is_dedicated_and_content_addressed(self):
        digest='a'*64
        p.check_pg_image_config({'SELF_STORAGE_POSTGRES_IMAGE':'self-storage-postgres:18.6-'+digest[:12], 'SELF_STORAGE_POSTGRES_IMAGE_ID':'sha256:'+digest})
        for tag in ['postgres:18.6-alpine','other:18.6-'+digest[:12], 'self-storage-postgres:18.6-'+('b'*12)]:
            with self.assertRaises(p.CheckError): p.check_pg_image_config({'SELF_STORAGE_POSTGRES_IMAGE':tag, 'SELF_STORAGE_POSTGRES_IMAGE_ID':'sha256:'+digest})

    def test_env_file_is_protected_and_literal(self):
        with tempfile.TemporaryDirectory() as d:
            f = pathlib.Path(d) / 'app.env'
            f.write_text('KEY=literal-value_123\n')
            os.chmod(f, 0o600)
            self.assertEqual(p.read_env(f, owner=os.getuid()), {'KEY': 'literal-value_123'})
            os.chmod(f, 0o644)
            with self.assertRaises(p.CheckError): p.read_env(f, owner=os.getuid())
            os.chmod(f, 0o600)
            f.write_text('KEY=$(touch /tmp/no)\n')
            with self.assertRaises(p.CheckError): p.read_env(f, owner=os.getuid())

    def test_lists_are_literal_and_only_for_upload_flags(self):
        with tempfile.TemporaryDirectory() as d:
            f = pathlib.Path(d) / 'app.env'
            f.touch(mode=0o600)
            accepted = 'UPLOAD_DIAGNOSTIC_USERS=admin,upload-probe-1121\nUPLOAD_RECOVERY_USERS=\n'
            f.write_text(accepted)
            self.assertEqual(p.read_env(f, owner=os.getuid()), {
                'UPLOAD_DIAGNOSTIC_USERS':'admin,upload-probe-1121', 'UPLOAD_RECOVERY_USERS':''})
            for bad in ('KEY=a,b', 'UPLOAD_DIAGNOSTIC_USERS=admin,', 'UPLOAD_DIAGNOSTIC_USERS=*,admin',
                        'UPLOAD_DIAGNOSTIC_USERS=$(command)', 'UPLOAD_DIAGNOSTIC_USERS=admin, other'):
                f.write_text(bad + '\n')
                with self.subTest(bad=bad), self.assertRaises(p.CheckError): p.read_env(f, owner=os.getuid())

    def test_app_schema_explicitly_allows_independent_upload_flags(self):
        account = 'a'*32
        password = 'app-password-fixture'
        app = {'APP_DATABASE_PASSWORD':password, 'ADMIN_INITIAL_PASSWORD':'fixture-admin-20261121',
               'DEMO_INITIAL_PASSWORD':'fixture-user-20261121', 'R2_ENDPOINT':f'https://{account}.r2.cloudflarestorage.com',
               'R2_REGION':'auto', 'R2_BUCKET':'self-storage', 'R2_ACCESS_KEY_ID':'k'*32, 'R2_SECRET_ACCESS_KEY':'s'*32}
        db = {'APP_DATABASE_PASSWORD':password, 'POSTGRES_PASSWORD':'p'*32}
        cf = {'CF_ACCOUNT_ID':account}
        p.check_envs(app,db,cf)
        p.check_envs({**app, 'UPLOAD_DIAGNOSTIC_USERS':'admin'},db,cf)
        p.check_envs({**app, 'UPLOAD_RECOVERY_USERS':'upload-probe-1121', 'UPLOAD_DIAGNOSTIC_USERS':''},db,cf)
        with self.assertRaises(p.CheckError): p.check_envs({**app,'UNRECOGNIZED':'value'},db,cf)

    def test_chat_requires_a_separate_bucket_and_checks_its_privacy(self):
        account = 'a'*32
        password = 'app-password-fixture'
        app = dict(APP_DATABASE_PASSWORD=password, ADMIN_INITIAL_PASSWORD='fixture-admin-20261121',
                   DEMO_INITIAL_PASSWORD='fixture-user-20261121', R2_ENDPOINT=f'https://{account}.r2.cloudflarestorage.com',
                   R2_REGION='auto', R2_BUCKET='self-storage', R2_ACCESS_KEY_ID='k'*32, R2_SECRET_ACCESS_KEY='s'*32,
                   CHAT_ENABLED='true', CHAT_R2_BUCKET='self-storage-chat', CHAT_R2_ACCESS_KEY_ID='j'*32,
                   CHAT_R2_SECRET_ACCESS_KEY='t'*32)
        db = dict(APP_DATABASE_PASSWORD=password, POSTGRES_PASSWORD='p'*32)
        cf = dict(CF_ACCOUNT_ID=account, CF_API_TOKEN='t'*32)
        p.check_envs(app,db,cf)
        reference = {key:value for key,value in app.items() if key not in p.CHAT_BUCKET_KEYS}
        p.check_envs(reference,db,dict(CF_ACCOUNT_ID=account))
        canary={**reference,'CHAT_V2_USERS':'person-a,person-b','CHAT_TURN_URLS':'turn:relay.example:3478?transport=udp,turns:relay.example:5349?transport=tcp','CHAT_TURN_SECRET':'u'*48}
        p.check_envs(canary,db,dict(CF_ACCOUNT_ID=account))
        for patch in ({'CHAT_TURN_URLS':'https://relay.example'}, {'CHAT_TURN_SECRET':'s'*32},
                      {'CHAT_ENABLED':'false'}, {'CHAT_V2_USERS':'*'}):
            with self.assertRaises(p.CheckError): p.check_envs({**canary,**patch},db,dict(CF_ACCOUNT_ID=account))
        with self.assertRaises(p.CheckError): p.check_envs({**reference,'CHAT_V2_ENABLED':'true'},db,cf)

        with self.assertRaises(p.CheckError): p.check_envs({**reference,'CHAT_R2_BUCKET':'isolated-chat'},db,cf)
        for bad in ({'CHAT_R2_BUCKET':'self-storage'}, {'CHAT_R2_ACCESS_KEY_ID':'k'*32}, {'CHAT_ENABLED':'yes'}):
            with self.assertRaises(p.CheckError): p.check_envs({**app, **bad},db,cf)
        with self.assertRaises(p.CheckError): p.check_envs(app,db,dict(CF_ACCOUNT_ID=account))
        cors = {'rules': [{'allowed': {'origins': [p.ORIGIN], 'methods': ['GET','HEAD','PUT'],
                  'headers': ['Content-Type']}, 'exposeHeaders': ['ETag']}]}
        def cloud(path, _token):
            value = cors if path.endswith('/cors') else {'enabled': 'self-storage-chat' in path} if path.endswith('/managed') else {'domains':[]}
            return {'result':value}
        with mock.patch.object(p,'cf_get', side_effect=cloud) as read, self.assertRaises(p.CheckError):
            p.check_cloud(app,cf)
        self.assertTrue(any('/buckets/self-storage-chat/domains/managed' in c.args[0] for c in read.call_args_list))

    def test_cors_requires_one_complete_matching_rule(self):
        valid = {'rules': [{'allowed': {'origins': ['https://drive.example.com'], 'methods': ['GET', 'HEAD', 'PUT'], 'headers': ['Content-Type']}, 'exposeHeaders': ['ETag']}]}
        p.check_cors(valid)
        for key, val in [('origins', ['https://other.example']), ('methods', ['GET','HEAD']), ('headers', ['x-other'])]:
            bad = {'rules': [{'allowed': dict(valid['rules'][0]['allowed'], **{key: val}), 'exposeHeaders': ['ETag']}]}
            with self.subTest(key=key), self.assertRaises(p.CheckError): p.check_cors(bad)
        bad = {'rules': [{'allowed': valid['rules'][0]['allowed'], 'exposeHeaders': []}]}
        with self.assertRaises(p.CheckError): p.check_cors(bad)
        split = {'rules': [{'allowed': dict(valid['rules'][0]['allowed'], methods=['GET','HEAD']), 'exposeHeaders': ['ETag']}, {'allowed': dict(valid['rules'][0]['allowed'], methods=['PUT']), 'exposeHeaders':['ETag']}]}
        with self.assertRaises(p.CheckError): p.check_cors(split)

    def test_authoritative_dns_requires_unique_target_and_authority(self):
        names=['dns11.example.net.','dns12.example.net.']
        def dig(server, name, rrtype, short=False):
            if rrtype == 'NS': return '\n'.join(names)+'\n'
            answers = {'A':f'{p.HOST}. 600 IN A {p.TARGET}\n','AAAA':'','CNAME':''}[rrtype]
            return ';; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: 1\n;; flags: qr aa; QUERY: 1\n'+answers
        with mock.patch.object(p,'dig_query',side_effect=dig), mock.patch.object(p.socket,'getaddrinfo',return_value=[(2,1,6,'',(p.TARGET,443))]): p.check_authoritative_dns()
        for bad in [f'{p.HOST}. 600 IN A 192.0.2.1\n', f'{p.HOST}. 600 IN A {p.TARGET}\n{p.HOST}. 600 IN A 192.0.2.2\n']:
            raw=';; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: 1\n;; flags: qr aa; QUERY: 1\n'+bad
            with self.assertRaises(p.CheckError): p.check_authoritative_answers(raw,'A')
        with self.assertRaises(p.CheckError): p.check_authoritative_answers(';; status: NOERROR\n;; flags: qr rd;\n','A')
        with self.assertRaises(p.CheckError): p.check_authoritative_answers(';; status: NOERROR\n;; flags: qr aa;\n'+p.HOST+'. 600 IN CNAME wrong.example.\n','CNAME')

    def test_dns_resolver_disagreement_fails_closed(self):
        replies=['dns11.example.net.\ndns12.example.net.\n','dns11.example.net.\ndns12.example.net.\n','dns99.example.net.\ndns98.example.net.\n']
        with mock.patch.object(p,'dig_query',side_effect=replies):
            with self.assertRaises(p.CheckError): p.check_authoritative_dns()

    def test_host_deploy_never_reads_available_memory(self):
        from types import SimpleNamespace
        def run(cmd, **kwargs):
            return SimpleNamespace(stdout={'ip':p.TARGET+'/32','docker':'/var/lib/docker true','nginx':''}[cmd[0]],returncode=0)
        with mock.patch.object(p.os,'geteuid',return_value=0), mock.patch.object(p.os,'uname',return_value=SimpleNamespace(machine='x86_64')), mock.patch.object(p.subprocess,'run',side_effect=run), mock.patch.object(p.pathlib.Path,'read_text',side_effect=AssertionError('deployment must not inspect host memory')), mock.patch.object(p.shutil,'disk_usage',return_value=SimpleNamespace(free=3*1024**3)), mock.patch.object(p,'https_marker') as https:
            p.host_checks()
            self.assertEqual(https.call_count,2)
            with mock.patch.object(p.shutil,'disk_usage',return_value=SimpleNamespace(free=1024)):
                with self.assertRaises(p.CheckError): p.host_checks()

    def test_bad_management_token_never_silently_falls_back(self):
        app={'R2_BUCKET':'self-storage'}
        cf={'CF_ACCOUNT_ID':'a'*32,'CF_API_TOKEN':'x'*32}
        with mock.patch.object(p,'cf_get',side_effect=p.CheckError('denied')), mock.patch.object(p,'check_attestation') as att:
            with self.assertRaises(p.CheckError): p.check_cloud(app,cf)
            att.assert_not_called()

    def test_cloudflare_only_checks_r2_not_dns(self):
        rule={'rules':[{'allowed':{'origins':[p.ORIGIN],'methods':['GET','HEAD','PUT'],'headers':['Content-Type']},'exposeHeaders':['ETag']}]}
        cf={'CF_ACCOUNT_ID':'a'*32,'CF_API_TOKEN':'x'*32}; app={'R2_BUCKET':'self-storage'}
        with mock.patch.object(p,'cf_get',side_effect=[{'result':rule},{'result':{'enabled':False}},{'result':{'domains':[]}}]) as api:
            p.check_cloud(app,cf)
            self.assertEqual(api.call_count,3)
            self.assertTrue(all('/r2/buckets/' in c.args[0] for c in api.call_args_list))

    def test_envs_check_matching_passwords_and_origin(self):
        app = {'APP_DATABASE_PASSWORD':'z'*32, 'ADMIN_INITIAL_PASSWORD':'a'*20, 'DEMO_INITIAL_PASSWORD':'b'*20, 'R2_ENDPOINT':'https://'+'a'*32+'.r2.cloudflarestorage.com', 'R2_REGION':'auto', 'R2_BUCKET':'self-storage-test', 'R2_ACCESS_KEY_ID':'c'*32, 'R2_SECRET_ACCESS_KEY':'d'*64}
        db = {'APP_DATABASE_PASSWORD':'z'*32, 'POSTGRES_PASSWORD':'y'*32}
        cf = {'CF_ACCOUNT_ID':'a'*32, 'CF_API_TOKEN':'c'*40}
        p.check_envs(app, db, cf)
        p.check_envs(app, db, {k:v for k,v in cf.items() if k != 'CF_API_TOKEN'})
        for value in ('1', str(10000*16*1024*1024)):
            p.check_envs(dict(app,MAX_UPLOAD_BYTES=value),db,cf)
        for value in ('0','-1','1.5',str(10000*16*1024*1024+1)):
            with self.subTest(upload_limit=value), self.assertRaises(p.CheckError): p.check_envs(dict(app,MAX_UPLOAD_BYTES=value),db,cf)
        for which, key, value in [('db','APP_DATABASE_PASSWORD','different'), ('app','R2_ENDPOINT','https://other.example'), ('app','ADMIN_INITIAL_PASSWORD','CHANGE_ME'), ('cf','CF_ACCOUNT_ID','bad')]:
            copies = {'app':dict(app),'db':dict(db),'cf':dict(cf)}
            copies[which][key] = value
            with self.subTest(key=key), self.assertRaises(p.CheckError): p.check_envs(copies['app'],copies['db'],copies['cf'])

if __name__ == '__main__': unittest.main(verbosity=2)
