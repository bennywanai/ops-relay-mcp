import { randomBytes } from 'node:crypto';
import express, { type Request, type Response, type Router } from 'express';
import ssh2 from 'ssh2';
import { z } from 'zod';
import { adminPage, loginPage } from './admin-page.js';
import { DB_ENGINES } from './data.js';
import { checkToken } from './github.js';
import { redact } from './redact.js';
import { assertRef, statusScript } from './runtime.js';
import { ACTIONS, RUNTIMES, type Server, type Target, type User } from './store.js';
import { bypassedScript, runData, type Ctx } from './tools.js';

const SESSION_SEC = 12 * 3600;
const COOKIE = 'sid';

const name = z.string().trim().regex(/^[\w.-]{1,64}$/, '名字只能用字母、数字、下划线、点和短横线');
const grantsBody = z.object({ grants: z.array(z.object({ pattern: z.string().trim().min(1, '项目不能为空').max(200), permissions: z.array(z.string()).max(50) })).max(200) });
const databaseBody = z.object({ engine: z.enum(['', ...DB_ENGINES]), command: z.string().trim().max(2000) });

/** 不带空白的短文本，如主机名、用户名 */
const word = (what: string) => z.string().trim().max(255).regex(/^\S+$/, `请填写${what}，不能有空格`);
const optional = z.string().trim().max(2000).default('');
const tags = z.array(z.string().trim().min(1).max(64)).max(30).default([]);
/** create=true 时名字已存在就报错，避免把已有的覆盖掉 */
const create = z.boolean().default(false);
const keyBody = z.object({ name, private_key: z.string().max(20_000).default(''), passphrase: z.string().max(1000).default('') });
const githubBody = z.object({ name, token: word('令牌') });
const serverBody = z.object({
  create, host: word('IP 或域名'), port: z.number('端口要填数字').int().min(1).max(65535), username: word('登录用户'),
  ssh_key: optional, password: z.string().max(1000).default(''), clear_password: z.boolean().default(false), jump: optional, note: optional, tags,
});
const projectBody = z.object({ create, description: optional, repo: optional, branch: optional, github_account: optional, tags });
const targetBody = z.object({
  create, project: z.string(), server: z.string().min(1, '请选择服务器'), env: name, runtime: z.enum(RUNTIMES),
  workdir: optional.refine((s) => !s || s.startsWith('/'), '项目目录要写完整路径，以 / 开头'),
  service: optional, log_path: optional, log_command: optional, deploy_command: optional, restart_command: optional, status_command: optional,
  git_update: z.boolean(), health_url: optional, health_command: optional, health_timeout: z.number('等待时间要填数字').int().min(5).max(600), auto_rollback: z.boolean(),
  // 不传就保持原样，免得漏传时把禁用的操作放开
  rollback_command: z.string().trim().max(2000).optional(), preview_command: z.string().trim().max(2000).optional(), disabled: z.array(z.enum(ACTIONS)).optional(),
});

/** 这些字段只进不出：不返回给页面，也不写进操作记录 */
const SECRET_FIELDS = ['private_key', 'passphrase', 'password', 'token'];

/** 校验私钥并算出公钥。格式不对、口令不对都会报错。 */
function publicKeyOf(privateKey: string, passphrase?: string): string {
  const parsed = ssh2.utils.parseKey(privateKey, passphrase);
  if (parsed instanceof Error) throw new Error(/passphrase/i.test(parsed.message) ? '这把私钥有口令，口令没填或不对' : '看不懂这把私钥，请粘贴完整的私钥内容');
  const key = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!key.isPrivateKey()) throw new Error('这是公钥，请粘贴私钥');
  return `${key.type} ${key.getPublicSSH().toString('base64')}`;
}

function sessionToken(req: Request): string {
  const m = /(?:^|;\s*)sid=([\w-]+)/.exec(req.headers.cookie ?? '');
  return m?.[1] ?? '';
}

/**
 * 网页后台：给 AI 建接入身份、勾选权限、发放和吊销令牌、填写数据库连接、看操作记录。
 * 只有管理员的个人令牌能登录。没登录时不透露这是什么产品。
 */
