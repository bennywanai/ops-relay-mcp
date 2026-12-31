// 端到端测试：起一个假的 SSH 服务器（命令在本机 bash 里执行），
// 再通过真正的 MCP 客户端走 HTTP 调用中转站的工具。
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { discoverAuthorizationServerMetadata, discoverOAuthProtectedResourceMetadata, exchangeAuthorization, registerClient, startAuthorization } from '@modelcontextprotocol/sdk/client/auth.js';
import ssh2 from 'ssh2';
import { createApp, createContext } from '../src/app.js';
import { PQ_SUPPORTED, SshPool } from '../src/ssh.js';
import type { Ctx } from '../src/tools.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opsmcp-test-'));
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' }).trim();

let ctx: Ctx;
let baseUrl: string;
let adminToken: string;
let memberToken: string;
let sshServer: ssh2.Server;
let httpServer: import('node:http').Server;
let hookServer: http.Server;
const hooks: any[] = [];
const clients: Client[] = [];

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  clients.push(client);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
  const r: any = await client.callTool({ name, arguments: args });
  return { text: r.content.map((c: any) => c.text).join('\n'), isError: !!r.isError };
}

before(async () => {
  // --- 假 SSH 服务器 ---
  const hostKey = ssh2.utils.generateKeyPairSync('ed25519');
  const userKey = ssh2.utils.generateKeyPairSync('ed25519');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  sshServer = new ssh2.Server({ hostKeys: [hostKey.private] }, (client) => {
    client.on('authentication', (a) => (a.method === 'publickey' ? a.accept() : a.reject(['publickey'])));
    client.on('error', () => {});
    client.on('ready', () => {
      client.on('session', (accept) => {
        accept().on('exec', (acceptExec, _reject, info) => {
          const stream = acceptExec();
          const child = spawn('bash', ['-c', info.command], { env: { ...process.env, HOME: home } });
          stream.pipe(child.stdin);
          child.stdout.on('data', (d) => stream.write(d));
          child.stderr.on('data', (d) => stream.stderr.write(d));
          child.on('close', (code) => {
            stream.exit(code ?? 1);
            stream.end();
          });
        });
      });
    });
  });
  const sshPort = await new Promise<number>((resolve) => sshServer.listen(0, '127.0.0.1', () => resolve((sshServer.address() as net.AddressInfo).port)));

  // --- 一个「GitHub 仓库」和服务器上的检出目录 ---
  const origin = path.join(tmp, 'origin.git');
  const seed = path.join(tmp, 'seed');
  const workdir = path.join(tmp, 'srv', 'shop-api');
  fs.mkdirSync(seed);
  git(tmp, 'init', '--bare', origin);
  git(seed, 'init');
  fs.writeFileSync(path.join(seed, 'app.txt'), 'v1\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-m', 'v1');
  git(seed, 'push', origin, 'main');
  fs.mkdirSync(path.dirname(workdir), { recursive: true });
  git(tmp, 'clone', origin, workdir);
  fs.writeFileSync(path.join(seed, 'app.txt'), 'v2\n');
  git(seed, 'commit', '-am', 'v2');
  git(seed, 'push', origin, 'main');

  const logFile = path.join(tmp, 'app.log');
  fs.writeFileSync(logFile, Array.from({ length: 50 }, (_, i) => (i % 10 === 0 ? `ERROR boom ${i}` : `INFO line ${i}`)).join('\n') + '\n');

  // --- 接收部署通知的 webhook ---
  hookServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      hooks.push(JSON.parse(body));
      res.end('{}');
    });
  });
  const hookUrl = await new Promise<string>((resolve) => hookServer.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(hookServer.address() as net.AddressInfo).port}/hook`)));

  // --- 中转站 ---
  const port = await freePort();
  baseUrl = `http://localhost:${port}`;
  ctx = createContext({
    port,
    host: '127.0.0.1',
    publicUrl: baseUrl,
    dataDir: path.join(tmp, 'data'),
    masterKey: 'test-master-key-0123456789',
    allowRunCommand: true,
    trustProxy: false,
    notifyWebhookUrl: hookUrl,
    notifyOn: 'all',
    redactOutput: true,
  });
  const { store } = ctx;
  const admin = store.createUser('admin', 'admin');
  adminToken = store.issueToken(admin.id, 'pat');
  const member = store.createUser('alice', 'member');
  memberToken = store.issueToken(member.id, 'pat');
  store.setGrant(member.id, 'shop-*', 'read');

  store.upsertSshKey('main', userKey.private);
  store.upsertServer({ name: 'fake-1', host: '127.0.0.1', port: sshPort, username: 'deploy', sshKey: 'main', tags: ['prod'] });
  store.upsertProject({ name: 'shop-api', description: '商城后端', repo: 'acme/shop-api', branch: 'main' });
  store.upsertTarget({
    project: 'shop-api',
    server: 'fake-1',
    env: 'prod',
    workdir,
    runtime: 'file',
    log_path: logFile,
    deploy_command: 'echo "deployed $DEPLOY_PROJECT@$DEPLOY_REF" > deployed.txt',
    restart_command: 'echo restarted > restarted.txt',
  });
  store.upsertProject({ name: 'secret-billing' });
  store.upsertTarget({ project: 'secret-billing', server: 'fake-1', runtime: 'custom', log_command: 'echo top-secret' });

  httpServer = createApp(ctx).listen(port, '127.0.0.1');
  await new Promise((r) => httpServer.once('listening', r));
});

