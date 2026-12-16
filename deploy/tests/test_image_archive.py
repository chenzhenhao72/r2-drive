import hashlib, importlib.util, io, json, pathlib, subprocess, tarfile, tempfile, unittest
ROOT = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('archive', ROOT / 'verify-image-archive.py')
a = importlib.util.module_from_spec(spec)
if (ROOT / 'verify-image-archive.py').exists(): spec.loader.exec_module(a)

def archive(path, tags=None, arch='amd64', symlink=False, foreign_index=False, labels=None):
    tags = ['self-storage-app:release'] if tags is None else tags
    with tarfile.open(path, 'w') as tar:
        for name, obj in [('manifest.json', [{'Config':'config.json','RepoTags':tags,'Layers':[]}]), ('config.json', {'architecture':arch,'os':'linux','config':{'Labels':labels if labels is not None else {'io.r2drive.self-storage.lifecycle':'logical-retention-v1'}}})]:
            data=json.dumps(obj).encode(); t=tarfile.TarInfo(name); t.size=len(data); tar.addfile(t,io.BytesIO(data))
        if foreign_index:
            data=json.dumps({'schemaVersion':2,'manifests':[{'annotations':{'io.containerd.image.name':'docker.io/library/other:latest','org.opencontainers.image.ref.name':'latest'}}]}).encode(); t=tarfile.TarInfo('index.json'); t.size=len(data); tar.addfile(t,io.BytesIO(data))
        if symlink:
            t=tarfile.TarInfo('bad'); t.type=tarfile.SYMTYPE; t.linkname='/etc/passwd'; tar.addfile(t)

class ArchiveTests(unittest.TestCase):
    def setUp(self): self.assertTrue((ROOT/'verify-image-archive.py').exists(),'archive guard is missing')
    def test_application_archive_requires_exact_lifecycle_label(self):
        with tempfile.TemporaryDirectory() as tmp:
            f=pathlib.Path(tmp)/'image.tar'
            for labels in ({}, {'io.r2drive.self-storage.lifecycle':'physical-delete'}, {'io.r2drive.self-storage.lifecycle':'logical-retention-v2'}):
                archive(f,labels=labels)
                with self.subTest(labels=labels), self.assertRaises(a.ArchiveError): a.verify(f)
            archive(f); a.verify(f)

    def test_oci_index_must_reference_the_same_config_that_was_checked(self):
        with tempfile.TemporaryDirectory() as tmp:
            f=pathlib.Path(tmp)/'image.tar'
            valid={'architecture':'amd64','os':'linux','config':{'Labels':{'io.r2drive.self-storage.lifecycle':'logical-retention-v1'}}}
            cfg=json.dumps(valid).encode()
            oci=json.dumps({'schemaVersion':2,'config':{'digest':'sha256:'+'0'*64}}).encode()
            digest=hashlib.sha256(oci).hexdigest()
            index={'schemaVersion':2,'manifests':[{'digest':'sha256:'+digest,'annotations':{'io.containerd.image.name':'docker.io/library/self-storage-app:release','org.opencontainers.image.ref.name':'release'}}]}
            entries={'manifest.json':json.dumps([{'Config':'config.json','RepoTags':['self-storage-app:release'],'Layers':[]}]).encode(),'config.json':cfg,'index.json':json.dumps(index).encode(),'blobs/sha256/'+digest:oci}
            with tarfile.open(f,'w') as t:
                for name,data in entries.items():
                    info=tarfile.TarInfo(name);info.size=len(data);t.addfile(info,io.BytesIO(data))
            with self.assertRaises(a.ArchiveError): a.verify(f)

    def test_archive_cli_returns_only_verified_image_config_id(self):
        with tempfile.TemporaryDirectory() as tmp:
            f=pathlib.Path(tmp)/'image.tar'; archive(f)
            with tarfile.open(f,'r') as t: expected='sha256:'+hashlib.sha256(t.extractfile('config.json').read()).hexdigest()
            r=subprocess.run(['python3',str(ROOT/'verify-image-archive.py'),str(f),'--print-image-id'],capture_output=True,text=True)
            self.assertEqual(r.returncode,0,r.stderr); self.assertEqual(r.stdout.strip(),expected)

    def test_only_one_expected_linux_amd64_tag(self):
        with tempfile.TemporaryDirectory() as tmp:
            f=pathlib.Path(tmp)/'image.tar'; archive(f); a.verify(f)
            for kwargs in [{'tags':['other:latest']},{'tags':['self-storage-app:release','other:latest']},{'arch':'arm64'},{'symlink':True},{'foreign_index':True}]:
                archive(f,**kwargs)
                with self.subTest(kwargs=kwargs), self.assertRaises(a.ArchiveError): a.verify(f)
if __name__=='__main__': unittest.main(verbosity=2)
