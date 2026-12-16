#!/usr/bin/env python3
"""Fingerprint runtime Docker build inputs, excluding generated/private files."""
import fnmatch, hashlib, os, pathlib, sys

SKIP_DIRS={'.git','node_modules','dist','.handoff-backup','.privacy-fix','__pycache__','coverage','playwright-report','test-results','artifacts','.superpowers','.runtime','.aws','.ssh'}
SKIP_PATTERNS=('*.env','*.pem','*.key','*.dump','*.tar','*.log','*.pyc','*.patch','*verification*','.npmrc','.DS_Store')

def include(name):
    if name=='.env' or (name.startswith('.env.') and name!='.env.example'): return False
    return not any(fnmatch.fnmatch(name,p) for p in SKIP_PATTERNS)

def source_hash(root):
    root=pathlib.Path(root)
    fixed=['Dockerfile','.dockerignore','package.json','package-lock.json','deploy/start.mjs','deploy/healthcheck.cjs']
    files=[root/x for x in fixed]
    for tree in ('server','web'):
        for base, dirs, names in os.walk(root/tree,followlinks=False):
            dirs[:]=sorted(x for x in dirs if x not in SKIP_DIRS)
            files.extend(pathlib.Path(base)/name for name in sorted(names) if include(name))
    h=hashlib.sha256()
    for p in sorted(files,key=lambda x:str(x.relative_to(root))):
        h.update(str(p.relative_to(root)).encode()+b'\0')
        if p.is_symlink(): h.update(b'L'+os.readlink(p).encode())
        else:
            h.update(b'F')
            with p.open('rb') as f:
                for block in iter(lambda:f.read(1024*1024),b''): h.update(block)
        h.update(b'\0')
    return h.hexdigest()

if __name__=='__main__':
    try:
        if len(sys.argv)!=2: raise ValueError()
        print(source_hash(sys.argv[1]))
    except (OSError,ValueError): print('源码指纹生成失败',file=sys.stderr); sys.exit(1)
