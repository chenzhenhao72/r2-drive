#!/usr/bin/env python3
"""Fail-closed production checks. Never echo credentials or API response bodies."""
import json
import datetime
import hashlib
import os
import pathlib
import re
import shutil
import socket
import stat
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

HOST = 'drive.example.com'
ZONE = 'example.com'
ORIGIN = 'https://' + HOST
TARGET = '192.0.2.42'
UPLOAD_FLAGS = {'UPLOAD_DIAGNOSTIC_USERS', 'UPLOAD_RECOVERY_USERS'}
CHAT_BUCKET_KEYS = {'CHAT_R2_BUCKET', 'CHAT_R2_ACCESS_KEY_ID', 'CHAT_R2_SECRET_ACCESS_KEY'}
V2_KEYS = {'CHAT_V2_ENABLED', 'CHAT_V2_USERS', 'CHAT_TURN_URLS', 'CHAT_TURN_SECRET'}
TURN_URL = r'turns?:[A-Za-z0-9.-]+(?::[0-9]{1,5})?(?:\?transport=(?:tcp|udp))?'
USERNAME = r'[A-Za-z0-9_.@+-]{1,255}'

class CheckError(Exception):
    pass

def fail(message):
    raise CheckError(message)

def read_env(path, owner=0):
    path = pathlib.Path(path)
    try:
        st, parent = path.lstat(), path.parent.stat()
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != owner or st.st_mode & 0o077
                or parent.st_uid != owner or parent.st_mode & 0o077):
            fail('配置文件及目录必须由运行用户拥有，且禁止组和其他用户访问')
        content = path.read_text(encoding='utf-8')
    except (OSError, UnicodeError):
        fail('配置文件不可读或不存在')
    values = {}
    for line in content.splitlines():
        if not line or line.startswith('#'):
            continue
        key, separator, value = line.partition('=')
        ordinary = re.fullmatch(r'[A-Za-z0-9_./:@-]+', value)
        upload_list = value in ('', '*') or (len(value) <= 4096 and re.fullmatch(fr'{USERNAME}(?:,{USERNAME})*', value))
        valid = upload_list if key in UPLOAD_FLAGS else ordinary
        if key == 'CHAT_V2_USERS':
            valid = len(value) <= 4096 and re.fullmatch(fr'{USERNAME}(?:,{USERNAME})*', value)
        if key == 'CHAT_TURN_URLS':
            valid = len(value) <= 1024 and re.fullmatch(fr'{TURN_URL}(?:,{TURN_URL})*', value)
        if not separator or not re.fullmatch(r'[A-Z][A-Z0-9_]*', key) or not valid:
            fail('配置格式不合法：只接受 KEY=字面值，禁止空格、引号和变量展开')
        if key in values or 'CHANGE_ME' in value.upper():
            fail('配置项重复或仍含占位符')
        values[key] = value
    return values

