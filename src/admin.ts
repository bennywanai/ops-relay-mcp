import { randomBytes } from 'node:crypto';
import express, { type Request, type Response, type Router } from 'express';
import { z } from 'zod';
import { adminPage, loginPage } from './admin-page.js';
import { DB_ENGINES } from './data.js';
import { redact } from './redact.js';
import type { User } from './store.js';
import { runData, type Ctx } from './tools.js';

const SESSION_SEC = 12 * 3600;
const COOKIE = 'sid';

const name = z.string().trim().regex(/^[\w.-]{1,64}$/, '名字只能用字母、数字、下划线、点和短横线');
const grantsBody = z.object({ grants: z.array(z.object({ pattern: z.string().trim().min(1, '项目不能为空').max(200), permissions: z.array(z.string()).max(50) })).max(200) });
const databaseBody = z.object({ engine: z.enum(['', ...DB_ENGINES]), command: z.string().trim().max(2000) });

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
      const logged = redact(JSON.stringify({ ...req.params, ...req.body }));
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

  api.get('/state', (_req, res) => {
    res.json({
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
        name: p.name,
        targets: store.targetsOfProject(p.id).map((t) => ({ id: t.id, env: t.env, server: t.server_name, engine: t.db_engine, command: t.db_command })),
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
    const t = store.targetById(Number(req.params.id));
    if (!t) throw new Error('这个部署目标不存在');
    if (engine && !command) throw new Error('请填写连接命令');
    store.setTargetDatabase(t.id, engine, engine ? command : '');
  });

  action('post', '/targets/:id/database/test', 'web_test_database', async (req) => {
    const t = store.targetById(Number(req.params.id));
    if (!t) throw new Error('这个部署目标不存在');
    const rows = await runData(ssh, t, store.serverById(t.server_id)!, { kind: 'schema' }, redact);
    return { tables: new Set(rows.map((r) => r.table)).size };
  });

  return router;
}
