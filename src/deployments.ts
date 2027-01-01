import { setTimeout as sleep } from 'node:timers/promises';
import type { Notifier } from './notify.js';
import { deployScript, followScript, healthCheckScript, rollbackScript, RUN_NOT_FOUND, startScript } from './runtime.js';
import type { ExecResult, SshPool } from './ssh.js';
import type { Deployment, Project, Server, Store, Target } from './store.js';

export interface TargetResult {
  server: string;
  status: 'pending' | 'running' | 'success' | 'failed' | 'skipped';
  exit_code?: number | null;
  before?: string;
  after?: string;
  duration_ms?: number;
  health?: 'passed' | 'failed';
  /** 新项目第一次部署：只拉了代码，还没有启动 */
  cloned?: boolean;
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
  /** 为空表示已经在服务器上启动过，只跟进结果 */
  script?: string;
}

interface Live {
  results: TargetResult[];
  output: string;
}

const MAX_OUTPUT = 400_000;

/**
 * 部署是后台任务：deploy 工具立刻返回 deployment_id，再用 get_deployment 轮询。
 * 这样不会被各家 MCP 客户端的工具超时卡住。多台服务器按顺序滚动执行，任意一台失败就停。
 * 命令在服务器上独立运行，SSH 断开或中转站重启后会重新连上去取结果。
 */
export class DeploymentRunner {
  private live = new Map<number, Live>();

  constructor(
    private readonly store: Store,
    private readonly ssh: SshPool,
    private readonly notify: Notifier = async () => {},
    private readonly timeoutSec = 3600,
    /** 断线后最多重连多少次，每次间隔 5 秒 */
    private readonly retries = 60,
  ) {}

  start(project: Project, env: string, ref: string, targets: DeployItem[], userName: string, kind: Deployment['kind'] = 'deploy'): number {
    if (this.store.runningDeployment(project.name, env)) {
      throw new Error(`${project.name} (${env}) 已有一个部署在进行中，等它结束再试`);
    }
    const githubToken = this.tokenOf(project);
    // 先把脚本全部生成出来：配置有问题就在任何服务器被改动之前报错
    const jobs = targets.map(({ target, server, ref: own }) => ({
      server,
      target,
      script: kind === 'rollback' && !target.git_update ? rollbackScript(target, project) : deployScript(target, project, own ?? ref, githubToken),
    }));
    const id = this.store.createDeployment(project.name, env, ref || project.branch, userName, kind);
    this.track(this.store.deploymentById(id)!, jobs, jobs.map((j) => ({ server: j.server.name, status: 'pending' })), githubToken);
    return id;
  }

  /** 中转站启动时调用：上次没跟完的部署，回到服务器上取结果。还没轮到的服务器不再继续。 */
  resume() {
    for (const d of this.store.runningDeployments()) {
      const results = JSON.parse(d.results) as TargetResult[];
      const project = this.store.projectByName(d.project_name);
      const i = results.findIndex((r) => r.status === 'running');
      const target = project && this.store.targetsOfProject(project.id).find((t) => t.env === d.env && t.server_name === results[i]?.server);
      if (!target) {
        this.store.saveDeployment(d.id, { status: 'interrupted', results, output: d.output, finished: true });
        continue;
      }
      results.forEach((r) => r.status === 'pending' && (r.status = 'skipped'));
      const jobs: (Job | undefined)[] = results.map((_, n) => (n === i ? { target, server: this.store.serverById(target.server_id)! } : undefined));
      this.track(d, jobs, results, this.tokenOf(project));
    }
  }

  /** 运行中的部署从内存取实时输出，结束的从数据库取。 */
  snapshot(id: number): { results: TargetResult[]; output: string } | undefined {
    const l = this.live.get(id);
    if (l) return { results: l.results, output: l.output };
    const row = this.store.deploymentById(id);
    return row ? { results: JSON.parse(row.results), output: row.output } : undefined;
  }

  private tokenOf(project: Project) {
    return project.github_account_id !== null ? this.store.githubCredential(project.github_account_id)?.token : undefined;
  }

