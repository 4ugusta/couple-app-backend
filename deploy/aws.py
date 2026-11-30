#!/usr/bin/env python3
"""Pulse backend on AWS (Augusta, 30 Nov 2026: "AWS, on our credits").

One t4g.small in ap-south-1 runs the API and MongoDB in Docker (deploy/docker-compose.yml). CloudFront in front
gives HTTPS and WebSockets with no DNS record; the instance takes port 80 from CloudFront only, and there is no
SSH: everything runs through Systems Manager. Secrets live in the SSM parameter /pulse/env (SecureString),
never in the repo, the image or this file's output.

  python3 deploy/aws.py provision   # one time, idempotent; ids go to deploy/state.json
  python3 deploy/aws.py env         # (re)write /pulse/env from backend/.env plus fresh JWT secrets
  python3 deploy/aws.py deploy      # upload the source and rebuild on the instance
  python3 deploy/aws.py status      # instance, CloudFront domain, health

AWS keys come from ~/code/.env (AWS_ACCESS_KEY / AWS_SECRET_KEY) and are never printed.
"""
import json, os, re, secrets, shlex, subprocess, sys, tarfile, tempfile, time, urllib.request

REGION = 'ap-south-1'
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
STATE = os.path.join(HERE, 'state.json')
NAME = 'pulse-api'


def creds():
    env = {}
    for line in open(os.path.expanduser('~/code/.env')):
        m = re.match(r'^(AWS_ACCESS_KEY|AWS_SECRET_KEY)=(.*)$', line.strip())
        if m:
            env['AWS_ACCESS_KEY_ID' if m.group(1) == 'AWS_ACCESS_KEY' else 'AWS_SECRET_ACCESS_KEY'] = m.group(2).strip().strip('"\'')
    return {**os.environ, **env, 'AWS_DEFAULT_REGION': REGION, 'AWS_PAGER': ''}


ENV = creds()


def aws(*args, region=REGION, parse=True, check=True):
    cmd = ['aws', *args, '--region', region, '--output', 'json']
    r = subprocess.run(cmd, capture_output=True, text=True, env=ENV)
    if r.returncode != 0:
        if check:
            raise SystemExit(f'aws {" ".join(args[:2])} failed: {r.stderr.strip()[:400]}')
        return None
    return json.loads(r.stdout) if parse and r.stdout.strip() else r.stdout


def state():
    return json.load(open(STATE)) if os.path.exists(STATE) else {}


def save(s):
    json.dump(s, open(STATE, 'w'), indent=2)


USER_DATA = r'''#!/bin/bash
set -euxo pipefail
dnf install -y docker
systemctl enable --now docker
mkdir -p /usr/local/lib/docker/cli-plugins /opt/pulse/app /opt/pulse/mongo
curl -fsSL -o /usr/local/lib/docker/cli-plugins/docker-compose https://github.com/docker/compose/releases/download/v2.29.7/docker-compose-linux-aarch64
chmod +x /usr/local/lib/docker/cli-plugins/docker-compose
# Daily database backup to S3, kept 30 days by the bucket's lifecycle rule.
cat > /usr/local/bin/pulse-backup <<'EOS'
#!/bin/bash
set -euo pipefail
BUCKET=$(cat /opt/pulse/bucket)
docker exec $(docker ps -qf name=mongo) mongodump --db pulse --archive --gzip | aws s3 cp - "s3://$BUCKET/backups/pulse-$(date -u +%F).archive.gz"
EOS
chmod +x /usr/local/bin/pulse-backup
cat > /etc/systemd/system/pulse-backup.service <<'EOS'
[Unit]
Description=Pulse database backup to S3
[Service]
Type=oneshot
ExecStart=/usr/local/bin/pulse-backup
EOS
cat > /etc/systemd/system/pulse-backup.timer <<'EOS'
[Unit]
Description=Daily Pulse database backup
[Timer]
OnCalendar=*-*-* 21:30:00
Persistent=true
[Install]
WantedBy=timers.target
EOS
systemctl daemon-reload
systemctl enable --now pulse-backup.timer
'''


