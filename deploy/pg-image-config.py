#!/usr/bin/env python3
import pathlib, sys
import preflight
try:
    image=preflight.read_env(pathlib.Path('/etc/self-storage/postgres-image.env'))
    preflight.check_pg_image_config(image)
    print(image['SELF_STORAGE_POSTGRES_IMAGE'], image['SELF_STORAGE_POSTGRES_IMAGE_ID'])
except preflight.CheckError:
    print('PostgreSQL 专属镜像配置无效', file=sys.stderr); sys.exit(1)
