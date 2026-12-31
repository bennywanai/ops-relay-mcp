import express, { type Express } from 'express';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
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
  const ssh = new SshPool(store);
  return { store, ssh, deployer: new DeploymentRunner(store, ssh, createNotifier(config.notifyWebhookUrl, config.notifyOn)), config };
}

export function createApp(ctx: Ctx): Express {
  const { config, store } = ctx;
  const app = express();
  app.set('trust proxy', config.trustProxy);
  app.disable('x-powered-by');

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  app.use(config.adminPath, adminRouter(ctx));

  const provider = new OpsOAuthProvider(store);
  const mcpUrl = new URL(`${config.publicUrl}/mcp`);
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: new URL(config.publicUrl),
      resourceServerUrl: mcpUrl,
      scopesSupported: ['ops'],
      resourceName: 'Ops Relay MCP',
    }),
  );
  app.post('/oauth/login', express.urlencoded({ extended: false, limit: '8kb' }), provider.handleLogin);

  // 个人令牌（Bearer）和 OAuth access token 走同一个校验；401 里带上元数据地址，客户端据此自动走 OAuth
  const bearer = requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) });

  // 无状态 Streamable HTTP：每个请求独立，便于放在任何反向代理后面
  app.post('/mcp', bearer, express.json({ limit: '1mb' }), async (req, res) => {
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
  app.get('/mcp', bearer, notAllowed);
  app.delete('/mcp', bearer, notAllowed);

  return app;
}