after(async () => {
  for (const c of clients) await c.close().catch(() => {});
  ctx.ssh.closeAll();
  httpServer.close();
  httpServer.closeAllConnections();
  sshServer.close();
  hookServer.close();
  hookServer.closeAllConnections();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('没有令牌会被拒绝，并告诉客户端去哪里走 OAuth', async () => {
  const res = await fetch(`${baseUrl}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate') ?? '', /resource_metadata=".*\/\.well-known\/oauth-protected-resource\/mcp"/);
  const bad = await fetch(`${baseUrl}/mcp`, { method: 'POST', headers: { authorization: 'Bearer ops_nope' }, body: '{}' });
  assert.equal(bad.status, 401);
});

test('管理员能看到管理工具，成员看不到', async () => {
  const adminTools = (await (await connect(adminToken)).listTools()).tools.map((t) => t.name);
  const memberTools = (await (await connect(memberToken)).listTools()).tools.map((t) => t.name);
  assert.ok(adminTools.includes('admin_upsert_server') && adminTools.includes('run_command'));
  assert.ok(memberTools.includes('get_logs') && memberTools.includes('deploy'));
  assert.ok(!memberTools.some((t) => t.startsWith('admin_') || t === 'run_command'));
});

test('通过 SSH 取日志，并能在服务器端 grep', async () => {
  const c = await connect(adminToken);
  const all = await call(c, 'get_logs', { project: 'shop-api', lines: 5 });
  assert.equal(all.isError, false);
  assert.match(all.text, /shop-api \(prod\) @ fake-1/);
  assert.match(all.text, /INFO line 49/);
  assert.ok(!all.text.includes('INFO line 44'));

  const errors = await call(c, 'get_logs', { project: 'shop-api', grep: 'error', lines: 3 });
  assert.deepEqual(errors.text.split('\n').slice(1), ['ERROR boom 20', 'ERROR boom 30', 'ERROR boom 40']);

  // 首次连接后记录了主机指纹
  assert.match(ctx.store.serverByName('fake-1')!.host_fingerprint ?? '', /^SHA256:/);
});

test('grep 参数不能注入 shell 命令', async () => {
  const c = await connect(adminToken);
  const marker = path.join(tmp, 'pwned');
  await call(c, 'get_logs', { project: 'shop-api', grep: `x'; touch ${marker}; echo '` });
  await call(c, 'get_logs', { project: 'shop-api', grep: `$(touch ${marker})` });
  assert.equal(fs.existsSync(marker), false);
});

test('成员只能读被授权的项目，不能部署，也看不到别的项目', async () => {
  const c = await connect(memberToken);
  const list = JSON.parse((await call(c, 'list_projects')).text);
  assert.deepEqual(list.items.map((p: any) => p.name), ['shop-api']);
  assert.equal((await call(c, 'get_logs', { project: 'shop-api', lines: 1 })).isError, false);

  const hidden = await call(c, 'get_logs', { project: 'secret-billing' });
  assert.ok(hidden.isError && !hidden.text.includes('top-secret'));
  const deploy = await call(c, 'deploy', { project: 'shop-api', confirm: true });
  assert.ok(deploy.isError);
  assert.match(deploy.text, /只读权限/);
  const restart = await call(c, 'restart', { project: 'shop-api', confirm: true });
  assert.ok(restart.isError);
});

test('部署：先预览，确认后更新代码并执行部署命令', async () => {
  const c = await connect(adminToken);
  const workdir = path.join(tmp, 'srv', 'shop-api');
  const beforeSha = git(workdir, 'rev-parse', 'HEAD');

  const plan = JSON.parse((await call(c, 'deploy', { project: 'shop-api' })).text);
  assert.equal(plan.dry_run, true);
  assert.equal(git(workdir, 'rev-parse', 'HEAD'), beforeSha, '预览不应改动服务器');
  assert.equal(fs.existsSync(path.join(workdir, 'deployed.txt')), false);

  const started = JSON.parse((await call(c, 'deploy', { project: 'shop-api', confirm: true })).text);
  const done = JSON.parse((await call(c, 'get_deployment', { id: started.deployment_id, wait_seconds: 30 })).text);
  assert.equal(done.status, 'success', done.output_tail);
  assert.equal(done.results[0].before, beforeSha.slice(0, 12));
  assert.notEqual(done.results[0].after, done.results[0].before);
  assert.equal(fs.readFileSync(path.join(workdir, 'app.txt'), 'utf8'), 'v2\n');
  assert.equal(fs.readFileSync(path.join(workdir, 'deployed.txt'), 'utf8'), 'deployed shop-api@main\n');

  // 回滚到旧提交
  const back = JSON.parse((await call(c, 'deploy', { project: 'shop-api', ref: beforeSha, confirm: true })).text);
  const rolled = JSON.parse((await call(c, 'get_deployment', { id: back.deployment_id, wait_seconds: 30 })).text);
  assert.equal(rolled.status, 'success', rolled.output_tail);
  assert.equal(fs.readFileSync(path.join(workdir, 'app.txt'), 'utf8'), 'v1\n');

  const history = JSON.parse((await call(c, 'list_deployments', { project: 'shop-api' })).text);
  assert.equal(history.length, 2);
  const status = await call(c, 'project_status', { project: 'shop-api' });
  assert.match(status.text, /当前代码\n[0-9a-f]{7,} v1/);
});

test('部署命令失败会如实报告', async () => {
  const c = await connect(adminToken);
  ctx.store.upsertTarget({ project: 'secret-billing', server: 'fake-1', workdir: tmp, deploy_command: 'echo about-to-fail; exit 3' });
  const started = JSON.parse((await call(c, 'deploy', { project: 'secret-billing', confirm: true })).text);
  const done = JSON.parse((await call(c, 'get_deployment', { id: started.deployment_id, wait_seconds: 30 })).text);
  assert.equal(done.status, 'failed');
  assert.equal(done.results[0].exit_code, 3);
  assert.match(done.output_tail, /about-to-fail/);
});

test('重启与 run_command', async () => {
  const c = await connect(adminToken);
  const dry = JSON.parse((await call(c, 'restart', { project: 'shop-api' })).text);
  assert.equal(dry.dry_run, true);
  assert.match((await call(c, 'restart', { project: 'shop-api', confirm: true })).text, /fake-1: 成功/);
  assert.ok(fs.existsSync(path.join(tmp, 'srv', 'shop-api', 'restarted.txt')));
  assert.match((await call(c, 'run_command', { server: 'fake-1', command: 'echo hi-$((1+2))' })).text, /exit 0\nhi-3/);
});

async function deployAndWait(c: Client, tool: 'deploy' | 'rollback', args: Record<string, unknown>) {
  const started = await call(c, tool, { ...args, confirm: true });
  assert.equal(started.isError, false, started.text);
  return JSON.parse((await call(c, 'get_deployment', { id: JSON.parse(started.text).deployment_id, wait_seconds: 40 })).text);
}

test('健康检查、自动回滚、一步回滚、通知', async () => {
  const c = await connect(adminToken);
  const origin = path.join(tmp, 'origin.git');
  const seed = path.join(tmp, 'seed');
  const workdir = path.join(tmp, 'srv', 'web');
  git(tmp, 'clone', origin, workdir);
  const v2 = git(workdir, 'rev-parse', 'HEAD');
  const push = (content: string) => {
    fs.writeFileSync(path.join(seed, 'app.txt'), content);
    git(seed, 'commit', '-am', content.trim());
    git(seed, 'push', origin, 'main');
    return git(seed, 'rev-parse', 'HEAD');
  };
  ctx.store.upsertProject({ name: 'web', branch: 'main' });
  // cat 会读光 stdin：检查命令不能吃掉脚本剩下的内容
  ctx.store.upsertTarget({ project: 'web', server: 'fake-1', workdir, runtime: 'custom', log_command: 'echo "ERROR db password=hunter2x"', deploy_command: 'true', health_command: 'cat; ! grep -q broken app.txt', health_timeout: 5, auto_rollback: true });

  const v3 = push('v3\n');
  const good = await deployAndWait(c, 'deploy', { project: 'web' });
  assert.equal(good.status, 'success', good.output_tail);
  assert.equal(good.results[0].health, 'passed');

  push('broken\n');
  const bad = await deployAndWait(c, 'deploy', { project: 'web' });
  assert.equal(bad.status, 'failed', bad.output_tail);
  assert.equal(bad.results[0].health, 'failed');
  assert.equal(bad.results[0].auto_rollback, 'success', bad.output_tail);
  assert.equal(git(workdir, 'rev-parse', 'HEAD'), v3);

  const plan = JSON.parse((await call(c, 'rollback', { project: 'web' })).text);
  assert.deepEqual([plan.dry_run, plan.plan[0].from, plan.plan[0].to], [true, v3.slice(0, 12), v2.slice(0, 12)]);
  assert.equal(git(workdir, 'rev-parse', 'HEAD'), v3, '预览不应改动服务器');
  const back = await deployAndWait(c, 'rollback', { project: 'web' });
  assert.equal(back.status, 'success', back.output_tail);
  assert.equal(back.kind, 'rollback');
  assert.equal(git(workdir, 'rev-parse', 'HEAD'), v2);
  const none = await call(c, 'rollback', { project: 'web' });
  assert.ok(none.isError && /找不到/.test(none.text));

  // 不开 auto_rollback 时停在新版本，只报告失败
  ctx.store.upsertTarget({ project: 'web', server: 'fake-1', auto_rollback: false });
  const stay = await deployAndWait(c, 'deploy', { project: 'web' });
  assert.deepEqual([stay.status, stay.results[0].auto_rollback], ['failed', undefined]);
  assert.equal(fs.readFileSync(path.join(workdir, 'app.txt'), 'utf8'), 'broken\n');

  const mine = hooks.filter((h) => h.deployment.project === 'web').map((h) => h.event);
  assert.deepEqual(mine, ['deploy.success', 'deploy.failed', 'rollback.success', 'deploy.failed']);

  const member = await connect(memberToken);
  assert.ok((await call(member, 'rollback', { project: 'web', confirm: true })).isError);
});

test('一键诊断与全局巡检能发现问题，日志里的密钥被打码', async () => {
  const c = await connect(adminToken);
  const d = await call(c, 'diagnose_project', { project: 'web' });
  assert.equal(d.isError, false, d.text);
  assert.match(d.text, /\[critical\] fake-1: 健康检查没有通过/);
  assert.match(d.text, /最近一次部署 #\d+ 的状态是 failed/);
  assert.match(d.text, /ERROR db password=\*\*\*/);
  assert.ok(!d.text.includes('hunter2x'));

  // health_url 走 curl
  const target = { project: 'web', server: 'fake-1' };
  ctx.store.upsertTarget({ ...target, env: 'url-ok', runtime: 'custom', health_url: `${baseUrl}/healthz` });
  ctx.store.upsertTarget({ ...target, env: 'url-bad', runtime: 'custom', health_url: `${baseUrl}/missing` });
  const r = JSON.parse((await call(c, 'find_issues', { query: 'web' })).text);
  const health = r.issues.filter((i: any) => /健康检查没有通过/.test(i.message)).map((i: any) => i.env);
  assert.deepEqual(health.sort(), ['prod', 'url-bad'], JSON.stringify(r));
  assert.deepEqual(r.checked, { projects: 1, servers: 1 });

  const member = await connect(memberToken);
  assert.ok(!(await call(member, 'find_issues')).text.includes('"web"'));
  assert.deepEqual((await c.listPrompts()).prompts.map((p) => p.name).sort(), ['estate_check', 'safe_deploy', 'troubleshoot']);
});

test('管理员可以通过对话维护清单，并留下审计记录', async () => {
  const c = await connect(adminToken);
  assert.equal((await call(c, 'admin_upsert_server', { name: 'web-9', host: '10.0.0.9', ssh_key: 'main', tags: ['hk'] })).isError, false);
  assert.equal((await call(c, 'admin_upsert_project', { name: 'blog', repo: 'https://github.com/acme/blog.git' })).isError, false);
  assert.equal((await call(c, 'admin_upsert_target', { project: 'blog', server: 'web-9', runtime: 'pm2', service: 'blog' })).isError, false);
  const p = JSON.parse((await call(c, 'get_project', { project: 'blog' })).text);
  assert.equal(p.repo, 'acme/blog');
  assert.equal(p.targets[0].runtime, 'pm2');
  const servers = JSON.parse((await call(c, 'list_servers', { tag: 'hk' })).text);
  assert.deepEqual(servers.items.map((s: any) => s.name), ['web-9']);
  const audit = JSON.parse((await call(c, 'admin_audit_log', { tool: 'admin_upsert_project' })).text);
  assert.equal(audit[0].user_name, 'admin');
});

test('主机指纹变化时拒绝连接', async () => {
  const c = await connect(adminToken);
  const s = ctx.store.serverByName('fake-1')!;
  ctx.ssh.closeAll();
  ctx.store.setServerFingerprint(s.id, 'SHA256:somethingelse');
  const r = await call(c, 'server_health', { server: 'fake-1' });
  assert.ok(r.isError);
  assert.match(r.text, /主机指纹变了/);
  ctx.store.setServerFingerprint(s.id, s.host_fingerprint!);
});

test('凭据在数据库里是加密的', () => {
  const raw = fs.readFileSync(path.join(tmp, 'data', 'ops.db'));
  const wal = fs.existsSync(path.join(tmp, 'data', 'ops.db-wal')) ? fs.readFileSync(path.join(tmp, 'data', 'ops.db-wal')) : Buffer.alloc(0);
  const all = Buffer.concat([raw, wal]).toString('latin1');
  assert.ok(!all.includes('PRIVATE KEY'));
  assert.ok(!all.includes(adminToken));
});

test('随机入口路径：路径外只有空 404，路径内 OAuth 全流程可用', async () => {
  const port = await freePort();
  const origin = `http://localhost:${port}`;
  const base = '/3f9c-secret_path';
  const server = createApp({ ...ctx, config: { ...ctx.config, port, publicUrl: origin + base } }).listen(port, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    for (const p of ['/', '/mcp', '/healthz', '/authorize', '/token', '/register', '/oauth/login', '/favicon.ico', '/%', '/3f9c', '/.well-known/oauth-authorization-server', '/.well-known/openid-configuration', '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      for (const method of ['GET', 'POST', 'OPTIONS']) {
        const res = await fetch(origin + p, { method });
        assert.equal(res.status, 404, `${method} ${p}`);
        assert.equal(await res.text(), '');
        assert.deepEqual([...res.headers.keys()].filter((h) => !['connection', 'content-length', 'date', 'keep-alive'].includes(h)), [], `${method} ${p}`);
      }
    }

    // 用官方 SDK 的发现流程，从 401 一路走到拿到令牌
    const mcp = `${origin}${base}/mcp`;
    const denied = await fetch(mcp, { method: 'POST' });
    assert.equal(denied.status, 401);
    const resourceMetadataUrl = /resource_metadata="([^"]+)"/.exec(denied.headers.get('www-authenticate') ?? '')![1];
    const resource = await discoverOAuthProtectedResourceMetadata(mcp, { resourceMetadataUrl });
    assert.equal(resource.resource, mcp);
    const issuer = resource.authorization_servers![0];
    const metadata = (await discoverAuthorizationServerMetadata(issuer))!;
    assert.equal(metadata.issuer, issuer);
    const redirectUrl = 'http://localhost:9/callback';
    const clientInformation = await registerClient(issuer, { metadata, clientMetadata: { client_name: 'x', redirect_uris: [redirectUrl], token_endpoint_auth_method: 'none' } });
    const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, { metadata, clientInformation, redirectUrl });
    const page = await (await fetch(authorizationUrl)).text();
    assert.ok(!/运维|牧码|ops/i.test(page), '授权页不应出现产品特征');
    const login = await fetch(new URL(/action="([^"]+)"/.exec(page)![1], authorizationUrl), {
      method: 'POST',
      redirect: 'manual',
      body: new URLSearchParams({ request_id: /name="request_id" value="([^"]+)"/.exec(page)![1], token: adminToken }),
    });
    const authorizationCode = new URL(login.headers.get('location')!).searchParams.get('code')!;
    const tokens = await exchangeAuthorization(issuer, { metadata, clientInformation, authorizationCode, codeVerifier, redirectUri: redirectUrl });
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(mcp), { requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } } }));
    clients.push(client);
    assert.equal(JSON.parse((await call(client, 'whoami')).text).user, 'admin');
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('SSH 抗量子：显示协商结果；强制模式不会降级', async () => {
  const { text } = await call(await connect(adminToken), 'server_health', { server: 'fake-1' });
  assert.match(text, PQ_SUPPORTED ? /mlkem768x25519-sha256（抗量子）/ : /curve25519-sha256.*（不抗量子/);
  if (!PQ_SUPPORTED) {
    assert.throws(() => new SshPool(ctx.store, { requirePq: true }), /Node 24/);
    return;
  }
  const strict = new SshPool(ctx.store, { requirePq: true });
  const old = new ssh2.Server({ hostKeys: [ssh2.utils.generateKeyPairSync('ed25519').private], algorithms: { kex: ['curve25519-sha256'] } }, (c) => c.on('error', () => {}));
  await new Promise<void>((r) => old.listen(0, '127.0.0.1', () => r()));
  try {
    assert.equal((await strict.exec(ctx.store.serverByName('fake-1')!, 'echo hi')).code, 0);
    ctx.store.upsertServer({ name: 'old-ssh', host: '127.0.0.1', port: (old.address() as net.AddressInfo).port, username: 'x', sshKey: 'main' });
    await assert.rejects(strict.exec(ctx.store.serverByName('old-ssh')!, 'echo hi'), /SSH_REQUIRE_PQ/);
  } finally {
    strict.closeAll();
    old.close();
  }
});

