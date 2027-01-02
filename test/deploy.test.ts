// 部署：没填命令就拒绝、新项目先拉代码、断线和中转站重启后接着跟进、同一目录不同时部署
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import { Vault } from '../src/crypto.js';
import { DeploymentRunner, type TargetResult } from '../src/deployments.js';
import { restartScript } from '../src/runtime.js';
import { SshPool } from '../src/ssh.js';
import { Store } from '../src/store.js';
import { fakeSsh, type FakeSsh } from './fake-ssh.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opsmcp-deploy-'));
const home = path.join(tmp, 'home');
const origin = path.join(tmp, 'origin.git');
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' }).trim();
const store = new Store(':memory:', new Vault('test-master-key-0123456789'));
let ssh: FakeSsh;
const pools: SshPool[] = [];
const runner = () => {
  const pool = new SshPool(store);
  pools.push(pool);
  return new DeploymentRunner(store, pool);
};

before(async () => {
  const seed = path.join(tmp, 'seed');
  for (const d of [home, seed]) fs.mkdirSync(d);
  git(tmp, 'init', '-q', '--bare', origin);
  git(seed, 'init', '-q');
  fs.writeFileSync(path.join(seed, 'app.txt'), 'v1\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'v1');
  git(seed, 'push', '-q', origin, 'main');
  ssh = await fakeSsh((c) => ['env', `HOME=${home}`, 'sh', '-c', c]);
  store.upsertServer({ name: 's', host: '127.0.0.1', port: ssh.port, password: 'pw' });
});
after(() => {
  for (const p of pools) p.closeAll();
  ssh.close();
  store.db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function project(name: string, t: Partial<Parameters<Store['upsertTarget']>[0]> = {}, repo = '') {
  const workdir = path.join(tmp, name);
  store.upsertProject({ name, repo, branch: 'main' });
  const target = store.upsertTarget({ project: name, server: 's', workdir, runtime: 'custom', git_update: false, ...t });
  return { workdir, run: (r: DeploymentRunner, kind: 'deploy' | 'rollback' = 'deploy') => r.start(store.projectByName(name)!, 'prod', '', [{ target, server: store.serverByName('s')! }], 'u', kind) };
}
async function finished(id: number) {
  while (store.deploymentById(id)!.status === 'running') await sleep(50);
  const d = store.deploymentById(id)!;
  return { ...d, result: (JSON.parse(d.results) as TargetResult[])[0] };
}
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await sleep(50);
  assert.ok(ok());
};

test('没填重启命令就拒绝，并给出这种运行方式的示例', () => {
  store.upsertProject({ name: 'bare' });
  const t = store.upsertTarget({ project: 'bare', server: 's', runtime: 'compose', workdir: tmp, service: 'web' });
  assert.throws(() => restartScript(t), /没有填重启命令.*docker compose restart 'web'/);
});

test('新项目第一次只拉代码，填好部署命令后再启动', async () => {
  const r = runner();
  const p = project('fresh', { git_update: true }, `file://${origin}`);
  const first = await finished(p.run(r));
  assert.equal(first.status, 'success', first.output);
  assert.equal(first.result.cloned, true);
  assert.equal(fs.readFileSync(path.join(p.workdir, 'app.txt'), 'utf8'), 'v1\n');
  // 这时还没填部署命令
  assert.match((await finished(p.run(r))).output, /还没有填部署命令/);
  const second = await finished(project('fresh', { git_update: true, deploy_command: 'echo started > started.txt' }).run(r));
  assert.equal(second.status, 'success', second.output);
  assert.equal(second.result.cloned, undefined);
  assert.ok(fs.existsSync(path.join(p.workdir, 'started.txt')));
});

test('目录不是 git 仓库时报错，不会假装更新过', async () => {
  const p = project('plain', { git_update: true, deploy_command: 'touch ran' });
  fs.mkdirSync(p.workdir);
  fs.writeFileSync(path.join(p.workdir, 'x'), '');
  const d = await finished(p.run(runner()));
  assert.equal(d.status, 'failed');
  assert.match(d.output, /不是 git 仓库/);
  assert.ok(!fs.existsSync(path.join(p.workdir, 'ran')));
});

test('项目自己的回滚命令；输出和退出码原样传回', async () => {
  const p = project('own', { deploy_command: 'echo a; echo b >&2; exit 7', rollback_command: 'echo back > rolled.txt' });
  fs.mkdirSync(p.workdir);
  const d = await finished(p.run(runner()));
  assert.equal(d.result.exit_code, 7);
  assert.match(d.output, /\na\nb\n/);
  assert.equal((await finished(p.run(runner(), 'rollback'))).status, 'success');
  assert.ok(fs.existsSync(path.join(p.workdir, 'rolled.txt')));
});

test('SSH 中途断开：服务器上继续跑，重连后拿到真实结果', async () => {
  const p = project('drop', { deploy_command: 'echo begin; sleep 2; echo still-writing; exit 5' });
  fs.mkdirSync(p.workdir);
  const r = runner();
  const id = p.run(r);
  await until(() => r.snapshot(id)!.output.includes('begin'));
  ssh.dropAll();
  const d = await finished(id);
  assert.equal(d.result.exit_code, 5, d.output);
  assert.match(d.output, /still-writing/);
});

test('中转站重启后补记结果；没跑完前同一目录不能再部署', async () => {
  const p = project('restart', { deploy_command: 'echo begin; sleep 4; echo done > done.txt' });
  fs.mkdirSync(p.workdir);
  const old = new DeploymentRunner(store, new SshPool(store), undefined, undefined, 0);
  const id = p.run(old);
  await until(() => old.snapshot(id)!.output.includes('begin'));
  // 另一个项目指向同一个目录
  const other = project('restart-2', { workdir: p.workdir, deploy_command: 'echo other > done.txt' });
  assert.match((await finished(other.run(runner()))).output, /还在服务器上跑/);

  // 旧进程断线后不再重连，把记录改回“进行中”，相当于它在部署中途退出
  ssh.dropAll();
  await finished(id);
  const row = store.deploymentById(id)!;
  store.db.prepare(`UPDATE deployments SET status = 'running', finished_at = NULL, results = ? WHERE id = ?`).run(JSON.stringify([{ server: 's', status: 'running' }, { server: 'later', status: 'pending' }]), id);
  assert.ok(!fs.existsSync(path.join(p.workdir, 'done.txt')), row.output);
  runner().resume();
  const d = await finished(id);
  const results = JSON.parse(d.results) as TargetResult[];
  assert.deepEqual(results.map((x) => x.status), ['success', 'skipped'], d.output);
  assert.equal(results[0].exit_code, 0);
  assert.equal(fs.readFileSync(path.join(p.workdir, 'done.txt'), 'utf8'), 'done\n');

  // 记录已被别的部署覆盖时，不能把别人的结果当成自己的
  await finished(other.run(runner()));
  store.db.prepare(`UPDATE deployments SET status = 'running', results = ? WHERE id = ?`).run(JSON.stringify([{ server: 's', status: 'running' }]), id);
  runner().resume();
  const lost = await finished(id);
  assert.equal(lost.status, 'failed');
  assert.match(lost.results, /没有这次部署的记录/);
});

test('服务器在部署中途重启过：旧进程号被别的程序占用，也不会一直提示还在部署', { skip: !fs.existsSync('/proc/sys/kernel/random/boot_id') }, async () => {
  const p = project('reboot', { deploy_command: 'true' });
  fs.mkdirSync(p.workdir);
  assert.equal((await finished(p.run(runner()))).status, 'success');
  const dir = path.join(home, '.ops-deploy');
  const code = fs.readdirSync(dir).map((f) => path.join(dir, f)).filter((f) => f.endsWith('.code')).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
  fs.rmSync(code);
  fs.writeFileSync(code.replace('.code', '.pid'), String(process.pid));
  assert.match((await finished(p.run(runner()))).output, /还在服务器上跑/);
  fs.writeFileSync(code.replace('.code', '.boot'), 'another-boot');
  assert.equal((await finished(p.run(runner()))).status, 'success');
});