def provision():
    s = state()
    acct = aws('sts', 'get-caller-identity')['Account']
    bucket = s.get('bucket') or f'pulse-ops-{acct[-6:]}-{secrets.token_hex(3)}'
    if not aws('s3api', 'head-bucket', '--bucket', bucket, check=False, parse=False):
        aws('s3api', 'create-bucket', '--bucket', bucket, '--create-bucket-configuration', f'LocationConstraint={REGION}')
        aws('s3api', 'put-public-access-block', '--bucket', bucket, '--public-access-block-configuration',
            'BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true', parse=False)
        aws('s3api', 'put-bucket-lifecycle-configuration', '--bucket', bucket, '--lifecycle-configuration',
            json.dumps({'Rules': [{'ID': 'backups-30d', 'Status': 'Enabled', 'Filter': {'Prefix': 'backups/'}, 'Expiration': {'Days': 30}}]}), parse=False)
    s['bucket'] = bucket
    save(s)
    print('bucket', bucket)

    role = 'pulse-ec2'
    # The role and its instance profile are made once by Augusta (deploy/grant-agent.sh): agent-ops may not create IAM roles.
    if not aws('iam', 'get-instance-profile', '--instance-profile-name', role, check=False):
        raise SystemExit('The pulse-ec2 role is missing. Run deploy/grant-agent.sh in AWS CloudShell first.')

    vpc = aws('ec2', 'describe-vpcs', '--filters', 'Name=isDefault,Values=true')['Vpcs'][0]['VpcId']
    pl = aws('ec2', 'describe-managed-prefix-lists', '--filters', 'Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing')['PrefixLists'][0]['PrefixListId']
    sgs = aws('ec2', 'describe-security-groups', '--filters', f'Name=vpc-id,Values={vpc}', 'Name=group-name,Values=pulse-web')['SecurityGroups']
    if sgs:
        sg = sgs[0]['GroupId']
    else:
        sg = aws('ec2', 'create-security-group', '--group-name', 'pulse-web', '--description', 'Pulse API: port 80 from CloudFront only', '--vpc-id', vpc)['GroupId']
        aws('ec2', 'authorize-security-group-ingress', '--group-id', sg, '--ip-permissions', json.dumps([
            {'IpProtocol': 'tcp', 'FromPort': 80, 'ToPort': 80, 'PrefixListIds': [{'PrefixListId': pl, 'Description': 'CloudFront'}]}]))
    s['sg'] = sg
    save(s)

    if not s.get('instance'):
        ami = aws('ssm', 'get-parameter', '--name', '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64')['Parameter']['Value']
        r = aws('ec2', 'run-instances', '--image-id', ami, '--instance-type', 't4g.small', '--security-group-ids', sg,
                '--iam-instance-profile', f'Name={role}', '--user-data', USER_DATA,
                '--block-device-mappings', json.dumps([{'DeviceName': '/dev/xvda', 'Ebs': {'VolumeSize': 20, 'VolumeType': 'gp3', 'DeleteOnTermination': False}}]),
                '--metadata-options', 'HttpTokens=required,HttpEndpoint=enabled',
                '--tag-specifications', json.dumps([{'ResourceType': 'instance', 'Tags': [{'Key': 'Name', 'Value': NAME}, {'Key': 'product', 'Value': 'pulse'}]},
                                                    {'ResourceType': 'volume', 'Tags': [{'Key': 'Name', 'Value': NAME}, {'Key': 'product', 'Value': 'pulse'}]}]))
        s['instance'] = r['Instances'][0]['InstanceId']
        save(s)
        print('instance', s['instance'])
        aws('ec2', 'wait', 'instance-running', '--instance-ids', s['instance'], parse=False)

    if not s.get('eip'):
        a = aws('ec2', 'allocate-address', '--domain', 'vpc', '--tag-specifications', json.dumps([{'ResourceType': 'elastic-ip', 'Tags': [{'Key': 'Name', 'Value': NAME}]}]))
        s['eip'] = a['AllocationId']
        aws('ec2', 'associate-address', '--instance-id', s['instance'], '--allocation-id', s['eip'])
        save(s)
    inst = aws('ec2', 'describe-instances', '--instance-ids', s['instance'])['Reservations'][0]['Instances'][0]
    origin = inst['PublicDnsName']
    s['origin'] = origin
    save(s)
    print('origin', origin)

    if not s.get('distribution'):
        pols = aws('cloudfront', 'list-cache-policies', '--type', 'custom', region='us-east-1')
        existing = [p for p in pols.get('CachePolicyList', {}).get('Items', []) if p['CachePolicy']['CachePolicyConfig']['Name'] == 'pulse-api-nocache']
        if existing:
            cp = existing[0]['CachePolicy']['Id']
        else:
            cp = aws('cloudfront', 'create-cache-policy', '--cache-policy-config', json.dumps({
                'Name': 'pulse-api-nocache', 'Comment': 'Pulse API: no caching; Authorization reaches the origin',
                'MinTTL': 0, 'DefaultTTL': 0, 'MaxTTL': 1,
                'ParametersInCacheKeyAndForwardedToOrigin': {
                    'EnableAcceptEncodingGzip': True, 'EnableAcceptEncodingBrotli': True,
                    'HeadersConfig': {'HeaderBehavior': 'whitelist', 'Headers': {'Quantity': 1, 'Items': ['Authorization']}},
                    'CookiesConfig': {'CookieBehavior': 'none'},
                    'QueryStringsConfig': {'QueryStringBehavior': 'all'}}}), region='us-east-1')['CachePolicy']['Id']
        d = aws('cloudfront', 'create-distribution', '--distribution-config', json.dumps({
            'CallerReference': f'pulse-{int(time.time())}', 'Comment': 'Pulse API', 'Enabled': True, 'PriceClass': 'PriceClass_200',
            'Origins': {'Quantity': 1, 'Items': [{'Id': 'pulse-ec2', 'DomainName': origin,
                'CustomOriginConfig': {'HTTPPort': 80, 'HTTPSPort': 443, 'OriginProtocolPolicy': 'http-only', 'OriginReadTimeout': 60, 'OriginKeepaliveTimeout': 60}}]},
            'DefaultCacheBehavior': {'TargetOriginId': 'pulse-ec2', 'ViewerProtocolPolicy': 'redirect-to-https',
                'AllowedMethods': {'Quantity': 7, 'Items': ['GET', 'HEAD', 'OPTIONS', 'PUT', 'POST', 'PATCH', 'DELETE'], 'CachedMethods': {'Quantity': 2, 'Items': ['GET', 'HEAD']}},
                'CachePolicyId': cp, 'OriginRequestPolicyId': 'b689b0a8-53d0-40ab-baf2-68738e2966ac', 'Compress': True}}), region='us-east-1')
        s['distribution'] = d['Distribution']['Id']
        s['domain'] = d['Distribution']['DomainName']
        save(s)
    print('https://' + s['domain'])


