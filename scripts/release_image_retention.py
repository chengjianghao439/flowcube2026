"""由 release-image-retention.cjs 经 SSH 标准输入调用，兼容生产 Python 3.6。"""
import datetime
import fcntl
import hashlib
import json
import os
import re
import subprocess
import sys
import time


def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def record(event, **info):
    print(json.dumps(dict(event=event, at=datetime.datetime.utcnow().isoformat() + 'Z', **info)), flush=True)


def command(*args, timeout=12):
    return subprocess.check_output(args, timeout=timeout, stderr=subprocess.DEVNULL).decode().strip()


def inspect(kind, fields):
    keys = sorted(set(command('docker', kind, 'ls', '-aq', '--no-trunc').splitlines()))
    require(keys, 'empty inventory')
    def render(field):
        value = '{{json ' + field + '}}'
        if field.startswith('(index '):  # MySQL 等镜像的 Config.Labels 可能为 null。
            return '{{if .Config.Labels}}' + value + '{{else}}null{{end}}'
        return value
    fmt = '\t'.join(map(render, fields.values()))
    rows = {}
    for pos in range(0, len(keys), 32):
        data = command('docker', kind, 'inspect', '--format', fmt, *keys[pos:pos + 32])
        for line in data.splitlines():
            values = line.split('\t')
            require(len(values) == len(fields), 'incomplete inspect')
            item = dict(zip(fields, map(json.loads, values)))
            rows[item.pop('id')] = item
    require(set(rows) == set(keys), 'inventory changed')
    return rows


def inventory():
    images = inspect('image', dict(id='.Id', tags='.RepoTags', digests='.RepoDigests', size='.Size',
                                   revision='(index .Config.Labels "org.opencontainers.image.revision")'))
    containers = inspect('container', dict(id='.Id', image='.Image', tag='.Config.Image', name='.Name',
                                           state='.State.Status',
                                           started='.State.StartedAt', restarts='.RestartCount', mounts='.Mounts'))
    for item in containers.values():
        mounts = sorted(json.dumps(m, sort_keys=True) for m in item['mounts'])
        item['mounts'] = hashlib.sha256(json.dumps(mounts).encode()).hexdigest()
        require(item['image'] in images, 'missing referenced image')
    return images, containers


def decisions(images, containers, current, previous, history):
    require(current != previous and {current, previous} <= history, 'release outside main history')
    refs = {c['image'] for c in containers.values()}
    referenced_tags = {c.get('tag') for c in containers.values()}
    for service in ('backend', 'frontend'):
        repo = 'flowcube-' + service
        live = [c for c in containers.values() if c['name'] == '/' + repo and c['state'] == 'running']
        require(len(live) == 1, 'missing active service')
        for rev in (current, previous):
            found = [key for key, i in images.items() if repo + ':' + rev in (i['tags'] or [])]
            require(len(found) == 1 and images[found[0]]['revision'] == rev, 'release image missing or ambiguous')
            if rev == current:
                require(found[0] == live[0]['image'], 'running revision mismatch')
    result = {}
    for key, image in images.items():
        rev = image['revision']
        tags = image['tags'] or []
        if key in refs or referenced_tags.intersection(tags):
            reason = 'container'
        elif rev in (current, previous):
            reason = 'protected release'
        elif (len(tags) != 1 or image['digests'] or not re.fullmatch('sha256:[a-f0-9]{64}', key)
              or not re.fullmatch('[a-f0-9]{40}', rev or '') or rev not in history
              or tags[0] not in ('flowcube-backend:' + rev, 'flowcube-frontend:' + rev)):
            reason = 'protected or unknown'
        else:
            reason = 'expired application'
        result[key] = reason
    return result


def check_health(root, current):
    require(command('git', '-C', root, 'rev-parse', 'HEAD') == current, 'server commit changed')
    for endpoint in ('3000/api/health', '3000/api/ready', '8080/'):
        data = command('curl', '--noproxy', '*', '-fsS', '--max-time', '5', 'http://127.0.0.1:' + endpoint)
        if endpoint.endswith('health'):
            health = json.loads(data)
            require(health.get('success') is True and health['data']['status'] == 'ok', 'health check failed')
        elif endpoint == '8080/':
            require('<title>极序 Flow</title>' in data, 'frontend unavailable')


def check_load():
    # 使用第二次采样。只看实际设备，忽略只读 loop 和内存盘。
    lines = command('iostat', '-x', '1', '2').rsplit('Device', 1)[-1].strip(' :\n').splitlines()
    vm = command('vmstat', '1', '2').splitlines()
    wa = int(dict(zip(vm[-3].split(), vm[-1].split()))['wa'])
    disks = []
    for line in lines[1:]:
        cols = line.split()
        if not cols or cols[0].startswith(('loop', 'ram', 'zram')):
            continue
        stats = dict(zip(lines[0].split(), map(float, cols[1:])))
        delay = stats['await'] if 'await' in stats else max(stats['r_await'], stats['w_await'])
        disks.append(dict(util=stats['%util'], delay=delay, queue=stats['aqu-sz'],
                          writes=stats['w/s'], writeKiB=stats['wkB/s']))
    record('load', wa=wa, disks=disks)
    require(disks and wa < 8 and all(d['util'] < 40 and d['delay'] < 30 and d['queue'] < 1
                                    and d['writes'] < 160 and d['writeKiB'] < 3072 for d in disks), 'disk busy')


def available(root):
    stat = os.statvfs(root)
    return stat.f_bavail * stat.f_frsize


def cleanup(root, current, previous):
    check_health(root, current)
    history = set(command('git', '-C', root, 'rev-list', '--first-parent', current).splitlines())
    storage = command('docker', 'info', '--format', '{{.DockerRootDir}}')
    start = available(storage)
    images, containers = inventory()
    plan = decisions(images, containers, current, previous, history)
    record('inventory', images=images, containers=containers, plan=plan, available=start)
    expected = images.copy()
    targets = sorted((k for k in images if plan[k] == 'expired application'), key=lambda k: images[k]['size'])
    for key in targets:
        check_load()
        check_health(root, current)
        require(inventory() == (expected, containers), 'inventory changed before deletion')
        record('begin', id=key)
        rc = None
        try:
            # 每次只删一个完整 ID，禁止强制删除或递归清理父镜像。
            rc = subprocess.run(['ionice', '-c3', 'nice', '-n', '19', 'docker', 'image', 'rm', '--no-prune', key],
                                timeout=75, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode
        except subprocess.TimeoutExpired:
            pass
        observed = inventory()
        record('observed', id=key, rc=rc, absent=key not in observed[0])
        del expected[key]
        require(observed == (expected, containers), 'unexpected changes after deletion')
        check_health(root, current)
        require(rc == 0, 'image removal interrupted')
        time.sleep(12 if images[key]['size'] > 200000000 else 6)
        check_load()
    check_health(root, current)
    require(inventory() == (expected, containers), 'final inventory mismatch')
    end = available(storage)
    record('complete', deleted=len(targets), kept=len(expected), available=end, delta=end - start)


def main(config):
    os.environ.update(LC_ALL='C', S_COLORS='never', DOCKER_HOST='unix:///var/run/docker.sock')
    os.environ.pop('DOCKER_CONTEXT', None)
    try:
        # 共用部署锁，锁文件缺失、部署中或另一清理已持锁时都不执行。
        with open('/tmp/flowcube-deploy.lock', 'rb') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            cleanup(**config)
    except Exception as error:
        record('halt', reason=str(error) if isinstance(error, RuntimeError) else type(error).__name__)
        sys.exit(1)
