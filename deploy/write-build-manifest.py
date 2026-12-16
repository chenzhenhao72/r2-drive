#!/usr/bin/env python3
import datetime, hashlib, json, pathlib, re, sys
BASE='node:24.20.0-bookworm-slim@sha256:6642ef280aebc09c4541bee0b15c9f89f0f3f3c247ddee79ae1d37eddfdcbbaa'

def write_manifest(archive, output, image_id, base_id, lock_sha, source_sha):
    if not all(re.fullmatch(r'sha256:[0-9a-f]{64}', x) for x in (image_id,base_id)):
        raise ValueError('invalid image id')
    if not all(re.fullmatch(r'[0-9a-f]{64}',x) for x in (lock_sha,source_sha)): raise ValueError('invalid source or dependency lock hash')
    h=hashlib.sha256()
    with open(archive,'rb') as src:
        for part in iter(lambda:src.read(1024*1024), b''): h.update(part)
    result={'schemaVersion':1,'builtAtUtc':datetime.datetime.now(datetime.timezone.utc).isoformat(),
            'platform':'linux/amd64','image':'self-storage-app:release','imageId':image_id,
            'baseImage':BASE,'baseImageId':base_id,'dependencyLockSha256':lock_sha,'sourceSha256':source_sha,'fastifyStaticVersion':'10.1.10',
            'artifact':{'name':pathlib.Path(archive).name,'sha256':h.hexdigest()}}
    pathlib.Path(output).write_text(json.dumps(result,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')

if __name__ == '__main__':
    if len(sys.argv)!=7: print('usage: write-build-manifest.py ARCHIVE OUTPUT IMAGE_ID BASE_ID LOCK_SHA256 SOURCE_SHA256',file=sys.stderr); sys.exit(2)
    try: write_manifest(*sys.argv[1:])
    except (OSError, ValueError): print('构建清单生成失败',file=sys.stderr); sys.exit(1)
