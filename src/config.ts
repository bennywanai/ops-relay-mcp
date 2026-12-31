import path from 'node:path';

export interface Config {
  port: number;
  host: string;
  /** 对外可访问的根地址，例如 https://ops.example.com（OAuth 元数据要用） */
  publicUrl: string;
  dataDir: string;
  masterKey: string;
  /** 是否开放 run_command（管理员在任意服务器执行任意命令） */
  allowRunCommand: boolean;
  trustProxy: string | number | boolean;
}

function parseTrustProxy(v: string | undefined): string | number | boolean {
  if (v === undefined || v === '') return false;
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = Number(env.PORT ?? 8787);
  const masterKey = env.MASTER_KEY ?? '';
  if (masterKey.length < 16) {
    throw new Error('必须设置 MASTER_KEY（至少 16 个字符），用于加密 SSH 密钥和 GitHub 令牌。可用 `opsmcp gen-key` 生成。');
  }
  return {
    port,
    host: env.HOST ?? '0.0.0.0',
    publicUrl: (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, ''),
    dataDir: path.resolve(env.DATA_DIR ?? './data'),
    masterKey,
    allowRunCommand: env.ALLOW_RUN_COMMAND === 'true',
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
  };
}
