import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { Vault } from '../src/crypto.js';
import { previousCommit } from '../src/deployments.js';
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
  const e: DeployEvent = { id: 7, kind: 'deploy', project: 'p', env: 'prod', ref: 'main', user: 'u', status: 'failed', results: [{ server: 's1', status: 'failed', auto_rollback: 'success' }] };
  const p = (u: string): any => buildPayload(new URL(u), e);
  assert.match(p('https://open.feishu.cn/open-apis/bot/v2/hook/x').content.text, /部署失败.*[\s\S]*已自动回滚/);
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
  for (const c of ['health_url', 'health_command', 'health_timeout', 'auto_rollback']) old.exec(`ALTER TABLE targets DROP COLUMN ${c}`);
  old.exec('ALTER TABLE deployments DROP COLUMN kind');
  old.close();
  const store = new Store(dir, vault);
  const [t] = store.targetsOfProject(store.projectByName('p')!.id);
  assert.deepEqual([t.service, t.health_url, t.health_timeout, t.auto_rollback], ['x', '', 60, 0]);
  store.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('PUBLIC_URL 可以带随机路径，格式不对会报错；默认只监听本机', () => {
  const load = (PUBLIC_URL: string) => loadConfig({ MASTER_KEY: 'x'.repeat(16), PUBLIC_URL });
  assert.equal(load('https://a.example.com/3f9c/').publicUrl, 'https://a.example.com/3f9c');
  assert.equal(load('https://a.example.com').host, '127.0.0.1');
  for (const bad of ['a.example.com', 'https://a.example.com/换成随机路径', 'https://a.example.com/x?y=1']) assert.throws(() => load(bad), /PUBLIC_URL/);
});
