#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parse as parseYaml } from 'yaml';
import { loadConfig } from './config.js';
import { Vault } from './crypto.js';
import { checkToken } from './github.js';
import { parsePermissions } from './permissions.js';
import { fingerprintOf, newSshKey, publicKeyOf, SshPool } from './ssh.js';
import { Store, type Role } from './store.js';

const HELP = `opsmcp —— 运维中转站管理命令（在部署中转站的那台机器上运行）

  gen-key                                   生成一个随机 MASTER_KEY
  gen-path                                  生成一段随机入口路径，接在 PUBLIC_URL 的域名后面
  admin-url                                 显示网页后台的地址（路径是保密的，不要公开）
  init [--name admin] [--reset]                   创建第一个管理员并输出令牌

  local key|add                             添加中转站所在的机器，由 install.sh 调用

  user add <name> [--role admin|member]     新建用户并输出令牌
  user list
  user disable <name> | user enable <name>
  token create <user> [--name 备注]          给用户再发一个令牌
  token list [user]
  token revoke <id>
  grant <user> <项目通配> <权限>             例: grant alice 'shop-*' deploy
                                            权限是 read / deploy / all，或逗号分隔的权限点，
                                            如 view,file_read,data_read,data_create（网页后台里勾选更方便）
  ungrant <user> <项目通配>

  ssh-key add <name> --file <路径|-> [--passphrase-env VAR]
  ssh-key list
  github add <name> --token-env VAR [--api-base URL] [--no-check]
  github list

  import <inventory.yaml>                   批量导入密钥、账号、服务器、项目（可重复执行）
  stats

凭据（SSH 私钥、GitHub 令牌）只从文件或环境变量读取，加密后存库，不会经过 AI 对话。`;

const expand = (p: string) => (p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);
const readSecretFile = (p: string) => (p === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(expand(p), 'utf8'));
function envSecret(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`环境变量 ${name} 没有设置`);
  return v;
}
function need(v: string | undefined, what: string): string {
  if (!v) throw new Error(`缺少参数: ${what}\n\n${HELP}`);
  return v;
}
function showToken(user: string, token: string) {
  console.log(`\n用户 ${user} 的令牌（只显示这一次，请立即保存）:\n\n  ${token}\n`);
}