test('OAuth：动态注册 → 授权页输入个人令牌 → 换取 access token → 调用 MCP', async () => {
  const redirectUri = 'http://localhost:9/callback';
  const meta = await (await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)).json();
  const reg = await (
    await fetch(meta.registration_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Some <Agent>', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
    })
  ).json();
  assert.ok(reg.client_id);

  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const authUrl = new URL(meta.authorization_endpoint);
  authUrl.search = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz' }).toString();
  const page = await (await fetch(authUrl)).text();
  assert.ok(page.includes('Some &lt;Agent&gt;'), '客户端名字必须转义');
  const requestId = /name="request_id" value="([^"]+)"/.exec(page)![1];

  const login = (token: string) =>
    fetch(`${baseUrl}/oauth/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ request_id: requestId, token }) });
  assert.equal((await login('ops_wrong')).status, 401);
  const ok = await login(memberToken);
  assert.equal(ok.status, 302);
  const back = new URL(ok.headers.get('location')!);
  assert.equal(back.searchParams.get('state'), 'xyz');

  const exchange = (v: string) =>
    fetch(meta.token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: back.searchParams.get('code')!, code_verifier: v, client_id: reg.client_id, redirect_uri: redirectUri }),
    });
  const tokens = await (await exchange(verifier)).json();
  assert.ok(tokens.access_token && tokens.refresh_token, JSON.stringify(tokens));
  assert.notEqual((await exchange(verifier)).status, 200, '授权码只能用一次');

  const c = await connect(tokens.access_token);
  assert.equal(JSON.parse((await call(c, 'whoami')).text).user, 'alice');

  const refreshed = await (
    await fetch(meta.token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: reg.client_id }),
    })
  ).json();
  assert.ok(refreshed.access_token);

  // 禁用用户后，个人令牌和 OAuth 令牌都立即失效
  ctx.store.setUserDisabled('alice', true);
  for (const t of [memberToken, refreshed.access_token]) {
    const res = await fetch(`${baseUrl}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 401);
  }
});