def check_envs(app, db, cf):
    app_keys = {'APP_DATABASE_PASSWORD','ADMIN_INITIAL_PASSWORD','DEMO_INITIAL_PASSWORD','R2_ENDPOINT','R2_REGION','R2_BUCKET','R2_ACCESS_KEY_ID','R2_SECRET_ACCESS_KEY'}
    if not app_keys <= set(app) <= app_keys | {'MAX_UPLOAD_BYTES', 'CHAT_ENABLED'} | UPLOAD_FLAGS | CHAT_BUCKET_KEYS | V2_KEYS or set(db) != {'APP_DATABASE_PASSWORD','POSTGRES_PASSWORD'} or set(cf) not in ({'CF_ACCOUNT_ID'}, {'CF_ACCOUNT_ID','CF_API_TOKEN'}):
        fail('环境文件变量名缺失或包含不允许的额外变量')
    chat_flag = app.get('CHAT_ENABLED', 'false')
    if chat_flag not in ('true', 'false'):
        fail('CHAT_ENABLED 只接受 true 或 false')
    if app.get('CHAT_V2_ENABLED', 'false') not in ('false','true'):
        fail('新版聊天开关格式错误')
    canary = app.get('CHAT_V2_USERS')
    if canary is not None and not re.fullmatch(fr'{USERNAME}(?:,{USERNAME})*', canary):
        fail('新版聊天测试账号名单无效')
    if canary or app.get('CHAT_V2_ENABLED') == 'true':
        if chat_flag != 'true':
            fail('请先启用基础聊天')
        if not {'CHAT_TURN_URLS','CHAT_TURN_SECRET'} <= app.keys():
            fail('正式环境启用设备传输前请配置独立 TURN 中继')
    if {'CHAT_TURN_URLS','CHAT_TURN_SECRET'} & app.keys():
        if (not re.fullmatch(fr'{TURN_URL}(?:,{TURN_URL})*', app.get('CHAT_TURN_URLS',''))
                or not re.fullmatch('[A-Za-z0-9_-]{32,128}', app.get('CHAT_TURN_SECRET',''))):
            fail('中继地址或中继密钥不完整')
        if app['CHAT_TURN_SECRET'] in [app[k] for k in app if k != 'CHAT_TURN_SECRET'] + list(db.values()) + list(cf.values()):
            fail('中继密钥必须独立')
    if CHAT_BUCKET_KEYS & app.keys():
        if not CHAT_BUCKET_KEYS <= app.keys() or 'CF_API_TOKEN' not in cf:
            fail('聊天需要独立桶、独立凭据及 Cloudflare 只读管理 Token')
        if (not re.fullmatch(r'[a-z0-9][a-z0-9-]{1,61}[a-z0-9]', app['CHAT_R2_BUCKET'])
                or app['CHAT_R2_BUCKET'] == app['R2_BUCKET']
                or any(len(app['CHAT_' + k]) < 16 or app['CHAT_' + k] == app[k]
                       for k in ('R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'))):
            fail('聊天桶或独立凭据无效')
    if 'MAX_UPLOAD_BYTES' in app:
        raw = app['MAX_UPLOAD_BYTES']
        if not re.fullmatch(r'[0-9]+',raw) or not 1 <= int(raw) <= 10000 * 16 * 1024 * 1024:
            fail('MAX_UPLOAD_BYTES 必须为正整数，且不得超过 10000 个 16 MiB 分片')
    if any(len(app[k]) < 16 for k in ('ADMIN_INITIAL_PASSWORD','DEMO_INITIAL_PASSWORD','APP_DATABASE_PASSWORD')) or len(db['POSTGRES_PASSWORD']) < 24:
        fail('初始口令或数据库口令长度不足')
    if app['APP_DATABASE_PASSWORD'] != db['APP_DATABASE_PASSWORD'] or app['APP_DATABASE_PASSWORD'] == db['POSTGRES_PASSWORD']:
        fail('数据库应用口令不一致或与管理员口令相同')
    if app['ADMIN_INITIAL_PASSWORD'] == app['DEMO_INITIAL_PASSWORD']:
        fail('两个初始用户口令必须不同')
    if not re.fullmatch(r'[a-fA-F0-9]{32}', cf['CF_ACCOUNT_ID']):
        fail('Cloudflare 账户 ID 格式不正确')
    if ('CF_API_TOKEN' in cf and len(cf['CF_API_TOKEN']) < 16) or len(app['R2_ACCESS_KEY_ID']) < 16 or len(app['R2_SECRET_ACCESS_KEY']) < 16:
        fail('Cloudflare 或 R2 凭据长度不足')
    if app['R2_ENDPOINT'] != 'https://' + cf['CF_ACCOUNT_ID'].lower() + '.r2.cloudflarestorage.com' or app['R2_REGION'] != 'auto':
        fail('R2 端点或 region 与 Cloudflare 账户不一致')
    if not re.fullmatch(r'[a-z0-9][a-z0-9-]{1,61}[a-z0-9]', app['R2_BUCKET']):
        fail('R2 桶名格式不正确')

def check_pg_image_config(config):
    if set(config) != {'SELF_STORAGE_POSTGRES_IMAGE','SELF_STORAGE_POSTGRES_IMAGE_ID'}:
        fail('PostgreSQL 镜像配置变量不完整')
    image_id = config['SELF_STORAGE_POSTGRES_IMAGE_ID']
    if not re.fullmatch(r'sha256:[a-f0-9]{64}', image_id):
        fail('PostgreSQL 镜像 ID 不正确')
    image = config['SELF_STORAGE_POSTGRES_IMAGE']
    if not re.fullmatch(r'self-storage-postgres:18\.[0-9]+(?:\.[0-9]+)?-[a-f0-9]{12}', image) or not image.endswith('-' + image_id[7:19]):
        fail('PostgreSQL 镜像必须使用带 ID 前缀的本项目专属标签')

