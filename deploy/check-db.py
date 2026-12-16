#!/usr/bin/env python3
"""Check the non-superuser and configured password without argv/log disclosure."""
import pathlib
import subprocess
import sys
import preflight

if len(sys.argv) != 2:
    sys.exit(2)
try:
    app = preflight.read_env(pathlib.Path('/etc/self-storage/app.env'))
    sql = ("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='self_storage' AND rolcanlogin "
           "AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls) "
           "AND EXISTS (SELECT 1 FROM pg_database d JOIN pg_roles r ON r.oid=d.datdba "
           "WHERE d.datname='self_storage' AND r.rolname='self_storage');")
    role = subprocess.run(['docker','exec',sys.argv[1],'psql','-XAt','-v','ON_ERROR_STOP=1','-U','bootstrap_admin','-d','postgres','-c',sql],capture_output=True,text=True,timeout=12)
    cmd = 'IFS= read -r p; export PGPASSWORD="$p"; exec psql -XAt -v ON_ERROR_STOP=1 -h 127.0.0.1 -U self_storage -d self_storage -c "SELECT current_user"'
    login = subprocess.run(['docker','exec','-i',sys.argv[1],'sh','-c',cmd],input=app['APP_DATABASE_PASSWORD']+'\n',capture_output=True,text=True,timeout=12)
    if role.returncode or role.stdout.strip() != 't' or login.returncode or login.stdout.strip() != 'self_storage':
        raise preflight.CheckError('专用数据库权限或账号连接检查失败')
except (preflight.CheckError, OSError, KeyError, subprocess.SubprocessError):
    print('专用数据库检查未通过', file=sys.stderr); sys.exit(1)
print('专用数据库和非超级用户连接: 通过')
