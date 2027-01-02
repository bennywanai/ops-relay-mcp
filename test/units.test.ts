import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { Vault } from '../src/crypto.js';
import { previousCommit } from '../src/deployments.js';
import { DISCOVER_SCRIPT, parseDiscover } from '../src/discover.js';
import { buildSql } from '../src/data.js';
import { normalizePath } from '../src/files.js';
import { buildPayload, type DeployEvent } from '../src/notify.js';
import { redact } from '../src/redact.js';
import { parseProbe } from '../src/runtime.js';
import { Store } from '../src/store.js';

test('打码：常见密钥格式都被隐藏', () => {
  const secret = 'Zx9' + 'q7Lm2Vt8'.repeat(4);
  for (const line of [
    `DB_PASSWORD=${secret}`,
    `DB_PASSWORD=short`,
    `{"api_key": "${secret}"}`,
    `{"password":"with \\" quote ${secret}"}`,
    `client_secret: ${secret}`,
    `postgres://app:${secret}@db:5432/x`,
    `redis://:${secret}@cache:6379`,
    `Authorization: Bearer ${secret}`,
    `pushed with ghp_${secret}`,
    `GET /x?token=${secret}&page=2`,
    `-----BEGIN OPENSSH PRIVATE KEY-----\n${secret}\n-----END OPENSSH PRIVATE KEY-----`,
  ]) {
    const out = redact(line);
    assert.ok(!out.includes(secret) && !out.includes('=short'), out);
  }
  assert.equal(redact(`GET /x?token=${secret}&page=2`), 'GET /x?token=***&page=2');
});

test('打码：不破坏排查问题需要的普通日志', () => {
  for (const line of [
    'Error: invalid token: expired',
    'password: null',
    'API_KEY=',
    'max_tokens: 4096',
    'SyntaxError: Unexpected token } in JSON at position 12',
    'GET https://example.com:8080/users/a@b.com 200',
    'commit 0123456789abcdef0123456789abcdef01234567',
  ])
    assert.equal(redact(line), line);
});

const entry = (kind: 'deploy' | 'rollback', before: string, after: string, extra = {}) => ({ kind, results: JSON.stringify([{ server: 's1', status: 'success', before, after, ...extra }]) });

test('打码不会被特殊的长日志卡住', () => {
  const started = Date.now();
  for (const x of ['eyJ-', 'eyJabcdefgh-', 'token=', '-----BEGIN ', 'a://b:']) redact(x.repeat(200_000 / x.length));
  assert.ok(Date.now() - started < 1000);
});

test('连续回滚一步步往前退，不会在两个版本之间来回切', () => {
  const history = [entry('deploy', 'bbb', 'ccc'), entry('deploy', 'aaa', 'bbb')];
  assert.equal(previousCommit(history, 's1', 'ccc'), 'bbb');
  const after = [entry('rollback', 'ccc', 'bbb'), ...history];
  assert.equal(previousCommit(after, 's1', 'bbb'), 'aaa');
  assert.equal(previousCommit(after, 's1', 'aaa'), undefined);
  assert.equal(previousCommit(history, 's2', 'ccc'), undefined);
});

test('巡检输出解析', () => {
  const issues = parseProbe('::disk 97 /\n::disk 40 /data\n::mem 50\n::load 0.5 4\n::up 3 1 没有容器\n::up 4 0 \n::up 5 3 \n::up 6 2 permission denied\n::health 4 22 curl: (22) 502');
  assert.deepEqual(
    issues.map((i) => [i.targetId, i.severity]),
    [[undefined, 'critical'], [3, 'critical'], [6, 'warning'], [4, 'critical']],
  );
});

test('通知按机器人类型拼消息', () => {
  const e: DeployEvent = { id: 7, kind: 'deploy', project: 'p', env: 'prod', ref: 'main', user: 'u', status: 'failed', results: [{ server: 's1', status: 'failed' }] };
  const p = (u: string): any => buildPayload(new URL(u), e);
  assert.match(p('https://open.feishu.cn/open-apis/bot/v2/hook/x').content.text, /部署失败/);
  assert.match(p('https://oapi.dingtalk.com/robot/send?access_token=x').text.content, /部署失败/);
  assert.match(p('https://hooks.slack.com/services/x').text, /部署失败/);
  assert.equal(p('https://api.telegram.org/botX/sendMessage?chat_id=-100').chat_id, '-100');
  assert.equal(p('https://example.com/hook').event, 'deploy.failed');
});

