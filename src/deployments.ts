import type { Notifier } from './notify.js';
import { canAutoRollback, deployScript, hasHealthCheck, healthCheckScript, projectCommandScript } from './runtime.js';
import type { SshPool } from './ssh.js';
import type { Deployment, Project, Server, Store, Target } from './store.js';

export interface TargetResult {
  server: string;
  status: 'pending' | 'running' | 'success' | 'failed' | 'skipped';
  exit_code?: number | null;
  before?: string;
  after?: string;
  duration_ms?: number;
  health?: 'passed' | 'failed';
  /** 失败后自动回滚的结果；success 表示这台已经回到 before */
  auto_rollback?: 'success' | 'failed';
  error?: string;
}

export interface DeployItem {
  target: Target;
  server: Server;
  /** 这台服务器要部署的版本，覆盖整次部署的 ref（回滚时各台的旧版本可能不同） */
  ref?: string;
}

interface Job {
  server: Server;
  target: Target;
  script: string;
}

interface Live {
  results: TargetResult[];
  output: string;
}

const MAX_OUTPUT = 400_000;

/**
 * 部署是后台任务：deploy 工具立刻返回 deployment_id，再用 get_deployment 轮询。
 * 这样不会被各家 MCP 客户端的工具超时卡住。多台服务器按顺序滚动执行，任意一台失败就停。
 */
export class DeploymentRunner {
  private live = new Map<number, Live>();

  constructor(
    private readonly store: Store,
    private readonly ssh: SshPool,
    private readonly notify: Notifier = async () => {},
    private readonly timeoutSec = 1800,
  ) {}

  start(project: Project, env: string, ref: string, targets: DeployItem[], userName: string, kind: Deployment['kind'] = 'deploy'): number {
    if (this.store.runningDeployment(project.name, env)) {
      throw new Error(`${project.name} (${env}) 已有一个部署在进行中，等它结束再试`);
    }
    const githubToken = project.github_account_id !== null ? this.store.githubCredential(project.github_account_id)?.token : undefined;
    // 先把脚本全部生成出来：配置有问题就在任何服务器被改动之前报错
    const jobs: Job[] = targets.map(({ target, server, ref: own }) => ({
      server,
      target,
      script: kind === 'rollback' && target.rollback_command ? projectCommandScript(target, project, target.rollback_command) : deployScript(target, project, own ?? ref, githubToken),
    }));

    const shownRef = ref || project.branch;
    const id = this.store.createDeployment(project.name, env, shownRef, userName, kind);
    const live: Live = { results: jobs.map((j) => ({ server: j.server.name, status: 'pending' })), output: '' };
    this.live.set(id, live);
    this.store.saveDeployment(id, { results: live.results, output: '' });

    const finish = (status: 'success' | 'failed') => {
      this.store.saveDeployment(id, { status, results: live.results, output: live.output, finished: true });
      this.live.delete(id);
      void this.notify({ id, kind, project: project.name, env, ref: shownRef, user: userName, status, results: live.results });
    };
    // 回滚本身失败时不再自动「回滚」，否则会切回刚刚要离开的坏版本
    const rollbackScript = (t: Target, before: string) => (kind === 'deploy' && canAutoRollback(t) ? deployScript(t, project, before, githubToken) : undefined);
    this.run(id, live, jobs, rollbackScript, githubToken).then(
      (ok) => finish(ok ? 'success' : 'failed'),
      (e) => {
        live.output += `\n内部错误: ${e instanceof Error ? e.message : String(e)}\n`;
        finish('failed');
      },
    );
    return id;
  }

  /** 运行中的部署从内存取实时输出，结束的从数据库取。 */
  snapshot(id: number): { results: TargetResult[]; output: string } | undefined {
    const l = this.live.get(id);
    if (l) return { results: l.results, output: l.output };
    const row = this.store.deploymentById(id);
    return row ? { results: JSON.parse(row.results), output: row.output } : undefined;
  }

