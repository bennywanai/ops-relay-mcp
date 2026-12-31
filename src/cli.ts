#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.js';
import { Vault } from './crypto.js';
import { Store } from './store.js';

const HELP = `opsmcp —— 中转站管理命令（在部署中转站的那台机器上运行）

  init [--name admin]    创建第一个管理员并输出令牌
  admin-url              显示网页后台的地址（路径是保密的，不要公开）

其它操作都在网页后台完成。`;

function showToken(user: string, token: string) {
  console.log(`\n用户 ${user} 的令牌（只显示这一次，请立即保存）:\n\n  ${token}\n`);
}

async function main() {
  const { positionals: pos, values: opt } = parseArgs({
    allowPositionals: true,
    options: {
      name: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [cmd] = pos;
  if (!cmd || opt.help) return console.log(HELP);

  const config = loadConfig();
  const store = new Store(config.dataDir, new Vault(config.masterKey));

  switch (cmd) {
    case 'admin-url':
      return console.log(config.publicUrl + config.adminPath);
    case 'init': {
      if (store.listUsers().some((u) => u.role === 'admin')) throw new Error('已经有管理员了。其它接入请在网页后台添加。');
      const u = store.createUser(opt.name ?? 'admin', 'admin');
      showToken(u.name, store.issueToken(u.id, 'pat', { name: 'init' }));
      console.log(`用它登录网页后台，在那里给 AI 创建权限受限的令牌: ${config.publicUrl}${config.adminPath}`);
      return;
    }
    default:
      throw new Error(`未知命令: ${cmd}\n\n${HELP}`);
  }
}

// 解析真实路径：npm link / npm i -g 装的 opsmcp 是个符号链接
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
