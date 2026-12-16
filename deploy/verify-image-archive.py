#!/usr/bin/env python3
"""Inspect docker-save metadata without extracting; allow only one dedicated tag."""
import argparse
import hashlib
import json
import pathlib
import re
import sys
import tarfile

class ArchiveError(Exception): pass

def verify(path, tag='self-storage-app:release', image_id=None):
    if tag != 'self-storage-app:release':
        if not image_id or not re.fullmatch(r'sha256:[0-9a-f]{64}', image_id) or not re.fullmatch(r'self-storage-postgres:18\.[0-9]+(?:\.[0-9]+)?-[a-f0-9]{12}', tag) or not tag.endswith('-'+image_id[7:19]):
            raise ArchiveError('只接受与镜像 ID 对应的专属 PostgreSQL 标签')
    try:
        with tarfile.open(path, 'r:*') as archive:
            members = archive.getmembers()
            if any(m.issym() or m.islnk() or m.name.startswith('/') or '..' in pathlib.PurePosixPath(m.name).parts for m in members):
                raise ArchiveError('镜像归档含不安全路径或链接')
            by_name = {m.name: m for m in members}
            if len(by_name) != len(members): raise ArchiveError('镜像归档有重复路径')
            manifest_file = by_name.get('manifest.json')
            if not manifest_file or not manifest_file.isfile() or manifest_file.size > 1024 * 1024:
                raise ArchiveError('镜像清单不存在或过大')
            manifest = json.load(archive.extractfile(manifest_file))
            if not isinstance(manifest, list) or len(manifest) != 1 or manifest[0].get('RepoTags') != [tag]:
                raise ArchiveError('镜像必须且只能包含指定的本项目标签')
            config_file = by_name.get(manifest[0].get('Config'))
            if not config_file or not config_file.isfile() or config_file.size > 8 * 1024 * 1024:
                raise ArchiveError('镜像配置不存在或过大')
            config_bytes = archive.extractfile(config_file).read()
            config = json.loads(config_bytes)
            if config.get('os') != 'linux' or config.get('architecture') != 'amd64':
                raise ArchiveError('镜像必须为 linux/amd64')
            actual_id = 'sha256:'+hashlib.sha256(config_bytes).hexdigest()
            if tag == 'self-storage-app:release':
                labels = (config.get('config') or {}).get('Labels') or {}
                if not isinstance(labels,dict) or labels.get('io.r2drive.self-storage.lifecycle') != 'logical-retention-v1':
                    raise ArchiveError('应用镜像缺少 logical-retention-v1 生命周期能力标记')
            if image_id and actual_id != image_id:
                raise ArchiveError('镜像内容 ID 与配置不一致')
            repo = by_name.get('repositories')
            if repo:
                if not repo.isfile() or repo.size > 1024 * 1024: raise ArchiveError('镜像标签清单无效')
                repos = json.load(archive.extractfile(repo))
                actual = [name+':'+tag_name for name, tags in repos.items() for tag_name in tags]
                if actual != [tag]: raise ArchiveError('镜像归档包含额外标签')
            index = by_name.get('index.json')
            if index:
                if not index.isfile() or index.size > 1024 * 1024: raise ArchiveError('OCI 索引无效')
                items = json.load(archive.extractfile(index)).get('manifests', [])
                if len(items) != 1: raise ArchiveError('OCI 索引含额外镜像')
                annotations = items[0].get('annotations', {})
                if annotations.get('io.containerd.image.name') not in (tag, 'docker.io/library/'+tag) or annotations.get('org.opencontainers.image.ref.name') != tag.rsplit(':',1)[1]:
                    raise ArchiveError('OCI 索引包含非本项目标签')
                digest=items[0].get('digest','')
                if not re.fullmatch(r'sha256:[a-f0-9]{64}',digest): raise ArchiveError('OCI 清单摘要无效')
                blob=by_name.get('blobs/sha256/'+digest[7:])
                if not blob or not blob.isfile() or blob.size>8*1024*1024: raise ArchiveError('OCI 清单不存在或过大')
                blob_bytes=archive.extractfile(blob).read()
                if 'sha256:'+hashlib.sha256(blob_bytes).hexdigest()!=digest: raise ArchiveError('OCI 清单摘要不匹配')
                oci_manifest=json.loads(blob_bytes)
                if (oci_manifest.get('config') or {}).get('digest')!=actual_id: raise ArchiveError('OCI 索引与已核验镜像配置不一致')
            return actual_id
    except (OSError, ValueError, TypeError, AttributeError, KeyError, tarfile.TarError) as e:
        raise ArchiveError('镜像归档格式不正确') from e

if __name__ == '__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('archive')
    parser.add_argument('--tag', default='self-storage-app:release')
    parser.add_argument('--image-id')
    parser.add_argument('--print-image-id',action='store_true')
    args=parser.parse_args()
    try:
        actual_id=verify(args.archive,args.tag,args.image_id)
        if args.print_image_id: print(actual_id)
        else: print('镜像归档标签、ID 及架构: 通过' if args.image_id else '镜像归档标签及架构: 通过')
    except ArchiveError as e:
        print('镜像归档检查停止: ' + str(e), file=sys.stderr); sys.exit(1)
