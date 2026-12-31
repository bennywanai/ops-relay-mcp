export interface DeployEvent {
  id: number;
  kind: 'deploy' | 'rollback';
  project: string;
  env: string;
  ref: string;
  user: string;
  status: 'success' | 'failed';
  results: { server: string; status: string; before?: string; after?: string; error?: string; auto_rollback?: 'success' | 'failed' }[];
}

export function formatEvent(e: DeployEvent): string {
  const what = e.kind === 'rollback' ? '回滚' : '部署';
  const lines = [`${e.status === 'success' ? '✅' : '❌'} ${what}${e.status === 'success' ? '成功' : '失败'}：${e.project} (${e.env}) #${e.id}`, `版本：${e.ref || '默认分支'}　操作人：${e.user}`];
  for (const r of e.results) {
    const commits = r.before && r.after ? ` ${r.before.slice(0, 7)} → ${r.after.slice(0, 7)}` : '';
    const rolled = r.auto_rollback === 'success' ? '，已自动回滚' : r.auto_rollback === 'failed' ? '，自动回滚也失败了，需要人工处理' : '';
    const label = { success: '成功', failed: '失败', skipped: '未执行' }[r.status] ?? r.status;
    lines.push(`- ${r.server}: ${label}${commits}${r.error ? `（${r.error}）` : ''}${rolled}`);
  }
  return lines.join('\n');
}

/** 按 webhook 域名判断是哪家机器人，拼出它要的消息格式；认不出的发原始 JSON。 */
export function buildPayload(url: URL, e: DeployEvent): unknown {
  const text = formatEvent(e);
  switch (url.hostname) {
    case 'open.feishu.cn':
    case 'open.larksuite.com':
      return { msg_type: 'text', content: { text } };
    case 'oapi.dingtalk.com':
    case 'qyapi.weixin.qq.com':
      return { msgtype: 'text', text: { content: text } };
    case 'hooks.slack.com':
      return { text };
    case 'discord.com':
    case 'discordapp.com':
      return { content: text.slice(0, 2000) };
    case 'api.telegram.org':
      return { chat_id: url.searchParams.get('chat_id'), text: text.slice(0, 4096) };
    default:
      return { event: `${e.kind}.${e.status}`, text, deployment: e };
  }
}

export type Notifier = (e: DeployEvent) => Promise<void>;

/** 通知失败只记日志，不影响部署结果。webhook 地址里带密钥，所以报错时不打印地址。 */
export function createNotifier(webhookUrl: string | undefined, on: 'all' | 'failure'): Notifier {
  if (!webhookUrl) return async () => {};
  const url = new URL(webhookUrl);
  return async (e) => {
    if (on === 'failure' && e.status === 'success') return;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(buildPayload(url, e)),
        signal: AbortSignal.timeout(10_000),
      });
      const body = await res.text();
      // 飞书、钉钉、企业微信出错时也返回 200，错误码在正文里
      const code = /"(?:code|errcode)"\s*:\s*(-?\d+)/.exec(body)?.[1];
      if (!res.ok || (code && code !== '0')) console.error(`部署 #${e.id} 的通知没有发出去: HTTP ${res.status}${code ? `，错误码 ${code}` : ''}`);
    } catch (err) {
      console.error(`部署 #${e.id} 的通知没有发出去: ${err instanceof Error ? err.name : '未知错误'}`);
    }
  };
}