test('老版本数据库启动时自动补列，数据不丢', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opsmcp-old-'));
  const vault = new Vault('test-master-key-0123456789');
  const fresh = new Store(dir, vault);
  fresh.upsertProject({ name: 'p' });
  fresh.upsertServer({ name: 's', host: 'h' });
  fresh.upsertTarget({ project: 'p', server: 's', runtime: 'pm2', service: 'x' });
  fresh.db.close();
  const old = new DatabaseSync(path.join(dir, 'ops.db'));
  for (const c of ['health_url', 'rollback_command']) old.exec(`ALTER TABLE targets DROP COLUMN ${c}`);
  old.exec(`UPDATE targets SET runtime = 'file', log_path = '/var/log/a b.log'`);
  old.exec('ALTER TABLE deployments DROP COLUMN kind');
  old.exec('ALTER TABLE grants DROP COLUMN perms');
  old.exec(`INSERT INTO users (id, name, role, created_at) VALUES (1, 'u', 'member', '')`);
  old.exec(`INSERT INTO grants (user_id, pattern, level) VALUES (1, 'a', 'read'), (1, 'b', 'deploy')`);
  old.close();
  const store = new Store(dir, vault);
  const [t] = store.targetsOfProject(store.projectByName('p')!.id);
  assert.deepEqual([t.runtime, t.log_command], ['custom', `tail -n "$LINES" -- '/var/log/a b.log'`]);
  assert.deepEqual([t.service, t.health_url, t.rollback_command], ['x', '', '']);
  // 旧的两档权限换成权限点，不多也不少
  assert.deepEqual(store.grantsOf(1).map((g) => g.permissions), [['view'], ['view', 'deploy', 'restart']]);
  store.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('旧记录会清理，但保留回滚要用的部署历史', () => {
  const store = new Store(':memory:', new Vault('test-master-key-0123456789'));
  store.audit('u', 'old', {}, true, null, 1);
  store.db.exec(`UPDATE audit_log SET ts = '2020-01-01T00:00:00.000Z'`);
  store.audit('u', 'new', {}, true, null, 1);
  const ids = [1, 2].map(() => store.createDeployment('p', 'prod', '', 'u', 'deploy'));
  for (const id of ids) store.saveDeployment(id, { status: 'success', results: [{ server: 's' }], output: 'log', finished: true });
  store.db.exec(`UPDATE deployments SET finished_at = '2020-01-01T00:00:00.000Z' WHERE id = ${ids[0]}`);
  store.pruneHistory();
  assert.deepEqual(store.listAudit(9).map((a) => a.tool), ['new']);
  assert.deepEqual(ids.map((id) => [store.deploymentById(id)!.output, store.deploymentById(id)!.results]), [['', '[{"server":"s"}]'], ['log', '[{"server":"s"}]']]);
  store.db.close();
});

test('文件路径不能跳出项目目录，也不能碰 .git', () => {
  assert.equal(normalizePath('./config//app.yml'), 'config/app.yml');
  for (const p of ['../x', 'a/../../x', '/etc/passwd', '.git/hooks/post-checkout', 'sub/.GIT/config', '', 'a\nb']) assert.throws(() => normalizePath(p), undefined, p);
});

test('数据语句：拒绝系统表、跨库、空条件和会丢精度的数字', () => {
  const select = (engine: 'postgres' | 'mysql' | 'sqlite', table: string) => buildSql(engine, { kind: 'select', table, limit: 1, offset: 0 });
  for (const t of ['pg_authid', 'pg_catalog.pg_authid', 'information_schema.tables', 'a.b.c', 'x"; DROP TABLE y; --']) assert.throws(() => select('postgres', t), undefined, t);
  for (const t of ['mysql.user', 'other.users', 'x`y']) assert.throws(() => select('mysql', t), undefined, t);
  assert.throws(() => select('sqlite', 'sqlite_master'));
  assert.throws(() => buildSql('sqlite', { kind: 'delete', table: 't', where: [], maxRows: 1 }), /必须带 where/);
  assert.throws(() => buildSql('sqlite', { kind: 'insert', table: 't', rows: [{ id: 2 ** 60 }] }), /丢精度/);
});

test('PUBLIC_URL 可以带随机路径，格式不对会报错；默认只监听本机', () => {
  const load = (PUBLIC_URL: string) => loadConfig({ MASTER_KEY: 'x'.repeat(16), PUBLIC_URL });
  assert.equal(load('https://a.example.com/3f9c/').publicUrl, 'https://a.example.com/3f9c');
  assert.equal(load('https://a.example.com').host, '127.0.0.1');
  for (const bad of ['a.example.com', 'https://a.example.com/换成随机路径', 'https://a.example.com/x?y=1']) assert.throws(() => load(bad), /PUBLIC_URL/);
});

test('查找项目：去重、中转站自己用安装脚本升级、不带出令牌', () => {
  const self = 'aaaaaaaaaaaa';
  const { found, notes } = parseDiscover(
    [
      `::found|compose|relay|/srv/relay||${self}1234|https://github.com/a/relay|main||`,
      '::found|compose|relay|/srv/relay||bbbb|https://github.com/a/relay|main||',
      '::found|compose|blog|/srv/blog||cccc|https://x:ghp_secret@github.com/acme/blog.git|main||/srv/blog/compose.yml',
      '::found|compose|blog|/srv/blog||dddd|https://x:ghp_secret@github.com/acme/blog.git|main||',
      '::found|pm2|api|/srv/api|api||git@github.com:acme/api.git|main|./deploy.sh|',
      '::found|pm2|my worker|/srv/api|my worker||git@github.com:acme/api.git|main||',
      '::found|custom|api|/srv/api|||git@github.com:acme/api.git|main||',
      '::found|compose|blog|/srv/blog|||https://github.com/acme/blog.git|main||',
      '::found|compose|relay|/srv/relay|||https://github.com/a/relay|main||',
      '::found|custom|lib|/srv/lib|||https://gitlab.com/x/lib.git|dev||',
      '::note|看不到容器',
    ].join('\n'),
    self,
  );
  assert.deepEqual(found.map((f) => [f.runtime, f.name, f.service, f.repo, f.suggest]), [
    ['compose', 'relay', '', 'a/relay', './install.sh'],
    ['compose', 'blog', '', 'acme/blog', 'docker compose up -d --build'],
    ['pm2', 'api', 'api', 'acme/api', './deploy.sh'],
    ['pm2', 'my-worker', 'my worker', 'acme/api', "pm2 reload 'my worker'"],
    ['custom', 'lib', '', '', ''],
  ]);
  assert.deepEqual(notes, ['看不到容器']);
  assert.ok(!JSON.stringify(found).includes('ghp_secret'));
});

test('查找项目：脚本在 sh 里能找到 git 目录', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'discover-'));
  const dir = path.join(home, 'site');
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://github.com/acme/site.git']);
  fs.writeFileSync(path.join(dir, 'compose.yml'), '');
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.writeFileSync(path.join(dir, 'scripts/deploy.sh'), '', { mode: 0o644 });
  const { found } = parseDiscover(execFileSync('sh', ['-c', DISCOVER_SCRIPT], { env: { ...process.env, HOME: home }, encoding: 'utf8' }));
  assert.deepEqual(found.find((f) => f.workdir === dir), { runtime: 'compose', name: 'site', workdir: dir, service: '', repo: 'acme/site', branch: 'main', suggest: 'bash scripts/deploy.sh' });
  fs.rmSync(home, { recursive: true });
});

test('建议的发布命令：项目名或文件和默认不同就写明，免得另起一套容器', () => {
  const row = (name: string, files: string) => parseDiscover(`::found|compose|${name}|/srv/shop||ffff||||${files}`, '').found[0].suggest;
  assert.equal(row('shop', '/srv/shop/docker-compose.yml,/srv/shop/docker-compose.override.yml'), 'docker compose up -d --build');
  assert.equal(row('prod', '/srv/shop/docker-compose.yml,/srv/shop/prod.yml'), 'docker compose -p prod -f docker-compose.yml -f prod.yml up -d --build');
});
