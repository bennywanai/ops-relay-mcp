import { createHmac } from 'node:crypto';
import path from 'node:path';

export interface Config {
  port: number;
  host: string;
  /** 对外地址（OAuth 元数据要用）。带上一段随机路径后，不知道这段路径的人访问任何地址都只会得到空的 404 */
  publicUrl: string;
  dataDir: string;
  masterKey: string;
  /** 网页后台的路径。默认由主密钥派生，猜不到，扫描器也就扫不到 */
  adminPath: string;
  /** 是否开放 run_command（管理员在任意服务器执行任意命令） */
  allowRunCommand: boolean;
  trustProxy: string | number | boolean;
  /** 部署结束后通知的机器人 webhook，留空不通知 */
  notifyWebhookUrl?: string;
  notifyOn: 'all' | 'failure';
  /** 是否给日志和命令输出里的密钥打码 */
  redactOutput: boolean;
  /** SSH 只接受抗量子的密钥交换，服务器不支持就拒绝连接 */
  sshRequirePq?: boolean;
}

function parseTrustProxy(v: string | undefined): string | number | boolean {
  if (v === undefined || v === '') return false;
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}

function adminPath(custom: string | undefined, masterKey: string): string {
  if (!custom) return '/' + createHmac('sha256', masterKey).update('admin-path').digest('hex').slice(0, 32);
  if (!/^\/[\w-]{8,}$/.test(custom)) throw new Error('ADMIN_PATH 要以 / 开头，后面至少 8 位字母、数字、下划线或短横线');
  return custom;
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
  const publicUrl = (env.PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, '');
  if (!/^https?:\/\/[^/?#]+(\/[\w-]+)*$/.test(publicUrl)) throw new Error('PUBLIC_URL 格式不对。应类似 https://example.com/随机路径，路径只能用字母、数字、- 和 _');
  return {
    port,
    // 默认只监听本机，避免服务绕过反向代理直接暴露在公网；Docker 镜像里设为 0.0.0.0
    host: env.HOST || '127.0.0.1',
    publicUrl,
    dataDir: path.resolve(env.DATA_DIR ?? './data'),
    masterKey,
    adminPath: adminPath(env.ADMIN_PATH, masterKey),
    allowRunCommand: env.ALLOW_RUN_COMMAND === 'true',
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    notifyWebhookUrl,
    notifyOn,
    redactOutput: env.REDACT_OUTPUT !== 'false',
    sshRequirePq: env.SSH_REQUIRE_PQ === 'true',
  };
}