def write_env():
    s = state()
    src = {}
    for line in open(os.path.join(ROOT, '.env')):
        m = re.match(r'^([A-Z_]+)=(.*)$', line.strip())
        if m:
            src[m.group(1)] = m.group(2).strip()
    keep = ['FIREBASE_PROJECT_ID', 'FIREBASE_PRIVATE_KEY', 'FIREBASE_CLIENT_EMAIL', 'JWT_EXPIRES_IN', 'JWT_REFRESH_EXPIRES_IN']
    lines = ['NODE_ENV=production', f'JWT_SECRET={secrets.token_urlsafe(48)}', f'JWT_REFRESH_SECRET={secrets.token_urlsafe(48)}', 'PLAY_PACKAGE_NAME=com.sars.couple_app']
    old = aws('ssm', 'get-parameter', '--name', '/pulse/env', '--with-decryption', check=False)
    if old:  # keep the JWT secrets already issued, so signed-in people stay signed in
        prev = dict(l.split('=', 1) for l in old['Parameter']['Value'].splitlines() if '=' in l)
        lines = [f'{k}={prev[k]}' if k in prev and k.startswith('JWT_') and 'SECRET' in k else f'{k}={v}' for k, v in (l.split('=', 1) for l in lines)]
    for k in keep:
        if src.get(k):
            v = src[k]
            if len(v) >= 2 and v[0] == v[-1] and v[0] in '"\'':
                v = v[1:-1]
            lines.append(f'{k}={v}')
    # The Play key lives in its own parameter: with the Firebase key beside it the settings pass the 4,096
    # characters a standard parameter holds. The server appends it to its settings at deploy.
    lines = [l for l in lines if not l.startswith('GOOGLE_PLAY_SERVICE_ACCOUNT=')]
    sa = os.environ.get('PULSE_PLAY_SA_FILE')
    if sa:
        aws('ssm', 'put-parameter', '--name', '/pulse/play-sa', '--type', 'SecureString', '--overwrite',
            '--value', json.dumps(json.load(open(sa)), separators=(',', ':')), parse=False)
        print('play service account stored in /pulse/play-sa')
    aws('ssm', 'put-parameter', '--name', '/pulse/env', '--type', 'SecureString', '--overwrite', '--value', '\n'.join(lines))
    print('env', [l.split('=', 1)[0] for l in lines])