def check_cors(result):
    if not isinstance(result,dict) or not isinstance(result.get('rules'),list):
        fail('R2 CORS 状态不完整')
    for rule in result['rules']:
        if not isinstance(rule,dict) or not isinstance(rule.get('allowed'),dict): continue
        allowed = rule.get('allowed', {})
        origins = allowed.get('origins', [])
        raw_methods, raw_headers, raw_exposed = allowed.get('methods', []), allowed.get('headers', []), rule.get('exposeHeaders', [])
        if not all(isinstance(x,list) and all(isinstance(v,str) for v in x) for x in (origins,raw_methods,raw_headers,raw_exposed)): continue
        methods = set(raw_methods)
        headers = {v.lower() for v in raw_headers}
        exposed = {v.lower() for v in raw_exposed}
        if (ORIGIN in origins and {'GET','HEAD','PUT'} <= methods
                and ('*' in headers or 'content-type' in headers) and 'etag' in exposed):
            return
    fail('R2 CORS 未在同一规则中满足来源、GET/HEAD/PUT、Content-Type 和 ETag')

def dig_query(server, name, rrtype, short=False):
    cmd=['dig','+time=3','+tries=1']
    if server: cmd.append('@'+server)
    cmd += ['+short'] if short else ['+norecurse','+noall','+comments','+answer']
    try:
        result=subprocess.run(cmd+[name,rrtype],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True,timeout=8,check=True)
        return result.stdout
    except (OSError,subprocess.SubprocessError): fail('DNS 查询失败')

def check_authoritative_answers(output, rrtype):
    if not re.search(r'status:\s*NOERROR\b',output) or not re.search(r'flags:[^;]*\baa\b',output):
        fail('DNS 权威查询失败或响应不具权威标记')
    records=[]
    for line in output.splitlines():
        if not line.strip() or line.lstrip().startswith(';'): continue
        fields=line.split()
        if len(fields)<5 or fields[0].rstrip('.').lower()!=HOST or fields[2].upper()!='IN':
            fail('DNS 权威应答格式异常或含别名')
        records.append((fields[3].upper(),fields[4].rstrip('.')))
    if rrtype=='A':
        if records != [('A',TARGET)]: fail('权威 DNS 必须仅有一条指向目标的 A 记录')
    elif records:
        fail('目标域名存在额外 AAAA 或 CNAME 记录')

def check_authoritative_dns():
    sets=[]
    for resolver in (None,'1.1.1.1','8.8.8.8'):
        values={s.rstrip('.').lower() for s in dig_query(resolver,ZONE,'NS',True).splitlines() if s.strip()}
        if not 2 <= len(values) <= 10 or any(not re.fullmatch(r'[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?',v) or '.' not in v for v in values):
            fail('权威 NS 发现失败')
        sets.append(values)
    if not all(x == sets[0] for x in sets[1:]): fail('递归解析器的权威 NS 不一致')
    for ns in sorted(sets[0]):
        for rrtype in ('A','AAAA','CNAME'):
            check_authoritative_answers(dig_query(ns,HOST,rrtype),rrtype)
    try:
        addresses={r[4][0] for r in socket.getaddrinfo(HOST,443,socket.AF_INET,socket.SOCK_STREAM)}
    except OSError: fail('公网 DNS 解析失败')
    if addresses != {TARGET}: fail('公网 DNS 与权威 A 记录不一致或尚未生效')
    print('权威 DNS 唯一 A、无 AAAA/CNAME 及公网解析: 通过')

def check_private_bucket(managed, custom):
    if not isinstance(managed, dict) or managed.get('enabled') is not False:
        fail('R2 开发域名必须明确关闭')
    if not isinstance(custom, dict) or not isinstance(custom.get('domains'), list):
        fail('R2 自定义域名状态不完整')
    if any(not isinstance(x,dict) or x.get('enabled') is not False for x in custom['domains']):
        fail('R2 自定义域名必须全部关闭')