export function adminRouter(ctx: Ctx): Router {
  const { store, ssh, config } = ctx;
  const router = express.Router();
  // PUBLIC_URL 可以自带路径前缀，页面里的地址和 cookie 都要算上
  const base = new URL(config.publicUrl).pathname.replace(/\/+$/, '') + config.adminPath;
  const cookie = { httpOnly: true, sameSite: 'strict' as const, secure: config.publicUrl.startsWith('https:'), path: base };

  const currentAdmin = (req: Request): User | undefined => {
    const user = store.verifyToken(sessionToken(req), ['web'])?.user;
    return user?.role === 'admin' ? user : undefined;
  };

  const page = (res: Response, status: number, html: (nonce: string) => string) => {
    const nonce = randomBytes(16).toString('base64');
    res
      .status(status)
      .set('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`)
      .type('html')
      .send(html(nonce));
  };

  router.use((_req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex', 'X-Content-Type-Options': 'nosniff' });
    next();
  });

  router.get('/', (req, res) => {
    const user = currentAdmin(req);
    page(res, 200, (nonce) => (user ? adminPage(nonce, base) : loginPage(nonce, base)));
  });

  router.post('/login', express.urlencoded({ extended: false, limit: '8kb' }), (req, res) => {
    const auth = store.verifyToken(String(req.body?.token ?? '').trim(), ['pat']);
    if (auth?.user.role !== 'admin') return page(res, 401, (nonce) => loginPage(nonce, base, '登录失败'));
    store.purgeExpiredTokens();
    res.cookie(COOKIE, store.issueToken(auth.user.id, 'web', { ttlSec: SESSION_SEC, parentId: auth.row.id }), { ...cookie, maxAge: SESSION_SEC * 1000 });
    res.redirect(303, base);
  });

  // ---------- 以下都要求已登录；自定义请求头挡住跨站请求 ----------

  const api = express.Router();
  router.use('/api', api);
  api.use((req, res, next) => {
    const user = currentAdmin(req);
    if (!user) return void res.status(401).json({ error: '登录已过期' });
    if (req.method !== 'GET' && req.headers['x-requested-with'] !== 'fetch') return void res.status(403).json({ error: '请求来源不对' });
    res.locals.admin = user;
    next();
  }, express.json({ limit: '256kb' }));

  /** 登记一个写操作：统一写审计日志，出错返回可读的原因。handler 返回 [审计内容, 响应]。 */
  const action = (method: 'post' | 'put' | 'delete', path: string, tool: string, handler: (req: Request, admin: User) => unknown) => {
    api[method](path, async (req, res) => {
      const admin: User = res.locals.admin;
      const started = Date.now();
      const secrets = Object.fromEntries(SECRET_FIELDS.filter((k) => req.body?.[k]).map((k) => [k, '***']));
      const logged = redact(JSON.stringify({ ...req.params, ...req.body, ...secrets }));
      try {
        const result = await handler(req, admin);
        store.audit(admin.name, tool, logged, true, null, Date.now() - started);
        res.json(result ?? { ok: true });
      } catch (e) {
        const msg = e instanceof z.ZodError ? e.issues.map((i) => i.message).join('；') : e instanceof Error ? e.message : String(e);
        store.audit(admin.name, tool, logged, false, msg, Date.now() - started);
        res.status(400).json({ error: msg });
      }
    });
  };

  const userOf = (req: Request): User => {
    const u = store.userById(Number(req.params.id));
    if (!u) throw new Error('这个身份不存在');
    return u;
  };

  const serverOf = (req: Request): Server => {
    const s = store.serverByName(String(req.params.name));
    if (!s) throw new Error('这台服务器不存在');
    return s;
  };
  const targetOf = (req: Request): Target => {
    const t = store.targetById(Number(req.params.id));
    if (!t) throw new Error('这个部署位置不存在');
    return t;
  };
  const publicKey = (id: number): string | null => {
    try {
      const m = store.sshKeyMaterial(id)!;
      return publicKeyOf(m.privateKey, m.passphrase);
    } catch {
      return null; // 命令行可以存入这里不认识的格式，不影响其它内容显示
    }
  };

  api.get('/state', (_req, res) => {
    const keys = store.listSshKeys();
    const accounts = store.listGithubAccounts();
    const servers = store.searchServers();
    const nameOf = (list: { id: number; name: string }[], id: number | null) => list.find((x) => x.id === id)?.name ?? '';
    res.json({
      sshKeys: keys.map((k) => ({ name: k.name, servers: k.servers, publicKey: publicKey(k.id) })),
      githubAccounts: accounts.map((a) => ({ name: a.name, projects: a.projects })),
      servers: servers.map((s) => ({
        name: s.name, host: s.host, port: s.port, username: s.username, sshKey: nameOf(keys, s.ssh_key_id), hasPassword: s.password_enc !== null,
        jump: nameOf(servers, s.jump_server_id), tags: JSON.parse(s.tags), note: s.note, fingerprint: s.host_fingerprint,
      })),
      me: res.locals.admin.name,
      mcpUrl: `${config.publicUrl}/mcp`,
      runCommand: config.allowRunCommand,
      users: store.listUsers().map((u) => ({
        id: u.id,
        name: u.name,
        role: u.role,
        disabled: !!u.disabled,
        grants: store.grantsOf(u.id).map((g) => ({ pattern: g.pattern, permissions: g.permissions })),
        tokens: store.listTokens(u.id).map((t) => ({ id: t.id, name: t.name, created: t.created_at, lastUsed: t.last_used_at })),
      })),
      projects: store.searchProjects().map((p) => ({
        name: p.name, description: p.description, repo: p.repo, branch: p.branch, githubAccount: nameOf(accounts, p.github_account_id), tags: JSON.parse(p.tags),
        targets: store.targetsOfProject(p.id).map(({ project_id, server_id, server_name, ...t }) => ({ ...t, server: server_name })),
      })),
    });
  });

  api.get('/audit', (_req, res) => {
    res.json(store.listAudit({ limit: 100 }));
  });

  action('post', '/logout', 'web_logout', (req) => store.revokeTokenByValue(sessionToken(req)));

  action('post', '/users', 'web_create_user', (req) => {
    const n = name.parse(req.body?.name);
    if (store.userByName(n)) throw new Error(`名字 ${n} 已经有了`);
    const u = store.createUser(n, 'member');
    return { id: u.id, token: store.issueToken(u.id, 'pat', { name: 'web' }) };
  });

  action('put', '/users/:id/disabled', 'web_set_disabled', (req, admin) => {
    const u = userOf(req);
    if (u.id === admin.id) throw new Error('不能停用自己');
    store.setUserDisabled(u.name, z.boolean().parse(req.body?.disabled));
  });

  action('put', '/users/:id/grants', 'web_set_grants', (req) => {
    const u = userOf(req);
    if (u.role === 'admin') throw new Error('管理员本来就有全部权限');
    const { grants } = grantsBody.parse(req.body);
    if (new Set(grants.map((g) => g.pattern)).size !== grants.length) throw new Error('同一个项目写了两条，请合并');
    store.replaceGrants(u.id, grants);
  });

  action('post', '/users/:id/tokens', 'web_create_token', (req) => ({ token: store.issueToken(userOf(req).id, 'pat', { name: z.string().trim().max(64).parse(req.body?.name ?? '') }) }));

  action('delete', '/tokens/:id', 'web_revoke_token', (req) => {
    if (!store.revokeTokenById(Number(req.params.id))) throw new Error('这个令牌不存在');
  });

  action('put', '/targets/:id/database', 'web_set_database', (req) => {
    const { engine, command } = databaseBody.parse(req.body);
    const t = targetOf(req);
    if (engine && !command) throw new Error('请填写连接命令');
    store.setTargetDatabase(t.id, engine, engine ? command : '');
  });

  action('post', '/targets/:id/database/test', 'web_test_database', async (req) => {
    const t = targetOf(req);
    const rows = await runData(ssh, t, store.serverById(t.server_id)!, { kind: 'schema' }, redact);
    return { tables: new Set(rows.map((r) => r.table)).size };
  });

  // ---------- 密钥、服务器、项目 ----------

  action('post', '/ssh-keys', 'web_add_ssh_key', (req) => {
    const k = keyBody.parse(req.body);
    if (store.sshKeyIdByName(k.name) !== undefined) throw new Error(`密钥 ${k.name} 已经有了，请换个名字`);
    // 没有粘贴私钥就在这里生成，私钥从头到尾不离开中转站
    const material = k.private_key.trim() ? k.private_key.trim() + '\n' : ssh2.utils.generateKeyPairSync('ed25519').private;
    publicKeyOf(material, k.passphrase || undefined);
    store.upsertSshKey(k.name, material, k.passphrase || undefined);
  });

  action('delete', '/ssh-keys/:name', 'web_delete_ssh_key', (req) => {
    if (!store.deleteSshKey(String(req.params.name))) throw new Error('这把密钥不存在');
  });

  action('post', '/github-accounts', 'web_save_github_account', async (req) => {
    const a = githubBody.parse(req.body);
    const id = store.githubAccountIdByName(a.name);
    const apiBase = (id !== undefined && store.githubCredential(id)?.apiBase) || 'https://api.github.com';
    const login = await checkToken(apiBase, a.token);
    store.upsertGithubAccount(a.name, a.token, apiBase);
    return { login };
  });

  action('delete', '/github-accounts/:name', 'web_delete_github_account', (req) => {
    if (!store.deleteGithubAccount(String(req.params.name))) throw new Error('这个账号不存在');
  });

  action('put', '/servers/:name', 'web_save_server', (req) => {
    const s = serverBody.parse(req.body);
    const existing = store.serverByName(String(req.params.name));
    if (s.create && existing) throw new Error(`服务器 ${existing.name} 已经有了`);
    const n = existing?.name ?? name.parse(req.params.name);
    const hasPassword = s.password || (existing?.password_enc && !s.clear_password);
    if (!s.ssh_key && !hasPassword) throw new Error('请选择 SSH 密钥，或者填写密码');
    store.upsertServer({
      name: n, host: s.host, port: s.port, username: s.username, sshKey: s.ssh_key, password: s.password || (s.clear_password ? '' : undefined), jump: s.jump, note: s.note, tags: s.tags,
    });
  });

  action('delete', '/servers/:name', 'web_delete_server', (req) => {
    const s = serverOf(req);
    const via = store.searchServers().filter((x) => x.jump_server_id === s.id).map((x) => x.name);
    if (via.length) throw new Error(`这些服务器要经过它连接，先改掉它们的跳板机：${via.join('、')}`);
    store.deleteServer(s.name);
  });

  action('post', '/servers/:name/host-key', 'web_read_host_key', (req) => {
    const s = serverOf(req);
    const jump = s.jump_server_id !== null ? store.serverById(s.jump_server_id) : undefined;
    if (jump && !jump.host_fingerprint) throw new Error(`先核对跳板机 ${jump.name} 的指纹`);
    return ssh.hostKey(s);
  });

  action('put', '/servers/:name/host-key', 'web_trust_host_key', (req) => {
    store.setServerFingerprint(serverOf(req).id, z.string().regex(/^SHA256:[\w+/]{43}$/, '指纹格式不对').parse(req.body?.fingerprint));
  });

  action('post', '/servers/:name/test', 'web_test_server', async (req) => {
    const r = await ssh.exec(serverOf(req), 'echo "$(id -un)@$(hostname), $(uname -sr)"', { timeoutSec: 20, maxChars: 500 });
    return { output: r.output.trim() };
  });

  action('put', '/projects/:name', 'web_save_project', (req) => {
    const p = projectBody.parse(req.body);
    const existing = store.projectByName(String(req.params.name));
    if (p.create && existing) throw new Error(`项目 ${existing.name} 已经有了`);
    if (p.branch) assertRef(p.branch);
    store.upsertProject({ name: existing?.name ?? name.parse(req.params.name), description: p.description, repo: p.repo, branch: p.branch, githubAccount: p.github_account, tags: p.tags });
  });

  action('delete', '/projects/:name', 'web_delete_project', (req) => {
    if (!store.deleteProject(String(req.params.name))) throw new Error('这个项目不存在');
  });

  action('put', '/targets', 'web_save_target', async (req) => {
    const { create: isNew, ...t } = targetBody.parse(req.body);
    const p = store.projectByName(t.project);
    if (isNew && p && store.targetsOfProject(p.id).some((x) => x.server_name === t.server && x.env === t.env)) throw new Error(`${t.server} 上已经有 ${t.env} 环境了`);
    const saved = store.upsertTarget(t);
    // 只是提醒，连不上服务器也不影响保存
    return { warning: await bypassedScript(ssh, saved, store.serverById(saved.server_id)!).catch(() => undefined) };
  });

  action('delete', '/targets/:id', 'web_delete_target', (req) => store.deleteTargetById(targetOf(req).id));

  action('post', '/targets/:id/check', 'web_check_target', async (req) => {
    const t = targetOf(req);
    const r = await ssh.exec(store.serverById(t.server_id)!, statusScript(t), { timeoutSec: 30, maxChars: 4000 });
    return { output: redact(r.output.trim()) };
  });

  return router;
}
