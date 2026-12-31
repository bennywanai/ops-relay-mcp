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
  /** 部署结束后通知的机器人 webhook，留空不通知 */
  notifyWebhookUrl?: string;
  notifyOn: 'all' | 'failure';
  /** 是否给日志和命令输出里的密钥打码 */
  redactOutput: boolean;
}

function parseTrustProxy(v: string | undefined): string | number | boolean {
  if (v === undefined || v === '') return false;
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = Number(env.PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 必须是 1 到 65535 之间的整数');
  const masterKey = env.MASTER_KEY ?? '';
  if (masterKey.length < 16) {
    throw new Error('必须设置 MASTER_KEY（至少 16 个字符），用于加密 SSH 密钥和 GitHub 令牌。可用 `opsmcp gen-key` 生成。');
  }
  const notifyWebhookUrl = env.NOTIFY_WEBHOOK_URL || undefined;
  if (notifyWebhookUrl && !/^https?:$/.test(URL.parse(notifyWebhookUrl)?.protocol ?? '')) throw new Error('NOTIFY_WEBHOOK_URL 不是有效的 http(s) 地址');
  const notifyOn = env.NOTIFY_ON || 'all';
  if (notifyOn !== 'all' && notifyOn !== 'failure') throw new Error('NOTIFY_ON 只能是 all 或 failure');
  return {
    port,
    host: env.HOST ?? '0.0.0.0',
    publicUrl: (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, ''),
    dataDir: path.resolve(env.DATA_DIR ?? './data'),
    masterKey,
    allowRunCommand: env.ALLOW_RUN_COMMAND === 'true',
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    notifyWebhookUrl,
    notifyOn,
    redactOutput: env.REDACT_OUTPUT !== 'false',
  };
}