def check_ax_evidence(name, data, app, cf, record, now, checked):
    text = data.decode('utf-8')
    header, separator, body = text.partition('\n')
    if not separator or not header.startswith('Captured-At-UTC: '):
        fail('AX 证据缺少 UTC 采集时间')
    captured = datetime.datetime.fromisoformat(header.removeprefix('Captured-At-UTC: ').replace('Z','+00:00'))
    if captured.utcoffset() != datetime.timedelta(0) or not -30 <= (now-captured).total_seconds() <= 600 or (captured-checked).total_seconds() > 30:
        fail('AX 快照采集时间不合格')
    low = body.lower()
    if 'axwebarea' not in low or 'dash.cloudflare.com' not in low or cf['CF_ACCOUNT_ID'].lower() not in low:
        fail('AX 证据缺少 Cloudflare 页面或目标账户')
    lines = body.splitlines()
    if app['R2_BUCKET'].lower() not in low: fail('AX 证据缺少目标桶')
    if name == 'cors.ax.txt':
        if ORIGIN not in body or not all(re.search(r'\b'+m+r'\b',body,re.I) for m in ('GET','HEAD','PUT','ETag')) or not (re.search('content-type',body,re.I) or '*' in body):
            fail('AX CORS 规则不完整')
    else:
        def nearby(label, status):
            return any(re.search(label,line,re.I) and re.search(status,re.sub(r'\(disabled\)','', '\n'.join(lines[i:i+8]),flags=re.I),re.I) for i,line in enumerate(lines))
        if not nearby(r'r2\.dev|public development|公共开发|公开开发',r'\bdisabled\b|not enabled|已禁用|已对此存储桶禁用|未启用|已关闭'):
            fail('AX 未显示开发域名已关闭')
        if not nearby(r'custom domains?|自定义域',r'\bnone\b|no domains|no custom|没有|未添加|未设置|未连接|无自定义'):
            fail('AX 未显示自定义域名为空；有禁用域时请使用管理 API 核验')

def check_attestation(cfg, app, cf, owner=0, now=None):
    """Time-bound human statement with integrity-checked private UI screenshots."""
    cfg = pathlib.Path(cfg)
    path = cfg / 'cloudflare-attestation.json'
    now = now or datetime.datetime.now(datetime.timezone.utc)
    try:
        st, parent = path.lstat(), cfg.lstat()
        if not stat.S_ISREG(st.st_mode) or st.st_uid != owner or st.st_mode & 0o077 or not stat.S_ISDIR(parent.st_mode) or parent.st_uid != owner or parent.st_mode & 0o077 or st.st_size > 65536:
            fail('人工核验文件权限不安全')
        record = json.loads(path.read_text(encoding='utf-8'))
        checked = datetime.datetime.fromisoformat(record['checkedAt'].replace('Z','+00:00'))
        age = (now - checked).total_seconds()
        if checked.utcoffset() != datetime.timedelta(0) or not -30 <= age <= 600:
            fail('人工核验证据超过 10 分钟有效期或时间不正确')
        if not re.fullmatch(r'[A-Za-z0-9_.-]{1,64}', record['operator']):
            fail('人工核验人标识不正确')
        if (record['accountId'] != cf['CF_ACCOUNT_ID'] or record['bucket'] != app['R2_BUCKET']):
            fail('人工核验证据与目标账户或桶不匹配')
        check_cors(record['cors'])
        check_private_bucket({'enabled':record['r2DevEnabled']},{'domains':record['customDomains']})
        evidence_dir = cfg / 'evidence'
        est = evidence_dir.lstat()
        if not stat.S_ISDIR(est.st_mode) or est.st_uid != owner or est.st_mode & 0o077:
            fail('截图证据目录权限不安全')
        hashes = record['evidenceSha256']
        mode = record.get('evidenceMode','png')
        if mode == 'ax' and record['customDomains'] != []:
            fail('AX 模式仅接受明确无自定义域；其他情况需管理 API')
        names = ('cors.png','public-access.png') if mode == 'png' else ('cors.ax.txt','public-access.ax.txt') if mode == 'ax' else ()
        if not isinstance(hashes,dict) or set(hashes) != set(names):
            fail('截图证据不完整')
        for name in names:
            shot = evidence_dir / name
            info = shot.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_uid != owner or info.st_mode & 0o077 or not 8 <= info.st_size <= 20*1024*1024 or not -30 <= now.timestamp()-info.st_mtime <= 600:
                fail('截图证据权限、大小或时效不合格')
            data = shot.read_bytes()
            if hashlib.sha256(data).hexdigest() != hashes[name]: fail('证据 SHA-256 不匹配')
            if mode == 'png' and not data.startswith(b'\x89PNG\r\n\x1a\n'): fail('截图证据格式不正确')
            if mode == 'ax': check_ax_evidence(name,data,app,cf,record,now,checked)
        return None
    except (OSError, ValueError, TypeError, KeyError, AttributeError, OverflowError):
        fail('人工核验证据不存在或格式不正确')

def cf_get(path, token):
    request = urllib.request.Request('https://api.cloudflare.com/client/v4' + path,
                                     headers={'Authorization': 'Bearer ' + token, 'Accept': 'application/json'})
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(request, timeout=15) as response:
            obj = json.load(response)
    except (OSError, ValueError, urllib.error.URLError):
        fail('Cloudflare API 读取失败：检查网络及 R2 只读权限')
    if not isinstance(obj, dict) or not obj.get('success'):
        fail('Cloudflare API 拒绝读取：检查 R2 只读权限')
    return obj