def deploy():
    s = state()
    tmp = tempfile.mkdtemp()
    tar = os.path.join(tmp, 'app.tgz')
    def readable(ti):  # files made on the Mac can be owner-only; the container's node user must read them
        ti.mode = 0o755 if ti.isdir() else 0o644
        ti.uid = ti.gid = 0
        ti.uname = ti.gname = 'root'
        return ti
    with tarfile.open(tar, 'w:gz') as t:
        for item in ('package.json', 'package-lock.json', 'Dockerfile', '.dockerignore', 'src', 'scripts', 'deploy/docker-compose.yml', 'deploy/Caddyfile'):
            t.add(os.path.join(ROOT, item), arcname=item, filter=readable)
    key = f'releases/app-{int(time.time())}.tgz'
    aws('s3', 'cp', tar, f's3://{s["bucket"]}/{key}', parse=False)
    script = f'''set -euo pipefail
echo {shlex.quote(s["bucket"])} > /opt/pulse/bucket
aws s3 cp s3://{s["bucket"]}/{key} /tmp/app.tgz --region {REGION}
rm -rf /opt/pulse/app.new && mkdir -p /opt/pulse/app.new && tar -xzf /tmp/app.tgz -C /opt/pulse/app.new
rm -rf /opt/pulse/app.old && (mv /opt/pulse/app /opt/pulse/app.old || true) && mv /opt/pulse/app.new /opt/pulse/app
cp /opt/pulse/app/deploy/docker-compose.yml /opt/pulse/docker-compose.yml
cp /opt/pulse/app/deploy/Caddyfile /opt/pulse/Caddyfile && mkdir -p /opt/pulse/caddy/data /opt/pulse/caddy/config
curl -fsS -m 20 https://ip-ranges.amazonaws.com/ip-ranges.json | python3 -c "import json,sys; r=[p['ip_prefix'] for p in json.load(sys.stdin)['prefixes'] if p['service']=='CLOUDFRONT_ORIGIN_FACING']; assert len(r) > 10; print('CF_RANGES=' + ' '.join(r))" > /opt/pulse/cf-ranges.env.new && mv /opt/pulse/cf-ranges.env.new /opt/pulse/cf-ranges.env || echo "cloudfront ranges not refreshed, keeping the last list"
grep -q '^CF_RANGES=[0-9]' /opt/pulse/cf-ranges.env 2>/dev/null || {{ echo "no CloudFront ranges: refusing to start Caddy without them"; exit 1; }}
umask 077 && aws ssm get-parameter --name /pulse/env --with-decryption --region {REGION} --query Parameter.Value --output text > /opt/pulse/env
if SA=$(aws ssm get-parameter --name /pulse/play-sa --with-decryption --region {REGION} --query Parameter.Value --output text 2>/dev/null); then printf 'GOOGLE_PLAY_SERVICE_ACCOUNT=%s\n' "$SA" >> /opt/pulse/env; fi; unset SA
cd /opt/pulse && docker compose up -d --build && docker compose restart caddy
ok=0; for i in $(seq 1 30); do curl -fsS http://127.0.0.1:3000/health && ok=1 && break; sleep 2; done
[ $ok = 1 ] || {{ docker logs --tail 40 pulse-api-1; exit 1; }}
docker exec pulse-api-1 node scripts/seed-questions.js  # insert-only: a fresh database gets the daily questions (30 Nov 2026)
'''
    cmd = aws('ssm', 'send-command', '--instance-ids', s['instance'], '--document-name', 'AWS-RunShellScript',
              '--parameters', json.dumps({'commands': [script], 'executionTimeout': ['1800']}), '--timeout-seconds', '1800')['Command']['CommandId']
    print('command', cmd)
    for _ in range(120):
        time.sleep(10)
        inv = aws('ssm', 'get-command-invocation', '--command-id', cmd, '--instance-id', s['instance'], check=False)
        if inv and inv['Status'] not in ('Pending', 'InProgress', 'Delayed'):
            print('status', inv['Status'])
            print(inv.get('StandardOutputContent', '')[-1500:])
            if inv['Status'] != 'Success':
                print(inv.get('StandardErrorContent', '')[-2500:])
                raise SystemExit(1)
            return
    raise SystemExit('deploy timed out')


