import { deployScript } from './runtime.js';
import type { SshPool } from './ssh.js';
import type { Project, Server, Store, Target } from './store.js';

export interface TargetResult {
  server: string;
  status: 'pending' | 'running' | 'success' | 'failed' | 'skipped';
  exit_code?: number | null;
  before?: string;
  after?: string;
  duration_ms?: number;
  error?: string;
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
    private readonly timeoutSec = 1800,
  ) {}

  start(project: Project, env: string, ref: string, targets: { target: Target; server: Server }[], userName: string): number {
    if (this.store.runningDeployment(project.name, env)) {
      throw new Error(`${project.name} (${env}) 已有一个部署在进行中，等它结束再试`);
    }
    const githubToken = project.github_account_id !== null ? this.store.githubCredential(project.github_account_id)?.token : undefined;
    // 先把脚本全部生成出来：配置有问题就在任何服务器被改动之前报错
    const jobs = targets.map(({ target, server }) => ({ server, script: deployScript(target, project, ref, githubToken) }));

    const id = this.store.createDeployment(project.name, env, ref || project.branch, userName);
    const live: Live = { results: jobs.map((j) => ({ server: j.server.name, status: 'pending' })), output: '' };
    this.live.set(id, live);
    this.store.saveDeployment(id, { results: live.results, output: '' });

    void this.run(id, live, jobs, githubToken).catch((e) => {
      live.output += `\n内部错误: ${e instanceof Error ? e.message : String(e)}\n`;
      this.store.saveDeployment(id, { status: 'failed', results: live.results, output: live.output, finished: true });
      this.live.delete(id);
    });
    return id;
  }

  /** 运行中的部署从内存取实时输出，结束的从数据库取。 */
  snapshot(id: number): { results: TargetResult[]; output: string } | undefined {
    const l = this.live.get(id);
    if (l) return { results: l.results, output: l.output };
    const row = this.store.deploymentById(id);
    return row ? { results: JSON.parse(row.results), output: row.output } : undefined;
  }

  private async run(id: number, live: Live, jobs: { server: Server; script: string }[], secret?: string) {
    const append = (s: string) => {
      // 兜底：万一脚本把令牌打印出来，也不让它进日志
      live.output += secret ? s.split(secret).join('***') : s;
      if (live.output.length > MAX_OUTPUT) live.output = '…(前面的输出已截断)\n' + live.output.slice(-MAX_OUTPUT / 2);
    };
    let failed = false;
    for (let i = 0; i < jobs.length; i++) {
      const res = live.results[i];
      if (failed) {
        res.status = 'skipped';
        continue;
      }
      res.status = 'running';
      append(`\n===== ${jobs[i].server.name} =====\n`);
      let buf = '';
      try {
        const r = await this.ssh.exec(jobs[i].server, jobs[i].script, {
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
        res.status = r.code === 0 ? 'success' : 'failed';
      } catch (e) {
        res.status = 'failed';
        res.error = e instanceof Error ? e.message : String(e);
        append(`${res.error}\n`);
      }
      if (res.status === 'failed') failed = true;
      this.store.saveDeployment(id, { results: live.results, output: live.output });
    }
    this.store.saveDeployment(id, { status: failed ? 'failed' : 'success', results: live.results, output: live.output, finished: true });
    this.live.delete(id);
  }
}
