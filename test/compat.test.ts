// 环境兼容性与稳定性：精简系统、断线、超大输出、重复打开数据库等
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import { Vault } from '../src/crypto.js';
import { redact } from '../src/redact.js';
import { deployScript, healthCheckScript, logScript } from '../src/runtime.js';
import { SshPool } from '../src/ssh.js';
import { Store, type Project, type Target } from '../src/store.js';
import { fakeSsh, type FakeSsh } from './fake-ssh.js';

const MASTER_KEY = 'test-master-key-0123456789';
const root = path.join(import.meta.dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opsmcp-compat-'));
const store = new Store(':memory:', new Vault(MASTER_KEY));
const pool = new SshPool(store);
const server = (name: string) => store.serverByName(name)!;
let jump: FakeSsh;
let inner: FakeSsh;
let minimal: FakeSsh;

/** 只有这些命令的 PATH，模拟没有 bash、timeout、sudo 的精简系统；extra 是额外放进去的假命令 */
function minimalBin(extra: Record<string, string>): string {
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  for (const c of ['sh', 'id', 'cat', 'date', 'sleep', 'tail', 'env', 'curl']) fs.symlinkSync(execFileSync('which', [c], { encoding: 'utf8' }).trim(), path.join(bin, c));
  for (const [name, body] of Object.entries(extra)) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return bin;
}

before(async () => {
  const bin = minimalBin({ 'docker-compose': 'echo "v1: $*"', docker: 'exit 1', git: 'echo "git token=${OPS_GH_TOKEN:-none}"' });
  jump = await fakeSsh();
  inner = await fakeSsh();
  minimal = await fakeSsh((c) => ['/usr/bin/env', '-i', `PATH=${bin}`, `HOME=${tmp}`, '/bin/sh', '-c', c]);
  store.upsertServer({ name: 'jump', host: '127.0.0.1', port: jump.port, password: 'pw' });
  store.upsertServer({ name: 'inner', host: '127.0.0.1', port: inner.port, password: 'pw', jump: 'jump' });
  store.upsertServer({ name: 'minimal', host: '127.0.0.1', port: minimal.port, password: 'pw' });
});
after(() => {
  pool.closeAll();
  for (const s of [jump, inner, minimal]) s.close();
  store.db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const target = (t: Partial<Target>) => ({ workdir: '', runtime: 'custom', service: '', env: 'prod', health_url: '', log_command: '', deploy_command: '', rollback_command: '', ...t }) as Target;

test('没有 bash、timeout 的系统也能执行，且支持 keyboard-interactive 密码', async () => {
  // 登录 shell 是 sh，PATH 里没有 bash；[ -z "$BASH_VERSION" ] 确认确实走了 sh
  const r = await pool.exec(server('minimal'), '[ -z "$BASH_VERSION" ] && echo sh-ok');
  assert.deepEqual([r.code, r.output], [0, 'sh-ok\n']);
  const site = http.createServer((q, res) => res.writeHead(q.url === '/ok' ? 200 : 500).end()).listen(0, '127.0.0.1');
  await new Promise((r) => site.once('listening', r));
  const health = (page: string) => pool.exec(server('minimal'), healthCheckScript(target({ health_url: `http://127.0.0.1:${(site.address() as net.AddressInfo).port}/${page}` }), 3));
  assert.match((await health('ok')).output, /健康检查通过/);
  const bad = await health('bad');
  assert.equal(bad.code, 1);
  assert.match(bad.output, /没有通过.*500/);
  site.close();
});

test('只有老版 docker-compose 时自动改用它，并去掉它不支持的 --since', async () => {
  const r = await pool.exec(server('minimal'), logScript(target({ runtime: 'compose', workdir: tmp, service: 'web' }), { lines: 5, sinceSec: 60 }));
  assert.equal(r.output, 'v1: logs --no-color --tail 5 web\n');
});

test('命令读取 stdin 不会吃掉后面的脚本', async () => {
  const r = await pool.exec(server('jump'), 'cat\necho still-here\nexit 3');
  assert.deepEqual([r.code, r.output], [3, 'still-here\n']);
});

test('GitHub 令牌只给 git 更新用，deploy_command 读不到；git 更新失败仍会中止', async () => {
  const dir = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  const project = { name: 'p', branch: '' } as Project;
  const script = deployScript(target({ workdir: dir, git_update: 1, deploy_command: 'echo "deploy token=${OPS_GH_TOKEN:-none} ${GIT_CONFIG_COUNT:-none}"' }), project, '', 'tok123');
  const r = await pool.exec(server('minimal'), script);
  assert.equal(r.code, 0, r.output);
  assert.match(r.output, /git token=tok123/);
  assert.match(r.output, /deploy token=none none/);
  const failed = await pool.exec(server('minimal'), script.replace(/^git fetch --prune origin$/m, 'false'));
  assert.notEqual(failed.code, 0);
  assert.ok(!failed.output.includes('deploy token'));
});

test('跳板机突然断线：只报错，不会让进程崩溃，也不会留下连接', async () => {
  assert.equal((await pool.exec(server('inner'), 'echo ok')).output, 'ok\n');
  const running = assert.rejects(pool.exec(server('inner'), 'sleep 20'), /SSH 连接中断/);
  await sleep(300);
  jump.dropAll();
  await running;

  // 目标机在空闲时断开，跳板机连接也要跟着关
  await pool.exec(server('inner'), 'true');
  inner.dropAll();
  for (let i = 0; i < 40 && jump.connections() > 0; i++) await sleep(50);
  assert.equal(jump.connections(), 0);
});

test('远端输出再多，内存里也只保留末尾', async () => {
  let seen = 0;
  const r = await pool.exec(server('jump'), 'head -c 30000000 /dev/zero | tr "\\0" x; echo END', { maxChars: 1000, onData: (s) => (seen += s.length) });
  assert.equal(seen, 30_000_004);
  assert.deepEqual([r.output.length, r.truncated, r.output.endsWith('xEND\n')], [1000, true, true]);
});

test('很长的单行日志不会让打码卡住进程', () => {
  const started = Date.now();
  redact('a.'.repeat(60_000));
  assert.ok(Date.now() - started < 1000);
});

test('命令行工具打开数据库，不会把进行中的部署标成中断', () => {
  const dir = path.join(tmp, 'data');
  const a = new Store(dir, new Vault(MASTER_KEY));
  const id = a.createDeployment('p', 'prod', '', 'u', 'deploy');
  const b = new Store(dir, new Vault(MASTER_KEY));
  assert.equal(a.deploymentById(id)!.status, 'running');
  a.db.close();
  b.db.close();
});

test('opsmcp 经符号链接（npm i -g）能运行；端口被占用时报错退出', async () => {
  const node = (file: string, env = {}) => spawnSync(process.execPath, ['--import', 'tsx', file], { cwd: root, encoding: 'utf8', timeout: 20_000, env: { ...process.env, MASTER_KEY, DATA_DIR: path.join(tmp, 'data2'), ...env } });
  const link = path.join(tmp, 'opsmcp');
  fs.symlinkSync(path.join(root, 'src/cli.ts'), link);
  assert.match(node(link).stdout, /admin-url/);

  const busy = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => busy.once('listening', r));
  const r = node('src/server.ts', { HOST: '127.0.0.1', PORT: String((busy.address() as net.AddressInfo).port) });
  busy.close();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /EADDRINUSE/);
  assert.ok(!r.stdout.includes('已启动'));
});
