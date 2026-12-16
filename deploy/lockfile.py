#!/usr/bin/env python3
"""Reject old/inconsistent dependency locks before building an image."""
import hashlib, json, pathlib, sys

def validate_lock(root):
    root=pathlib.Path(root)
    lock_bytes=(root/'package-lock.json').read_bytes()
    lock=json.loads(lock_bytes)
    server=json.loads((root/'server/package.json').read_bytes())
    versions=(server['dependencies']['@fastify/static'],lock['packages']['server']['dependencies']['@fastify/static'],lock['packages']['node_modules/@fastify/static']['version'])
    if versions != ('10.1.10','10.1.10','10.1.10'):
        raise ValueError('lock contains old or inconsistent @fastify/static')
    return hashlib.sha256(lock_bytes).hexdigest()

if __name__=='__main__':
    try:
        if len(sys.argv)!=2: raise ValueError('root required')
        print(validate_lock(sys.argv[1]))
    except (OSError,KeyError,TypeError,ValueError):
        print('依赖锁未固定到 @fastify/static 10.1.10，停止镜像构建',file=sys.stderr); sys.exit(1)