def run(script, wait=120):
    """Runs a shell script on the server through Systems Manager and returns its output."""
    s = state()
    cmd = aws('ssm', 'send-command', '--instance-ids', s['instance'], '--document-name', 'AWS-RunShellScript',
              '--parameters', json.dumps({'commands': [script]}))['Command']['CommandId']
    for _ in range(wait // 5):
        time.sleep(5)
        inv = aws('ssm', 'get-command-invocation', '--command-id', cmd, '--instance-id', s['instance'], check=False)
        if inv and inv['Status'] not in ('Pending', 'InProgress', 'Delayed'):
            return inv['StandardOutputContent'] + inv.get('StandardErrorContent', '')
    return 'timed out'


def logs():
    print(run('docker ps --format "{{.Names}} {{.Status}}"; curl -s -m 5 http://127.0.0.1:3000/health; echo; docker logs --tail 30 pulse-api-1 2>&1 | tail -30; docker logs --tail 15 pulse-caddy-1 2>&1 | tail -15')[-3500:])


def status():
    s = state()
    inst = aws('ec2', 'describe-instances', '--instance-ids', s['instance'])['Reservations'][0]['Instances'][0]
    print('instance', inst['State']['Name'], inst['InstanceType'])
    d = aws('cloudfront', 'get-distribution', '--id', s['distribution'], region='us-east-1')['Distribution']
    print('cloudfront', d['Status'], 'https://' + d['DomainName'])
    try:
        print('health', urllib.request.urlopen(f'https://{d["DomainName"]}/health', timeout=20).read()[:200])
    except Exception as e:
        print('health failed:', e)


if __name__ == '__main__':
    {'provision': provision, 'env': write_env, 'deploy': deploy, 'status': status, 'logs': logs}[sys.argv[1]]()