  private async run(id: number, live: Live, jobs: Job[], rollbackScript: (t: Target, before: string) => string | undefined, secret?: string): Promise<boolean> {
    const append = (s: string) => {
      // 兜底：万一脚本把令牌打印出来，也不让它进日志
      live.output += secret ? s.split(secret).join('***') : s;
      if (live.output.length > MAX_OUTPUT) live.output = '…(前面的输出已截断)\n' + live.output.slice(-MAX_OUTPUT / 2);
    };
    let failed = false;
    for (let i = 0; i < jobs.length; i++) {
      const res = live.results[i];
      const { server, target } = jobs[i];
      if (failed) {
        res.status = 'skipped';
        continue;
      }
      res.status = 'running';
      append(`\n===== ${server.name} =====\n`);
      let buf = '';
      try {
        const r = await this.ssh.exec(server, jobs[i].script, {
          timeoutSec: this.timeoutSec,
          onData: (chunk) => {
            append(chunk);
            buf = (buf + chunk).slice(-20_000);
            const b = /^::before (\S+)/m.exec(buf);
            const a = /^::after (\S+)/m.exec(buf);
            if (b) res.before = b[1].slice(0, 12);
            if (a) res.after = a[1].slice(0, 12);
          },
        });
        res.exit_code = r.code;
        res.duration_ms = r.durationMs;
        if (r.timedOut) res.error = `超时（${this.timeoutSec} 秒）`;
        let ok = r.code === 0;
        if (ok && hasHealthCheck(target)) {
          ok = await this.checkHealth(server, target, append);
          res.health = ok ? 'passed' : 'failed';
          if (!ok) res.error = '部署命令成功，但健康检查没有通过';
        }
        // code 为 null 说明连接断了，远端可能还在跑，这时自动回滚会和它打架，留给人处理
        if (!ok && r.code !== null) await this.autoRollback(server, target, res, rollbackScript, append);
        res.status = ok ? 'success' : 'failed';
      } catch (e) {
        res.status = 'failed';
        res.error = e instanceof Error ? e.message : String(e);
        append(`${res.error}\n`);
      }
      if (res.status === 'failed') failed = true;
      this.store.saveDeployment(id, { results: live.results, output: live.output });
    }
    return !failed;
  }

  private async checkHealth(server: Server, target: Target, append: (s: string) => void): Promise<boolean> {
    append(`+ 健康检查 ${target.health_url || target.health_command}\n`);
    const r = await this.ssh.exec(server, healthCheckScript(target), { timeoutSec: target.health_timeout + 30, onData: append });
    return r.code === 0;
  }

  private async autoRollback(server: Server, target: Target, res: TargetResult, scriptFor: (t: Target, before: string) => string | undefined, append: (s: string) => void) {
    // 没有 after 说明代码还没切换就失败了；前后相同说明没有旧版本可退
    if (!res.before || !res.after || res.before === 'unknown' || res.before === res.after) return;
    const script = scriptFor(target, res.before);
    if (!script) return;
    append(`\n!!! 部署失败，自动回滚到 ${res.before}\n`);
    try {
      const r = await this.ssh.exec(server, script, { timeoutSec: this.timeoutSec, onData: append });
      const ok = r.code === 0 && (!hasHealthCheck(target) || (await this.checkHealth(server, target, append)));
      res.auto_rollback = ok ? 'success' : 'failed';
    } catch (e) {
      res.auto_rollback = 'failed';
      append(`自动回滚出错: ${e instanceof Error ? e.message : String(e)}\n`);
    }
  }
}

/**
 * 在历史里找「现在这个版本是从哪个版本升上来的」。跳过回滚记录，
 * 所以连续回滚会一步步往前退，而不是在两个版本之间来回切。
 */
export function previousCommit(history: Pick<Deployment, 'kind' | 'results'>[], server: string, head: string): string | undefined {
  const current = head.slice(0, 12);
  for (const d of history) {
    if (d.kind === 'rollback') continue;
    const r = (JSON.parse(d.results) as TargetResult[]).find((x) => x.server === server);
    if (!r?.before || !r.after || r.before === 'unknown' || r.auto_rollback === 'success') continue;
    if (r.after === current && r.before !== current) return r.before;
  }
  return undefined;
}