  private track(d: Deployment, jobs: (Job | undefined)[], results: TargetResult[], secret?: string) {
    const live: Live = { results, output: d.output };
    this.live.set(d.id, live);
    this.store.saveDeployment(d.id, live);
    const finish = () => {
      const status = results.every((r) => r.status === 'success') ? 'success' : 'failed';
      this.store.saveDeployment(d.id, { status, ...live, finished: true });
      this.live.delete(d.id);
      void this.notify({ id: d.id, kind: d.kind, project: d.project_name, env: d.env, ref: d.ref, user: d.user_name, status, results });
    };
    this.run(d, live, jobs, secret).then(finish, (e) => {
      live.output += `\n内部错误: ${e instanceof Error ? e.message : String(e)}\n`;
      results.forEach((r) => r.status === 'running' && (r.status = 'failed'));
      finish();
    });
  }

  private async run(d: Deployment, live: Live, jobs: (Job | undefined)[], secret?: string) {
    const append = (s: string) => {
      // 兜底：万一脚本把令牌打印出来，也不让它进日志
      live.output += secret ? s.split(secret).join('***') : s;
      if (live.output.length > MAX_OUTPUT) live.output = '…(前面的输出已截断)\n' + live.output.slice(-MAX_OUTPUT / 2);
    };
    for (const [i, job] of jobs.entries()) {
      const res = live.results[i];
      if (!job) continue;
      if (live.results.slice(0, i).some((r) => r.status === 'failed')) {
        res.status = 'skipped';
        continue;
      }
      res.status = 'running';
      append(`\n===== ${job.server.name} =====\n`);
      // 先存下来：中转站这时重启，才知道要回哪台服务器取结果
      this.store.saveDeployment(d.id, live);
      try {
        const r = await this.exec(job, `${d.id} ${d.started_at}`, res, append);
        res.exit_code = r.code;
        res.duration_ms = r.durationMs;
        let ok = r.code === 0;
        if (r.timedOut) res.error = `超过 ${this.timeoutSec / 60} 分钟，不再等待`;
        else if (ok && job.target.health_url && !res.cloned) {
          append(`+ 健康检查 ${job.target.health_url}\n`);
          ok = (await this.ssh.exec(job.server, healthCheckScript(job.target), { timeoutSec: 90, onData: append })).code === 0;
          res.health = ok ? 'passed' : 'failed';
          if (!ok) res.error = '部署命令成功，但健康检查没有通过';
        }
        res.status = ok ? 'success' : 'failed';
      } catch (e) {
        res.status = 'failed';
        res.error = e instanceof Error ? e.message : String(e);
        append(`${res.error}\n`);
      }
      this.store.saveDeployment(d.id, live);
    }
  }

  /** 执行并等到结束。连接断了就重连，从头再取一遍输出。 */
  private async exec(job: Job, runId: string, res: TargetResult, append: (s: string) => void): Promise<ExecResult> {
    const once = (script: string) => {
      let buf = '';
      return this.ssh.exec(job.server, script, {
        timeoutSec: this.timeoutSec,
        onData: (chunk) => {
          append(chunk);
          buf = (buf + chunk).slice(-20_000);
          const b = /^::before (\S+)/m.exec(buf);
          const a = /^::after (\S+)/m.exec(buf);
          if (b) res.before = b[1].slice(0, 12);
          if (a) res.after = a[1].slice(0, 12);
          if (/^::cloned$/m.test(buf)) res.cloned = true;
        },
      });
    };
    let lost: unknown;
    if (job.script) {
      try {
        return await once(startScript(job.script, job.target, runId));
      } catch (e) {
        // 一开始就没连上，说明没有启动，直接报错；中途断开才去取结果
        if (!(e instanceof Error && e.message.includes('连接中断'))) throw e;
        lost = e;
      }
    }
    for (let n = 0; n < this.retries; n++) {
      if (lost) await sleep(5000);
      append('\n（重新连接服务器，接着看这次部署）\n');
      try {
        const r = await once(followScript(job.target, runId));
        if (r.code === RUN_NOT_FOUND) throw Object.assign(new Error('服务器上没有这次部署的记录，可能没有启动'), { final: true });
        return r;
      } catch (e) {
        if ((e as { final?: boolean }).final) throw e;
        lost = e;
      }
    }
    throw new Error(`一直连不上服务器，不知道部署结果: ${lost instanceof Error ? lost.message : lost}`);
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
    // 旧版本留下的记录：失败后自动退回过
    const rolledBack = (r as { auto_rollback?: string } | undefined)?.auto_rollback === 'success';
    if (!r?.before || !r.after || r.before === 'unknown' || rolledBack) continue;
    if (r.after === current && r.before !== current) return r.before;
  }
  return undefined;
}