async function main() {
  const { positionals: pos, values: opt } = parseArgs({
    allowPositionals: true,
    options: {
      name: { type: 'string' },
      role: { type: 'string' },
      file: { type: 'string' },
      'passphrase-env': { type: 'string' },
      'token-env': { type: 'string' },
      'api-base': { type: 'string' },
      'no-check': { type: 'boolean' },
      'if-needed': { type: 'boolean' },
      reset: { type: 'boolean' },
      user: { type: 'string' },
      host: { type: 'string' },
      port: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [cmd, sub, ...rest] = pos;
  if (!cmd || opt.help) return console.log(HELP);
  if (cmd === 'gen-key') return console.log(randomBytes(32).toString('base64url'));
  if (cmd === 'gen-path') return console.log(randomBytes(16).toString('hex'));

  const config = loadConfig();
  const store = new Store(config.dataDir, new Vault(config.masterKey));
  const user = (name: string) => {
    const u = store.userByName(name);
    if (!u) throw new Error(`用户 "${name}" 不存在`);
    return u;
  };

  switch (cmd) {
    case 'admin-url':
      return console.log(config.publicUrl + config.adminPath);
    case 'init': {
      const admins = store.listUsers().filter((u) => u.role === 'admin');
      if (opt['if-needed'] && admins.length) return;
      if (admins.length && !opt.reset) throw new Error('已经有管理员了。令牌丢了就用 init --reset，会吊销旧令牌并生成新的。');
      const old = admins.find((u) => (opt.name ? u.name === opt.name : !u.disabled));
      if (admins.length && !old) throw new Error(opt.name ? `没有叫 "${opt.name}" 的管理员` : '管理员都被停用了');
      if (old) store.revokeAllTokens(old.id);
      const u = old ?? store.createUser(opt.name ?? 'admin', 'admin');
      showToken(u.name, store.issueToken(u.id, 'pat', { name: 'init' }));
      console.log(`用它登录网页后台，在那里给 AI 创建权限受限的令牌: ${config.publicUrl}${config.adminPath}`);
      return;
    }
    case 'local':
      return local(store, sub, { name: opt.name ?? 'local', host: opt.host ?? 'host.docker.internal', user: opt.user, port: Number(opt.port ?? 22) });
    case 'user': {
      if (sub === 'add') {
        const role = (opt.role ?? 'member') as Role;
        if (role !== 'admin' && role !== 'member') throw new Error('--role 只能是 admin 或 member');
        const u = store.createUser(need(rest[0], '用户名'), role);
        showToken(u.name, store.issueToken(u.id, 'pat', { name: 'default' }));
        if (role === 'member') console.log(`成员默认看不到任何项目，记得授权: opsmcp grant ${u.name} '<项目通配>' <权限>`);
      } else if (sub === 'list') {
        console.table(
          store.listUsers().map((u) => ({
            name: u.name,
            role: u.role,
            disabled: !!u.disabled,
            grants: store.grantsOf(u.id).map((g) => `${g.pattern}:${g.permissions.join(',')}`).join(' '),
            tokens: store.listTokens(u.id).length,
          })),
        );
      } else if (sub === 'disable' || sub === 'enable') {
        if (!store.setUserDisabled(need(rest[0], '用户名'), sub === 'disable')) throw new Error('用户不存在');
        console.log(sub === 'disable' ? '已禁用，该用户的所有令牌立即失效' : '已启用');
      } else throw new Error(HELP);
      return;
    }
    case 'token': {
      if (sub === 'create') {
        const u = user(need(rest[0], '用户名'));
        showToken(u.name, store.issueToken(u.id, 'pat', { name: opt.name ?? '' }));
      } else if (sub === 'list') {
        const users = new Map(store.listUsers().map((u) => [u.id, u.name]));
        console.table(
          store.listTokens(rest[0] ? user(rest[0]).id : undefined).map((t) => ({ id: t.id, user: users.get(t.user_id), name: t.name, created: t.created_at, last_used: t.last_used_at })),
        );
      } else if (sub === 'revoke') {
        console.log(store.revokeTokenById(Number(need(rest[0], '令牌 id'))) ? '已吊销' : '没有这个令牌');
      } else throw new Error(HELP);
      return;
    }
    case 'grant': {
      store.setGrant(user(need(sub, '用户名')).id, need(rest[0], '项目通配'), parsePermissions(need(rest[1], '权限')));
      console.log('已授权');
      return;
    }
    case 'ungrant':
      console.log(store.removeGrant(user(need(sub, '用户名')).id, need(rest[0], '项目通配')) ? '已取消' : '没有这条授权');
      return;
    case 'ssh-key': {
      if (sub === 'add') {
        const name = need(rest[0], '密钥名');
        const key = readSecretFile(need(opt.file, '--file'));
        if (!/PRIVATE KEY/.test(key)) throw new Error('这看起来不是私钥文件（注意不要给 .pub 公钥）');
        store.upsertSshKey(name, key, opt['passphrase-env'] ? envSecret(opt['passphrase-env']) : undefined);
        console.log(`SSH 密钥 "${name}" 已加密保存`);
      } else if (sub === 'list') console.table(store.listSshKeys());
      else throw new Error(HELP);
      return;
    }
    case 'github': {
      if (sub === 'add') {
        const name = need(rest[0], '账号名');
        const token = envSecret(need(opt['token-env'], '--token-env'));
        const apiBase = opt['api-base'] ?? 'https://api.github.com';
        if (!opt['no-check']) console.log(`令牌有效，对应 GitHub 用户: ${await checkToken(apiBase, token)}`);
        store.upsertGithubAccount(name, token, apiBase);
        console.log(`GitHub 账号 "${name}" 已加密保存`);
      } else if (sub === 'list') console.table(store.listGithubAccounts());
      else throw new Error(HELP);
      return;
    }
    case 'import':
      importInventory(store, need(sub, 'inventory 文件'));
      return;
    case 'stats':
      console.table(store.counts());
      return;
    default:
      throw new Error(`未知命令: ${cmd}\n\n${HELP}`);
  }
}

/** 添加中转站所在的机器。主机公钥由 install.sh 从本机文件读出、经 stdin 传入，不走网络，所以可以直接信任。 */
async function local(store: Store, action: string | undefined, o: { name: string; host: string; user?: string; port: number }) {
  const existing = store.serverByName(o.name);
  if (existing && existing.host !== o.host) throw new Error(`已经有一台叫 ${o.name} 的服务器，地址是 ${existing.host}`);
  const trusted = fs.readFileSync(0, 'utf8').split('\n').map((l) => l.split(' ')[1]).filter(Boolean).map((k) => fingerprintOf(Buffer.from(k, 'base64')));
  const same = store.searchServers().find((x) => x.name !== o.name && x.host_fingerprint && trusted.includes(x.host_fingerprint));
  if (same) throw new Error(`这台机器已经添加过了，名字是 ${same.name}`);
  let keyId = store.sshKeyIdByName(o.name);
  if (action === 'key') {
    if (keyId === undefined) store.upsertSshKey(o.name, newSshKey());
    keyId = store.sshKeyIdByName(o.name)!;
    const m = store.sshKeyMaterial(keyId)!;
    return console.log(publicKeyOf(m.privateKey, m.passphrase));
  }
  if (action !== 'add') throw new Error(HELP);
  if (keyId === undefined) throw new Error('先运行 local key');
  const s = store.upsertServer({ name: o.name, host: o.host, port: o.port, username: need(o.user, '--user'), sshKey: o.name });
  const ssh = new SshPool(store);
  try {
    const { fingerprint } = await ssh.hostKey(s);
    if (!trusted.includes(fingerprint)) throw new Error(`${o.host}:${o.port} 的主机指纹和本机的不一样，端口上可能是别的 SSH 服务。用 SSH_PORT=端口 指定`);
    store.setServerFingerprint(s.id, fingerprint);
    await ssh.exec(s, 'true', { timeoutSec: 20 });
    console.log(`已添加本机，名字是 ${o.name}，用 ${s.username} 用户登录`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const hint = /authentication/i.test(msg)
      ? '。检查 sshd 是否允许这个用户用密钥登录（PermitRootLogin、AllowUsers）'
      : /refused|timed out|unreachable/i.test(msg)
        ? '。检查 SSH 端口对不对，防火墙是否放行 Docker 网络，例如 ufw allow from 172.16.0.0/12 to any port ' + o.port + ' proto tcp'
        : '';
    throw new Error(msg + hint);
  } finally {
    ssh.closeAll();
  }
}

/** 批量导入。格式见 inventory.example.yaml；按名字 upsert，可以反复执行。 */
export function importInventory(store: Store, file: string) {
  const doc = parseYaml(fs.readFileSync(expand(file), 'utf8')) ?? {};
  const n = { ssh_keys: 0, github_accounts: 0, servers: 0, projects: 0, targets: 0 };
  store.db.exec('BEGIN');
  try {
    for (const k of doc.ssh_keys ?? []) {
      store.upsertSshKey(k.name, readSecretFile(k.file), k.passphrase_env ? envSecret(k.passphrase_env) : undefined);
      n.ssh_keys++;
    }
    for (const a of doc.github_accounts ?? []) {
      store.upsertGithubAccount(a.name, envSecret(a.token_env), a.api_base);
      n.github_accounts++;
    }
    const servers: any[] = doc.servers ?? [];
    // 先建所有服务器，再回头设置跳板机，这样文件里的顺序无所谓
    for (const s of servers) {
      store.upsertServer({
        name: s.name,
        host: s.host,
        port: s.port,
        username: s.user,
        sshKey: s.ssh_key,
        password: s.password_env ? envSecret(s.password_env) : undefined,
        tags: s.tags,
        note: s.note,
      });
      n.servers++;
    }
    for (const s of servers) if (s.jump) store.upsertServer({ name: s.name, jump: s.jump });
    for (const p of doc.projects ?? []) {
      store.upsertProject({ name: p.name, description: p.description, repo: p.repo, branch: p.branch, githubAccount: p.github_account, tags: p.tags });
      n.projects++;
      for (const t of p.targets ?? []) {
        store.upsertTarget({ ...t, project: p.name });
        n.targets++;
      }
    }
    store.db.exec('COMMIT');
  } catch (e) {
    store.db.exec('ROLLBACK');
    throw e;
  }
  console.log('导入完成:', n);
}

// 解析真实路径：npm link / npm i -g 装的 opsmcp 是个符号链接
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
