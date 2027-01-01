#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.js';
import { Vault } from './crypto.js';
import { fingerprintOf, newSshKey, publicKeyOf, SshPool } from './ssh.js';
import { Store } from './store.js';

const HELP = `opsmcp —— 中转站管理命令（在部署中转站的那台机器上运行）

  init [--name admin] [--reset]    创建第一个管理员并输出令牌；--reset 吊销旧令牌并换新的
  admin-url                        显示网页后台的地址（路径是保密的，不要公开）
  local key|add                    添加中转站所在的机器，由 install.sh 调用

其它操作都在网页后台完成。`;

function showToken(user: string, token: string) {
  console.log(`\n用户 ${user} 的令牌（只显示这一次，请立即保存）:\n\n  ${token}\n`);
}

async function main() {
  const { positionals: pos, values: opt } = parseArgs({
    allowPositionals: true,
    options: {
      name: { type: 'string' },
      'if-needed': { type: 'boolean' },
      reset: { type: 'boolean' },
      user: { type: 'string' },
      host: { type: 'string' },
      port: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [cmd, sub] = pos;
  if (!cmd || opt.help) return console.log(HELP);

  const config = loadConfig();
  const store = new Store(config.dataDir, new Vault(config.masterKey));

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
  if (action !== 'add' || !o.user) throw new Error(HELP);
  if (keyId === undefined) throw new Error('先运行 local key');
  const s = store.upsertServer({ name: o.name, host: o.host, port: o.port, username: o.user, sshKey: o.name });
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

// 解析真实路径：npm link / npm i -g 装的 opsmcp 是个符号链接
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
