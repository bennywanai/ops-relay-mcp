import { randomBytes } from 'node:crypto';
import type { Request, Response } from 'express';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import { InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Store } from './store.js';

const ACCESS_TTL = 3600;
const REFRESH_TTL = 30 * 86400;
const SCOPE = 'ops';
const MAX_PENDING = 1000;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

interface Pending {
  client: OAuthClientInformationFull;
  params: AuthorizationParams;
  expires: number;
}
interface Code {
  clientId: string;
  userId: number;
  /** 登录时用的个人令牌 */
  patId: number;
  codeChallenge: string;
  redirectUri: string;
  expires: number;
}

/**
 * 自带的 OAuth 2.1 授权服务器（动态客户端注册 + PKCE）。
 * claude.ai 网页/手机、ChatGPT 等只支持 OAuth 的客户端走这里：
 * 授权页让用户粘贴自己的个人令牌来证明身份。
 * 能自定义请求头的客户端（Claude Code、Codex、Gemini CLI…）可以直接把个人令牌当 Bearer 用，不经过这里。
 */
export class OpsOAuthProvider implements OAuthServerProvider {
  private pending = new Map<string, Pending>();
  private codes = new Map<string, Code>();

  constructor(
    private readonly store: Store,
    /** 入口路径前缀，根路径时为空 */
    private readonly base = '',
  ) {}

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (id) => this.store.getOAuthClient(id),
      registerClient: (client) => {
        const full = client as OAuthClientInformationFull;
        this.store.saveOAuthClient(full.client_id, full);
        return full;
      },
    };
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.sweep();
    // 这个页面不用登录就能打开，限制数量，防止被刷爆内存；Map 按插入顺序，先丢最老的
    if (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value!);
    const id = randomBytes(24).toString('base64url');
    this.pending.set(id, { client, params, expires: Date.now() + 10 * 60_000 });
    res.status(200).type('html').send(this.page(id, client, params));
  }

  /** POST /oauth/login —— 授权页表单提交 */
  handleLogin = (req: Request, res: Response) => {
    const id = String(req.body?.request_id ?? '');
    const token = String(req.body?.token ?? '').trim();
    const p = this.pending.get(id);
    if (!p || p.expires < Date.now()) {
      this.pending.delete(id);
      res.status(400).type('html').send('<meta charset="utf-8"><p>授权请求已过期，请回到客户端重新发起连接。</p>');
      return;
    }
    const auth = this.store.verifyToken(token, ['pat']);
    if (!auth) {
      res.status(401).type('html').send(this.page(id, p.client, p.params, '令牌无效或已被禁用'));
      return;
    }
    if (auth.user.role === 'admin') {
      res.status(403).type('html').send(this.page(id, p.client, p.params, '这是管理员令牌，只能登录网页后台。请在后台给 AI 新建一个接入，用那个令牌'));
      return;
    }
    this.pending.delete(id);
    const code = randomBytes(32).toString('base64url');
    this.codes.set(code, {
      clientId: p.client.client_id,
      userId: auth.user.id,
      patId: auth.row.id,
      codeChallenge: p.params.codeChallenge,
      redirectUri: p.params.redirectUri,
      expires: Date.now() + 5 * 60_000,
    });
    const url = new URL(p.params.redirectUri);
    url.searchParams.set('code', code);
    if (p.params.state !== undefined) url.searchParams.set('state', p.params.state);
    res.redirect(302, url.toString());
  };

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    const c = this.codes.get(authorizationCode);
    if (!c || c.clientId !== client.client_id || c.expires < Date.now()) throw new InvalidGrantError('Authorization code is invalid or expired');
    return c.codeChallenge;
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string, _verifier?: string, redirectUri?: string): Promise<OAuthTokens> {
    const c = this.codes.get(authorizationCode);
    this.codes.delete(authorizationCode); // 一次性
    if (!c || c.clientId !== client.client_id || c.expires < Date.now()) throw new InvalidGrantError('Authorization code is invalid or expired');
    if (redirectUri !== undefined && redirectUri !== c.redirectUri) throw new InvalidGrantError('redirect_uri mismatch');
    // 从授权到换令牌之间，个人令牌可能刚被吊销
    if (!this.store.listTokens(c.userId).some((t) => t.id === c.patId)) throw new InvalidGrantError('Authorization code is invalid or expired');
    return this.issue(c.userId, client.client_id, c.patId);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string): Promise<OAuthTokens> {
    const auth = this.store.verifyToken(refreshToken, ['oauth_refresh']);
    if (!auth || auth.user.role === 'admin' || auth.row.client_id !== client.client_id) throw new InvalidGrantError('Refresh token is invalid or expired');
    this.store.revokeTokenByValue(refreshToken); // 轮换
    return this.issue(auth.user.id, client.client_id, auth.row.parent_id);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const auth = this.store.verifyToken(token, ['pat', 'oauth_access']);
    // 这条消息会被 SDK 写进 WWW-Authenticate 响应头，只能用 ASCII
    if (!auth) throw new InvalidTokenError('Token is invalid, expired, or the user is disabled');
    // 管理员能登录后台改任何权限，令牌交给 AI 就等于没有权限控制。返回 401，旧连接会回到授权页，在那里说明原因
    if (auth.user.role === 'admin') throw new InvalidTokenError('Admin tokens only work in the web panel. Create an access entry there and use its token');
    return {
      token,
      clientId: auth.row.client_id ?? 'pat',
      scopes: [SCOPE],
      // 个人令牌不过期，但 SDK 要求必须给一个过期时间
      expiresAt: auth.row.expires_at ?? Math.floor(Date.now() / 1000) + 365 * 86400,
      extra: { userId: auth.user.id },
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const auth = this.store.verifyToken(request.token, ['oauth_access', 'oauth_refresh']);
    if (auth && auth.row.client_id === client.client_id) this.store.revokeTokenByValue(request.token);
  }

  private issue(userId: number, clientId: string, parentId: number | null): OAuthTokens {
    this.store.purgeExpiredTokens();
    return {
      access_token: this.store.issueToken(userId, 'oauth_access', { clientId, parentId, ttlSec: ACCESS_TTL }),
      token_type: 'bearer',
      expires_in: ACCESS_TTL,
      refresh_token: this.store.issueToken(userId, 'oauth_refresh', { clientId, parentId, ttlSec: REFRESH_TTL }),
      scope: SCOPE,
    };
  }

  private sweep() {
    const t = Date.now();
    for (const [k, v] of this.pending) if (v.expires < t) this.pending.delete(k);
    for (const [k, v] of this.codes) if (v.expires < t) this.codes.delete(k);
  }

  private page(id: string, client: OAuthClientInformationFull, params: AuthorizationParams, error?: string): string {
    let redirectHost = '';
    try {
      redirectHost = new URL(params.redirectUri).host;
    } catch {
      /* SDK 已经校验过 redirect_uri */
    }
    return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>授权</title>
<style>
  body{font:16px/1.5 system-ui,sans-serif;background:#f4f4f5;color:#18181b;margin:0;display:grid;place-items:center;min-height:100vh}
  main{background:#fff;padding:28px;border-radius:12px;box-shadow:0 2px 12px #0001;width:min(92vw,420px)}
  h1{font-size:20px;margin:0 0 8px} p{margin:8px 0;color:#52525b;font-size:14px}
  input{width:100%;box-sizing:border-box;padding:10px;border:1px solid #d4d4d8;border-radius:8px;font:inherit;margin:12px 0}
  button{width:100%;padding:10px;border:0;border-radius:8px;background:#18181b;color:#fff;font:inherit;cursor:pointer}
  .err{color:#b91c1c} code{background:#f4f4f5;padding:1px 5px;border-radius:4px}
</style></head><body><main>
<h1>授权访问</h1>
<p><b>${esc(client.client_name ?? client.client_id)}</b> 请求以你的身份操作项目，能做什么由管理员设置的权限决定。授权后将跳转回 <code>${esc(redirectHost)}</code>。</p>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<form method="post" action="${this.base}/oauth/login">
  <input type="hidden" name="request_id" value="${esc(id)}">
  <input type="password" name="token" placeholder="粘贴你的个人令牌" autocomplete="off" required autofocus>
  <button type="submit">授权</button>
</form>
<p>个人令牌由管理员发放。它只用于这一次登录，不会交给上面这个客户端。</p>
</main></body></html>`;
  }
}
