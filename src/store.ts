import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hashToken, newToken, Vault } from './crypto.js';
import { DB_ENGINES, type DbEngine } from './data.js';
import { normalizePermissions, type Permission } from './permissions.js';

export type Role = 'admin' | 'member';
export const RUNTIMES = ['compose', 'docker', 'pm2', 'systemd', 'file', 'custom'] as const;
export type Runtime = (typeof RUNTIMES)[number];
/** 可以在部署目标上单独关掉的操作 */
export const ACTIONS = ['deploy', 'rollback', 'restart'] as const;
export type Action = (typeof ACTIONS)[number];

export interface User {
  id: number;
  name: string;
  role: Role;
  disabled: number;
}
export interface Grant {
  user_id: number;
  pattern: string;
  permissions: Permission[];
}
export interface Server {
  id: number;
  name: string;
  host: string;
  port: number;
  username: string;
  ssh_key_id: number | null;
  password_enc: string | null;
  jump_server_id: number | null;
  tags: string;
  host_fingerprint: string | null;
  note: string;
  updated_at: string;
}
export interface Project {
  id: number;
  name: string;
  description: string;
  repo: string;
  branch: string;
  github_account_id: number | null;
  tags: string;
}
export interface Target {
  id: number;
  project_id: number;
  server_id: number;
  env: string;
  workdir: string;
  runtime: Runtime;
  service: string;
  log_path: string;
  log_command: string;
  deploy_command: string;
  restart_command: string;
  status_command: string;
  /** 项目自己的回滚命令；留空则检出旧提交后重新执行部署命令 */
  rollback_command: string;
  /** 项目自己的预览命令，只读，看部署计划时执行 */
  preview_command: string;
  /** 逗号分隔的 Action，列出的操作不允许执行 */
  disabled: string;
  git_update: number;
  /** 部署后从目标服务器上请求这个地址，2xx/3xx 算健康 */
  health_url: string;
  /** 部署后在目标服务器上执行，退出码 0 算健康 */
  health_command: string;
  /** 最多等多少秒变健康 */
  health_timeout: number;
  auto_rollback: number;
  db_engine: DbEngine | '';
  /** 启动数据库客户端的 shell 命令，从 stdin 读 SQL；密码留在目标服务器上 */
  db_command: string;
}
export interface Deployment {
  id: number;
  project_name: string;
  env: string;
  ref: string;
  user_name: string;
  status: 'running' | 'success' | 'failed' | 'interrupted';
  started_at: string;
  finished_at: string | null;
  results: string;
  output: string;
  kind: 'deploy' | 'rollback';
}
export interface TokenRow {
  id: number;
  user_id: number;
  name: string;
  /** web 是网页后台的登录会话 */
  kind: 'pat' | 'oauth_access' | 'oauth_refresh' | 'web';
  client_id: string | null;
  expires_at: number | null;
  parent_id: number | null;
  created_at: string;
  last_used_at: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('admin','member')),
  disabled INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS api_tokens (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT '', token_hash TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL, client_id TEXT, expires_at INTEGER,
  created_at TEXT NOT NULL, last_used_at TEXT
);
CREATE TABLE IF NOT EXISTS grants (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pattern TEXT NOT NULL, level TEXT NOT NULL CHECK (level IN ('read','deploy')),
  PRIMARY KEY (user_id, pattern)
);
CREATE TABLE IF NOT EXISTS ssh_keys (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,
  private_key_enc TEXT NOT NULL, passphrase_enc TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS github_accounts (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,
  token_enc TEXT NOT NULL, api_base TEXT NOT NULL DEFAULT 'https://api.github.com',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS servers (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,
  host TEXT NOT NULL, port INTEGER NOT NULL DEFAULT 22, username TEXT NOT NULL DEFAULT 'root',
  ssh_key_id INTEGER REFERENCES ssh_keys(id), password_enc TEXT,
  jump_server_id INTEGER REFERENCES servers(id),
  tags TEXT NOT NULL DEFAULT '[]', host_fingerprint TEXT,
  note TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '', repo TEXT NOT NULL DEFAULT '',
  branch TEXT NOT NULL DEFAULT '', github_account_id INTEGER REFERENCES github_accounts(id),
  tags TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS targets (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  server_id INTEGER NOT NULL REFERENCES servers(id),
  env TEXT NOT NULL DEFAULT 'prod', workdir TEXT NOT NULL DEFAULT '',
  runtime TEXT NOT NULL, service TEXT NOT NULL DEFAULT '',
  log_path TEXT NOT NULL DEFAULT '', log_command TEXT NOT NULL DEFAULT '',
  deploy_command TEXT NOT NULL DEFAULT '', restart_command TEXT NOT NULL DEFAULT '',
  status_command TEXT NOT NULL DEFAULT '', git_update INTEGER NOT NULL DEFAULT 1,
  UNIQUE (project_id, server_id, env)
);
CREATE TABLE IF NOT EXISTS deployments (
  id INTEGER PRIMARY KEY, project_name TEXT NOT NULL, env TEXT NOT NULL,
  ref TEXT NOT NULL DEFAULT '', user_name TEXT NOT NULL, status TEXT NOT NULL,
  started_at TEXT NOT NULL, finished_at TEXT,
  results TEXT NOT NULL DEFAULT '[]', output TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY, ts TEXT NOT NULL, user_name TEXT NOT NULL, tool TEXT NOT NULL,
  args TEXT NOT NULL, ok INTEGER NOT NULL, error TEXT, duration_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_clients (client_id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_targets_server ON targets(server_id);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts);
`;

const now = () => new Date().toISOString();
const like = (q: string) => `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;

function globToRegExp(pattern: string): RegExp {
  const body = pattern
    .split('*')
    .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${body}$`);
}

/** 老版本数据库里没有的列，启动时补上。 */
const ADDED_COLUMNS: [table: string, column: string, ddl: string][] = [
  ['targets', 'health_url', `TEXT NOT NULL DEFAULT ''`],
  ['targets', 'health_command', `TEXT NOT NULL DEFAULT ''`],
  ['targets', 'health_timeout', 'INTEGER NOT NULL DEFAULT 60'],
  ['targets', 'auto_rollback', 'INTEGER NOT NULL DEFAULT 0'],
  ['deployments', 'kind', `TEXT NOT NULL DEFAULT 'deploy'`],
  ['targets', 'db_engine', `TEXT NOT NULL DEFAULT ''`],
  ['targets', 'db_command', `TEXT NOT NULL DEFAULT ''`],
  ['targets', 'rollback_command', `TEXT NOT NULL DEFAULT ''`],
  ['targets', 'preview_command', `TEXT NOT NULL DEFAULT ''`],
  ['targets', 'disabled', `TEXT NOT NULL DEFAULT ''`],
  // 逗号分隔的权限点。旧的 level 列有 NOT NULL 约束，保留但不再读取
  ['grants', 'perms', `TEXT NOT NULL DEFAULT ''`],
  // 由哪个个人令牌登录得来，吊销时一起失效
  ['api_tokens', 'parent_id', 'INTEGER'],
];

type Row = Record<string, any>;

export class Store {
  readonly db: DatabaseSync;

  constructor(
    dataDir: string,
    readonly vault: Vault,
  ) {
    if (dataDir !== ':memory:') fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(dataDir === ':memory:' ? ':memory:' : path.join(dataDir, 'ops.db'));
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
    for (const [table, column, ddl] of ADDED_COLUMNS) {
      const exists = this.all<{ name: string }>(`PRAGMA table_info(${table})`).some((c) => c.name === column);
      if (!exists) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    }
    this.run(`UPDATE grants SET perms = CASE level WHEN 'deploy' THEN 'view,deploy,restart' ELSE 'view' END WHERE perms = ''`);
  }

  private get<T = Row>(sql: string, ...params: any[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }
  private all<T = Row>(sql: string, ...params: any[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }
  private run(sql: string, ...params: any[]) {
    return this.db.prepare(sql).run(...params);
  }

  // ---------- 用户 / 令牌 / 授权 ----------

  createUser(name: string, role: Role): User {
    this.run('INSERT INTO users (name, role, created_at) VALUES (?,?,?)', name, role, now());
    return this.userByName(name)!;
  }
  userByName(name: string) {
    return this.get<User>('SELECT * FROM users WHERE name = ?', name);
  }
  userById(id: number) {
    return this.get<User>('SELECT * FROM users WHERE id = ?', id);
  }
  listUsers() {
    return this.all<User>('SELECT * FROM users ORDER BY name');
  }
  setUserDisabled(name: string, disabled: boolean) {
    const r = this.run('UPDATE users SET disabled = ? WHERE name = ?', disabled ? 1 : 0, name);
    if (disabled) this.run('DELETE FROM api_tokens WHERE kind != ? AND user_id = (SELECT id FROM users WHERE name = ?)', 'pat', name);
    return r.changes > 0;
  }

  /** 生成令牌，库里只存哈希；明文只在这里返回一次。 */
  issueToken(userId: number, kind: TokenRow['kind'], opts: { name?: string; clientId?: string; ttlSec?: number; parentId?: number | null } = {}): string {
    const token = newToken({ pat: 'ops', oauth_access: 'opsa', oauth_refresh: 'opsr', web: 'opsw' }[kind]);
    const expires = opts.ttlSec ? Math.floor(Date.now() / 1000) + opts.ttlSec : null;
    this.run(
      'INSERT INTO api_tokens (user_id, name, token_hash, kind, client_id, expires_at, parent_id, created_at) VALUES (?,?,?,?,?,?,?,?)',
      userId,
      opts.name ?? '',
      hashToken(token),
      kind,
      opts.clientId ?? null,
      expires,
      opts.parentId ?? null,
      now(),
    );
    return token;
  }

  /** 校验令牌并返回所属用户；过期、禁用、类型不符都返回 undefined。 */
  verifyToken(token: string, kinds: TokenRow['kind'][]): { user: User; row: TokenRow } | undefined {
    const row = this.get<TokenRow>('SELECT * FROM api_tokens WHERE token_hash = ?', hashToken(token));
    if (!row || !kinds.includes(row.kind)) return undefined;
    if (row.expires_at !== null && row.expires_at < Date.now() / 1000) return undefined;
    const user = this.userById(row.user_id);
    if (!user || user.disabled) return undefined;
    this.run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', now(), row.id);
    return { user, row };
  }
  revokeTokenByValue(token: string) {
    this.run('DELETE FROM api_tokens WHERE token_hash = ?', hashToken(token));
  }
  /** 吊销个人令牌，连同用它登录得到的所有会话。升级前签发的会话没有记录来源，也一并清掉。 */
  revokeTokenById(id: number) {
    const row = this.get<TokenRow>(`SELECT * FROM api_tokens WHERE id = ? AND kind = 'pat'`, id);
    if (!row) return false;
    this.run(`DELETE FROM api_tokens WHERE id = ? OR parent_id = ? OR (user_id = ? AND kind != 'pat' AND parent_id IS NULL)`, id, id, row.user_id);
    return true;
  }
  listTokens(userId?: number) {
    return userId === undefined
      ? this.all<TokenRow>(`SELECT * FROM api_tokens WHERE kind = 'pat' ORDER BY id`)
      : this.all<TokenRow>(`SELECT * FROM api_tokens WHERE kind = 'pat' AND user_id = ? ORDER BY id`, userId);
  }
  purgeExpiredTokens() {
    this.run('DELETE FROM api_tokens WHERE expires_at IS NOT NULL AND expires_at < ?', Math.floor(Date.now() / 1000));
  }

  setGrant(userId: number, pattern: string, permissions: readonly string[]) {
    const perms = normalizePermissions(permissions).join(',');
    this.run(
      `INSERT INTO grants (user_id, pattern, level, perms) VALUES (?,?,'read',?) ON CONFLICT(user_id, pattern) DO UPDATE SET level = 'read', perms = excluded.perms`,
      userId, pattern, perms,
    );
  }
  removeGrant(userId: number, pattern: string) {
    return this.run('DELETE FROM grants WHERE user_id = ? AND pattern = ?', userId, pattern).changes > 0;
  }
  /** 用一组新授权整体替换旧的；任何一条不合法就全部不生效。 */
  replaceGrants(userId: number, grants: { pattern: string; permissions: string[] }[]) {
    this.db.exec('BEGIN');
    try {
      this.run('DELETE FROM grants WHERE user_id = ?', userId);
      for (const g of grants) this.setGrant(userId, g.pattern, g.permissions);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  grantsOf(userId: number): Grant[] {
    return this.all<{ pattern: string; perms: string }>('SELECT pattern, perms FROM grants WHERE user_id = ? ORDER BY pattern', userId).map((g) => ({
      user_id: userId,
      pattern: g.pattern,
      permissions: g.perms.split(',') as Permission[],
    }));
  }

  /** 返回一个函数：给定项目名和权限点，判断该用户能不能做。多条授权匹配同一个项目时取并集。 */
  accessChecker(user: User): (projectName: string, need?: Permission) => boolean {
    if (user.role === 'admin') return () => true;
    const rules = this.grantsOf(user.id).map((g) => ({ re: globToRegExp(g.pattern), permissions: g.permissions }));
    return (name, need = 'view') => rules.some((r) => r.permissions.includes(need) && r.re.test(name));
  }

  // ---------- 凭据 ----------

  upsertSshKey(name: string, privateKey: string, passphrase?: string) {
    this.run(
      `INSERT INTO ssh_keys (name, private_key_enc, passphrase_enc, created_at) VALUES (?,?,?,?)
       ON CONFLICT(name) DO UPDATE SET private_key_enc = excluded.private_key_enc, passphrase_enc = excluded.passphrase_enc`,
      name,
      this.vault.encrypt(privateKey),
      passphrase ? this.vault.encrypt(passphrase) : null,
      now(),
    );
  }
  sshKeyIdByName(name: string) {
    return this.get<{ id: number }>('SELECT id FROM ssh_keys WHERE name = ?', name)?.id;
  }
  sshKeyMaterial(id: number): { privateKey: string; passphrase?: string } | undefined {
    const r = this.get<Row>('SELECT * FROM ssh_keys WHERE id = ?', id);
    if (!r) return undefined;
    return {
      privateKey: this.vault.decrypt(r.private_key_enc),
      passphrase: r.passphrase_enc ? this.vault.decrypt(r.passphrase_enc) : undefined,
    };
  }
  listSshKeys() {
    return this.all<{ id: number; name: string; created_at: string; servers: number }>(
      'SELECT k.id, k.name, k.created_at, (SELECT COUNT(*) FROM servers s WHERE s.ssh_key_id = k.id) AS servers FROM ssh_keys k ORDER BY k.name',
    );
  }

  deleteSshKey(name: string) {
    const used = this.get<{ n: number }>('SELECT COUNT(*) AS n FROM servers WHERE ssh_key_id = (SELECT id FROM ssh_keys WHERE name = ?)', name)!.n;
    if (used > 0) throw new Error(`还有 ${used} 台服务器在用这把密钥，先给它们换一把`);
    return this.run('DELETE FROM ssh_keys WHERE name = ?', name).changes > 0;
  }

  deleteGithubAccount(name: string) {
    const used = this.get<{ n: number }>('SELECT COUNT(*) AS n FROM projects WHERE github_account_id = (SELECT id FROM github_accounts WHERE name = ?)', name)!.n;
    if (used > 0) throw new Error(`还有 ${used} 个项目在用这个账号，先改掉它们`);
    return this.run('DELETE FROM github_accounts WHERE name = ?', name).changes > 0;
  }
  upsertGithubAccount(name: string, token: string, apiBase?: string) {
    this.run(
      `INSERT INTO github_accounts (name, token_enc, api_base, created_at) VALUES (?,?,?,?)
       ON CONFLICT(name) DO UPDATE SET token_enc = excluded.token_enc, api_base = excluded.api_base`,
      name,
      this.vault.encrypt(token),
      (apiBase ?? 'https://api.github.com').replace(/\/+$/, ''),
      now(),
    );
  }
  githubAccountIdByName(name: string) {
    return this.get<{ id: number }>('SELECT id FROM github_accounts WHERE name = ?', name)?.id;
  }
  githubCredential(id: number): { name: string; token: string; apiBase: string } | undefined {
    const r = this.get<Row>('SELECT * FROM github_accounts WHERE id = ?', id);
    return r ? { name: r.name, token: this.vault.decrypt(r.token_enc), apiBase: r.api_base } : undefined;
  }
  listGithubAccounts() {
    return this.all<{ id: number; name: string; api_base: string; created_at: string; projects: number }>(
      'SELECT a.id, a.name, a.api_base, a.created_at, (SELECT COUNT(*) FROM projects p WHERE p.github_account_id = a.id) AS projects FROM github_accounts a ORDER BY a.name',
    );
  }

  // ---------- 服务器 ----------

  upsertServer(input: {
    name: string;
    host?: string;
    port?: number;
    username?: string;
    sshKey?: string;
    password?: string;
    jump?: string | null;
    tags?: string[];
    note?: string;
    resetHostKey?: boolean;
  }): Server {
    const existing = this.serverByName(input.name);
    let keyId = existing?.ssh_key_id ?? null;
    if (input.sshKey === '') keyId = null;
    else if (input.sshKey !== undefined) {
      keyId = this.sshKeyIdByName(input.sshKey) ?? null;
      if (keyId === null) throw new Error(`SSH 密钥 "${input.sshKey}" 不存在，请先在网页后台添加`);
    }
    let jumpId = existing?.jump_server_id ?? null;
    if (input.jump !== undefined) {
      if (input.jump === null || input.jump === '') jumpId = null;
      else {
        const j = this.serverByName(input.jump);
        if (!j) throw new Error(`跳板机 "${input.jump}" 不存在`);
        if (j.name === input.name) throw new Error('跳板机不能是自己');
        jumpId = j.id;
      }
    }
    const host = input.host ?? existing?.host;
    if (!host) throw new Error('新建服务器必须提供 host');
    const hostChanged = !!existing && (host !== existing.host || (input.port ?? existing.port) !== existing.port);
    const row = {
      host,
      port: input.port ?? existing?.port ?? 22,
      username: input.username ?? existing?.username ?? 'root',
      ssh_key_id: keyId,
      password_enc: input.password !== undefined ? (input.password ? this.vault.encrypt(input.password) : null) : (existing?.password_enc ?? null),
      jump_server_id: jumpId,
      tags: JSON.stringify(input.tags ?? JSON.parse(existing?.tags ?? '[]')),
      host_fingerprint: input.resetHostKey || hostChanged ? null : (existing?.host_fingerprint ?? null),
      note: input.note ?? existing?.note ?? '',
    };
    if (existing) {
      this.run(
        'UPDATE servers SET host=?, port=?, username=?, ssh_key_id=?, password_enc=?, jump_server_id=?, tags=?, host_fingerprint=?, note=?, updated_at=? WHERE id=?',
        row.host, row.port, row.username, row.ssh_key_id, row.password_enc, row.jump_server_id, row.tags, row.host_fingerprint, row.note, now(), existing.id,
      );
    } else {
      this.run(
        'INSERT INTO servers (name, host, port, username, ssh_key_id, password_enc, jump_server_id, tags, host_fingerprint, note, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        input.name, row.host, row.port, row.username, row.ssh_key_id, row.password_enc, row.jump_server_id, row.tags, row.host_fingerprint, row.note, now(),
      );
    }
    return this.serverByName(input.name)!;
  }
  serverByName(name: string) {
    return this.get<Server>('SELECT * FROM servers WHERE name = ?', name);
  }
  serverById(id: number) {
    return this.get<Server>('SELECT * FROM servers WHERE id = ?', id);
  }
  setServerFingerprint(id: number, fp: string) {
    this.run('UPDATE servers SET host_fingerprint = ? WHERE id = ?', fp, id);
  }
  searchServers(q?: string, tag?: string): Server[] {
    const where: string[] = [];
    const params: any[] = [];
    if (q) {
      where.push(`(name LIKE ? ESCAPE '\\' OR host LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\')`);
      params.push(like(q), like(q), like(q));
    }
    if (tag) {
      where.push(`tags LIKE ? ESCAPE '\\'`);
      params.push(like(JSON.stringify(tag)));
    }
    return this.all<Server>(`SELECT * FROM servers ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY name`, ...params);
  }
  deleteServer(name: string) {
    const s = this.serverByName(name);
    if (!s) return false;
    const used = this.get<{ n: number }>('SELECT COUNT(*) AS n FROM targets WHERE server_id = ?', s.id)!.n;
    if (used > 0) throw new Error(`服务器 "${name}" 还有 ${used} 个部署目标在用，先删除这些目标`);
    this.run('UPDATE servers SET jump_server_id = NULL WHERE jump_server_id = ?', s.id);
    this.run('DELETE FROM servers WHERE id = ?', s.id);
    return true;
  }

  // ---------- 项目 / 部署目标 ----------

  upsertProject(input: { name: string; description?: string; repo?: string; branch?: string; githubAccount?: string | null; tags?: string[] }): Project {
    const existing = this.projectByName(input.name);
    let accountId = existing?.github_account_id ?? null;
    if (input.githubAccount !== undefined) {
      if (input.githubAccount === null || input.githubAccount === '') accountId = null;
      else {
        accountId = this.githubAccountIdByName(input.githubAccount) ?? null;
        if (accountId === null) throw new Error(`GitHub 账号 "${input.githubAccount}" 不存在，请先在网页后台添加`);
      }
    }
    const repo = (input.repo ?? existing?.repo ?? '').replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '');
    const vals = [
      input.description ?? existing?.description ?? '',
      repo,
      input.branch ?? existing?.branch ?? '',
      accountId,
      JSON.stringify(input.tags ?? JSON.parse(existing?.tags ?? '[]')),
    ];
    if (existing) this.run('UPDATE projects SET description=?, repo=?, branch=?, github_account_id=?, tags=? WHERE id=?', ...vals, existing.id);
    else this.run('INSERT INTO projects (description, repo, branch, github_account_id, tags, name) VALUES (?,?,?,?,?,?)', ...vals, input.name);
    return this.projectByName(input.name)!;
  }
  projectByName(name: string) {
    return this.get<Project>('SELECT * FROM projects WHERE name = ?', name);
  }
  searchProjects(q?: string, tag?: string): Project[] {
    const where: string[] = [];
    const params: any[] = [];
    if (q) {
      where.push(`(name LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\' OR repo LIKE ? ESCAPE '\\')`);
      params.push(like(q), like(q), like(q));
    }
    if (tag) {
      where.push(`tags LIKE ? ESCAPE '\\'`);
      params.push(like(JSON.stringify(tag)));
    }
    return this.all<Project>(`SELECT * FROM projects ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY name`, ...params);
  }
  deleteProject(name: string) {
    return this.run('DELETE FROM projects WHERE name = ?', name).changes > 0;
  }

  upsertTarget(input: {
    project: string;
    server: string;
    env?: string;
    workdir?: string;
    runtime?: Runtime;
    service?: string;
    log_path?: string;
    log_command?: string;
    deploy_command?: string;
    restart_command?: string;
    status_command?: string;
    rollback_command?: string;
    preview_command?: string;
    disabled?: readonly string[];
    git_update?: boolean;
    health_url?: string;
    health_command?: string;
    health_timeout?: number;
    auto_rollback?: boolean;
    db_engine?: DbEngine | '';
    db_command?: string;
  }): Target {
    const project = this.projectByName(input.project);
    if (!project) throw new Error(`项目 "${input.project}" 不存在`);
    const server = this.serverByName(input.server);
    if (!server) throw new Error(`服务器 "${input.server}" 不存在`);
    const env = input.env ?? 'prod';
    const existing = this.get<Target>('SELECT * FROM targets WHERE project_id = ? AND server_id = ? AND env = ?', project.id, server.id, env);
    const runtime = input.runtime ?? existing?.runtime;
    if (!runtime) throw new Error(`新建部署目标必须提供 runtime（${RUNTIMES.join(' / ')}）`);
    if (!RUNTIMES.includes(runtime)) throw new Error(`runtime 必须是 ${RUNTIMES.join(' / ')} 之一`);
    if (input.health_url && !/^https?:\/\/\S+$/.test(input.health_url)) throw new Error('health_url 必须以 http:// 或 https:// 开头');
    const healthTimeout = input.health_timeout ?? existing?.health_timeout ?? 60;
    if (!Number.isInteger(healthTimeout) || healthTimeout < 5 || healthTimeout > 600) throw new Error('health_timeout 必须是 5 到 600 之间的整数（秒）');
    const dbEngine = input.db_engine ?? existing?.db_engine ?? '';
    if (dbEngine && !DB_ENGINES.includes(dbEngine)) throw new Error(`db_engine 必须是 ${DB_ENGINES.join(' / ')} 之一`);
    const badAction = input.disabled?.find((a) => !(ACTIONS as readonly string[]).includes(a));
    if (badAction) throw new Error(`disabled 只能包含 ${ACTIONS.join(' / ')}，不认识 ${badAction}`);
    const vals = [
      input.workdir ?? existing?.workdir ?? '',
      runtime,
      input.service ?? existing?.service ?? '',
      input.log_path ?? existing?.log_path ?? '',
      input.log_command ?? existing?.log_command ?? '',
      input.deploy_command ?? existing?.deploy_command ?? '',
      input.restart_command ?? existing?.restart_command ?? '',
      input.status_command ?? existing?.status_command ?? '',
      input.git_update === undefined ? (existing?.git_update ?? 1) : input.git_update ? 1 : 0,
      input.health_url ?? existing?.health_url ?? '',
      input.health_command ?? existing?.health_command ?? '',
      healthTimeout,
      input.auto_rollback === undefined ? (existing?.auto_rollback ?? 0) : input.auto_rollback ? 1 : 0,
      dbEngine,
      input.db_command ?? existing?.db_command ?? '',
      input.rollback_command ?? existing?.rollback_command ?? '',
      input.preview_command ?? existing?.preview_command ?? '',
      input.disabled ? ACTIONS.filter((a) => input.disabled!.includes(a)).join(',') : (existing?.disabled ?? ''),
    ];
    if (existing) {
      this.run(
        'UPDATE targets SET workdir=?, runtime=?, service=?, log_path=?, log_command=?, deploy_command=?, restart_command=?, status_command=?, git_update=?, health_url=?, health_command=?, health_timeout=?, auto_rollback=?, db_engine=?, db_command=?, rollback_command=?, preview_command=?, disabled=? WHERE id=?',
        ...vals, existing.id,
      );
    } else {
      this.run(
        'INSERT INTO targets (workdir, runtime, service, log_path, log_command, deploy_command, restart_command, status_command, git_update, health_url, health_command, health_timeout, auto_rollback, db_engine, db_command, rollback_command, preview_command, disabled, project_id, server_id, env) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        ...vals, project.id, server.id, env,
      );
    }
    return this.get<Target>('SELECT * FROM targets WHERE project_id = ? AND server_id = ? AND env = ?', project.id, server.id, env)!;
  }
  targetById(id: number) {
    return this.get<Target>('SELECT * FROM targets WHERE id = ?', id);
  }
  setTargetDatabase(id: number, engine: DbEngine | '', command: string) {
    this.run('UPDATE targets SET db_engine = ?, db_command = ? WHERE id = ?', engine, command, id);
  }
  targetsOfProject(projectId: number) {
    return this.all<Target & { server_name: string }>(
      'SELECT t.*, s.name AS server_name FROM targets t JOIN servers s ON s.id = t.server_id WHERE t.project_id = ? ORDER BY t.env, s.name',
      projectId,
    );
  }
  targetsOnServer(serverId: number) {
    return this.all<Target & { project_name: string }>(
      'SELECT t.*, p.name AS project_name FROM targets t JOIN projects p ON p.id = t.project_id WHERE t.server_id = ? ORDER BY p.name',
      serverId,
    );
  }
  /** 一次取出所有 (项目名, 服务器 id)，用于按权限过滤服务器列表。 */
  projectServerPairs() {
    return this.all<{ project_name: string; server_id: number; env: string }>(
      'SELECT p.name AS project_name, t.server_id, t.env FROM targets t JOIN projects p ON p.id = t.project_id',
    );
  }
  deleteTargetById(id: number) {
    return this.run('DELETE FROM targets WHERE id = ?', id).changes > 0;
  }
  deleteTarget(project: string, server: string, env: string) {
    return (
      this.run(
        'DELETE FROM targets WHERE env = ? AND project_id = (SELECT id FROM projects WHERE name = ?) AND server_id = (SELECT id FROM servers WHERE name = ?)',
        env, project, server,
      ).changes > 0
    );
  }

  // ---------- 部署记录 ----------

  createDeployment(projectName: string, env: string, ref: string, userName: string, kind: Deployment['kind']): number {
    const r = this.run(
      `INSERT INTO deployments (project_name, env, ref, user_name, kind, status, started_at) VALUES (?,?,?,?,?, 'running', ?)`,
      projectName, env, ref, userName, kind, now(),
    );
    return Number(r.lastInsertRowid);
  }
  saveDeployment(id: number, patch: { status?: Deployment['status']; results: unknown; output: string; finished?: boolean }) {
    this.run(
      'UPDATE deployments SET status = COALESCE(?, status), results = ?, output = ?, finished_at = COALESCE(?, finished_at) WHERE id = ?',
      patch.status ?? null, JSON.stringify(patch.results), patch.output, patch.finished ? now() : null, id,
    );
  }
  /** 只在服务启动时调用：进程重启后，上次没跑完的部署不可能再继续。CLI 也会打开数据库，不能放在构造函数里。 */
  interruptRunningDeployments() {
    this.run(`UPDATE deployments SET status='interrupted', finished_at=? WHERE status='running'`, now());
  }
  deploymentById(id: number) {
    return this.get<Deployment>('SELECT * FROM deployments WHERE id = ?', id);
  }
  runningDeployment(projectName: string, env: string) {
    return this.get<Deployment>(`SELECT * FROM deployments WHERE project_name = ? AND env = ? AND status = 'running'`, projectName, env);
  }
  listDeployments(projectName: string | undefined, limit: number) {
    const cols = 'id, project_name, env, ref, user_name, kind, status, started_at, finished_at, results';
    return projectName
      ? this.all<Omit<Deployment, 'output'>>(`SELECT ${cols} FROM deployments WHERE project_name = ? ORDER BY id DESC LIMIT ?`, projectName, limit)
      : this.all<Omit<Deployment, 'output'>>(`SELECT ${cols} FROM deployments ORDER BY id DESC LIMIT ?`, limit);
  }

  /** 某个环境的部署历史，新的在前。 */
  deploymentsOfEnv(projectName: string, env: string, limit: number) {
    return this.all<Omit<Deployment, 'output'>>(
      `SELECT id, project_name, env, ref, user_name, kind, status, started_at, finished_at, results FROM deployments WHERE project_name = ? AND env = ? ORDER BY id DESC LIMIT ?`,
      projectName, env, limit,
    );
  }

  // ---------- 审计 ----------

  audit(userName: string, tool: string, args: unknown, ok: boolean, error: string | null, durationMs: number) {
    this.run(
      'INSERT INTO audit_log (ts, user_name, tool, args, ok, error, duration_ms) VALUES (?,?,?,?,?,?,?)',
      now(), userName, tool, (typeof args === 'string' ? args : JSON.stringify(args ?? {})).slice(0, 4000), ok ? 1 : 0, error ? error.slice(0, 2000) : null, Math.round(durationMs),
    );
  }
  listAudit(opts: { user?: string; tool?: string; limit: number }) {
    const where: string[] = [];
    const params: any[] = [];
    if (opts.user) (where.push('user_name = ?'), params.push(opts.user));
    if (opts.tool) (where.push('tool = ?'), params.push(opts.tool));
    return this.all(`SELECT * FROM audit_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`, ...params, opts.limit);
  }

  // ---------- OAuth 客户端 ----------

  getOAuthClient(clientId: string): any | undefined {
    const r = this.get<{ data: string }>('SELECT data FROM oauth_clients WHERE client_id = ?', clientId);
    return r ? JSON.parse(r.data) : undefined;
  }
  saveOAuthClient(clientId: string, data: unknown) {
    this.run('INSERT OR REPLACE INTO oauth_clients (client_id, data, created_at) VALUES (?,?,?)', clientId, JSON.stringify(data), now());
  }

  counts() {
    const n = (t: string) => this.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`)!.n;
    return { projects: n('projects'), servers: n('servers'), targets: n('targets'), github_accounts: n('github_accounts'), ssh_keys: n('ssh_keys'), users: n('users') };
  }
}
