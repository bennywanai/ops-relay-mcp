import express, { type Express } from 'express';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { metadataHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/metadata.js';
import { createOAuthMetadata, getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { adminRouter } from './admin.js';
import type { Config } from './config.js';
import { Vault } from './crypto.js';
import { DeploymentRunner } from './deployments.js';
import { createNotifier } from './notify.js';
import { OpsOAuthProvider } from './oauth.js';
import { SshPool } from './ssh.js';
import { Store } from './store.js';
import { buildMcpServer, type Ctx } from './tools.js';

export function createContext(config: Config): Ctx {
  const store = new Store(config.dataDir, new Vault(config.masterKey));
  store.pruneHistory();
  setInterval(() => store.pruneHistory(), 86_400_000).unref();
  const ssh = new SshPool(store);
  const deployer = new DeploymentRunner(store, ssh, createNotifier(config.notifyWebhookUrl));
  deployer.resume();
  return { store, ssh, deployer, config };
}

export function createApp(ctx: Ctx): Express {
  const { config, store } = ctx;
  const app = express();
  app.set('trust proxy', config.trustProxy);
  app.disable('x-powered-by');

  // 所有入口都挂在 PUBLIC_URL 的路径下面，其它地址一律返回空 404，扫描器看不出这是什么服务
  const base = new URL(config.publicUrl).pathname.replace(/\/$/, '');
  const router = express.Router();

  router.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  router.use(config.adminPath, adminRouter(ctx));

  const provider = new OpsOAuthProvider(store, base);
  const mcpUrl = new URL(`${config.publicUrl}/mcp`);
  const authOptions = { provider, issuerUrl: new URL(config.publicUrl), resourceServerUrl: mcpUrl, scopesSupported: ['ops'] };
  if (base) {
    // SDK 生成的元数据会丢掉路径，这里补上，并放到带路径的 issuer 对应的标准位置（RFC 8414 / 9728 / OIDC）
    const metadata = createOAuthMetadata(authOptions);
    for (const k of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint', 'revocation_endpoint'] as const) {
      if (metadata[k]) metadata[k] = config.publicUrl + new URL(metadata[k]).pathname;
    }
    const wellKnown = ['oauth-authorization-server', 'openid-configuration'];
    app.use(
      wellKnown.flatMap((n) => [`/.well-known/${n}${base}`, `${base}/.well-known/${n}`]),
      metadataHandler(metadata),
    );
    app.use(new URL(getOAuthProtectedResourceMetadataUrl(mcpUrl)).pathname, metadataHandler({ resource: mcpUrl.href, authorization_servers: [metadata.issuer], scopes_supported: ['ops'] }));
  }
  router.use(mcpAuthRouter(authOptions));
  router.post('/oauth/login', express.urlencoded({ extended: false, limit: '8kb' }), provider.handleLogin);

  // 个人令牌（Bearer）和 OAuth access token 走同一个校验；401 里带上元数据地址，客户端据此自动走 OAuth
  const bearer = requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) });

  // 无状态 Streamable HTTP：每个请求独立，便于放在任何反向代理后面
  router.post('/mcp', bearer, express.json({ limit: '1mb' }), async (req, res) => {
    const userId = Number(req.auth?.extra?.userId);
    const user = store.userById(userId);
    if (!user || user.disabled) {
      res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null });
      return;
    }
    const server = buildMcpServer(ctx, user);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      console.error('MCP 请求处理失败:', e);
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    }
  });

  const notAllowed = (_req: express.Request, res: express.Response) => {
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
  };
  router.get('/mcp', bearer, notAllowed);
  router.delete('/mcp', bearer, notAllowed);

  app.use(base || '/', router);
  // Express 默认的 404 和错误页有明显特征，出错时还可能带出调用栈
  app.use((_req, res) => {
    res.status(404).end();
  });
  app.use((err: { status?: number }, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(err);
    const status = err.status ?? 500;
    if (status >= 500) console.error('请求处理失败:', err);
    res.status(status).end();
  });

  return app;
}