def check_cloud(app, cf, cfg=None):
    prefix = '/accounts/' + cf['CF_ACCOUNT_ID'] + '/r2/buckets/' + urllib.parse.quote(app['R2_BUCKET'], safe='')
    if 'CF_API_TOKEN' in cf:
        cors = cf_get(prefix + '/cors', cf['CF_API_TOKEN'])
        check_cors(cors.get('result') or {})
        managed = cf_get(prefix + '/domains/managed', cf['CF_API_TOKEN'])
        custom = cf_get(prefix + '/domains/custom', cf['CF_API_TOKEN'])
        check_private_bucket(managed.get('result'),custom.get('result'))
        if 'CHAT_R2_BUCKET' in app:
            chat_prefix = '/accounts/' + cf['CF_ACCOUNT_ID'] + '/r2/buckets/' + urllib.parse.quote(app['CHAT_R2_BUCKET'], safe='')
            check_cors(cf_get(chat_prefix + '/cors', cf['CF_API_TOKEN']).get('result') or {})
            check_private_bucket(cf_get(chat_prefix + '/domains/managed', cf['CF_API_TOKEN']).get('result'),
                                 cf_get(chat_prefix + '/domains/custom', cf['CF_API_TOKEN']).get('result'))
            print('聊天专桶 CORS 和私有访问状态: 通过')
        print('Cloudflare 管理 API 只读核验: 通过')
    else:
        check_attestation(cfg or '/etc/self-storage', app, cf)
        print('Cloudflare 管理 Token 未提供：已使用 10 分钟内受保护人工证据，需人工承担核验责任')
    print('R2 CORS 和私有访问状态: 通过')

def https_marker(local):
    cmd = ['curl', '--noproxy', '*', '--silent', '--show-error', '--max-time', '20', '--dump-header', '-', '--output', '/dev/null', '-H', 'Cache-Control: no-cache']
    if local:
        cmd += ['--resolve', HOST + ':443:127.0.0.1']
    cmd += [ORIGIN + '/?self_storage_preflight=1']
    try:
        result = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=25, check=False)
    except (OSError, subprocess.TimeoutExpired):
        fail('HTTPS 探测失败')
    if result.returncode or not re.search(rb'(?im)^x-self-storage-site:\s*self-storage\s*$', result.stdout):
        fail('HTTPS 证书验证或独立站点标记检查失败')

def host_checks():
    if os.geteuid() != 0 or os.uname().machine != 'x86_64':
        fail('必须在目标 x86_64 Linux 主机以 root 运行')
    try:
        addresses = subprocess.run(['ip','-o','-4','addr','show'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=10, check=True).stdout
        if TARGET not in {part.split('/')[0] for part in addresses.split()}:
            trace = subprocess.run(['curl','-4','--noproxy','*','-fsS','--max-time','12','https://checkip.amazonaws.com'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=15, check=True).stdout
            if trace.strip() != TARGET:
                fail('当前主机公网出口与目标地址不一致')
        result = subprocess.run(['docker','info','--format','{{.DockerRootDir}} {{.MemoryLimit}}'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=15, check=True)
        root, supported = result.stdout.strip().rsplit(' ', 1)
        if supported != 'true' or shutil.disk_usage(root).free < 2 * 1024**3:
            fail('Docker 内存限制不可用或存储空间不足 2 GiB')
        nginx = subprocess.run(['nginx','-t'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
        if nginx.returncode:
            fail('现有 nginx 配置检查失败')
    except (OSError, ValueError, StopIteration, subprocess.SubprocessError):
        fail('主机资源或 nginx 检查失败')
    https_marker(True)
    https_marker(False)
    print('主机资源、nginx 与 HTTPS: 通过')

def main():
    cfg = pathlib.Path(os.environ.get('SELF_STORAGE_CONFIG_DIR', '/etc/self-storage'))
    app, db, cf = (read_env(cfg / name) for name in ('app.env','postgres.env','cloudflare.env'))
    check_envs(app, db, cf)
    check_pg_image_config(read_env(cfg / 'postgres-image.env'))
    print('配置变量与文件权限: 通过')
    check_authoritative_dns()
    check_cloud(app, cf, cfg)
    host_checks()

if __name__ == '__main__':
    try:
        main()
    except CheckError as e:
        print('前置检查停止: ' + str(e), file=sys.stderr)
        sys.exit(1)
