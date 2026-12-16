"""Exercise the exact rollback script with no network or Docker socket."""
import pathlib, subprocess, tempfile, unittest

ROOT=pathlib.Path(__file__).resolve().parents[2]
class ChatRollback(unittest.TestCase):
    def test_only_app_recreated_and_reference_settings_remain(self):
        with tempfile.TemporaryDirectory() as d:
            f=pathlib.Path(d)
            app_id='sha256:'+64*'b'
            mock={
              'docker': '''case "$1 $2" in
"ps -aq") case "$*" in *project=selfstorage*) ;; *service=app*) echo appid;; *project=self-storage*) echo appid;; esac;;
"volume inspect"|"network inspect") exit 1;;
"inspect -f") case "$*" in *State.Running*) echo true;; *Config.Labels*) echo managed;; *'.Image'*) echo IMAGEID;; *) exit 1;; esac;;
*) exit 1;; esac'''.replace('IMAGEID',app_id),
              'docker-compose': '''case "$*" in 'version --short') echo 1.29.2;; *'config -q') :;; *'up -d --no-deps --force-recreate app') echo "$SELF_STORAGE_IMAGE" > /fixture/used;; *) exit 1;; esac''',
              'python3': '''case "$1" in *pg-image-config.py) echo 'self-storage-postgres:18.6-bbbbbbbbbbbb IMAGEID';; -c) cat >/dev/null;; *) exit 1;; esac'''.replace('IMAGEID',app_id),
              'curl': 'echo ready',
            }
            for name,src in mock.items():
                p=f/name;p.write_text('#!/bin/sh\n'+src+'\n');p.chmod(0o755)
            cmd="""set -eu; umask 077; mkdir -m 700 /etc/self-storage
cd /etc/self-storage
printf '%s\\n' CHAT_ENABLED=true R2_BUCKET=untouched > expected
cat expected > app.env
printf '%s\\n' CHAT_V2_ENABLED=true CHAT_V2_USERS=test-a,test-b >>app.env
cp app.env original
PATH=/fixture:$PATH bash /repo/deploy/disable-chat-v2.sh --apply
cmp app.env expected
cmp app.env.before-disable-v2.* original
"""
            r=subprocess.run(['docker','run','--rm','--network','none','--platform','linux/amd64','-v',str(ROOT/'deploy')+':/repo/deploy:ro','-v',d+':/fixture','--entrypoint','bash','node:24.20.0-bookworm-slim','-c',cmd],capture_output=True,text=True)
            self.assertEqual(r.returncode,0,r.stderr)
            self.assertEqual((f/'used').read_text().strip(),app_id)
