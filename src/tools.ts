import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Config } from './config.js';
import type { DeploymentRunner } from './deployments.js';
import { recentCommits, workflowRuns } from './github.js';
import { assertRef, describeDeploy, HEALTH_SCRIPT, logScript, parseSince, restartCommand, restartScript, statusScript } from './runtime.js';
import { mapLimit, type SshPool } from './ssh.js';
import { RUNTIMES, type Level, type Project, type Server, type Store, type Target, type User } from './store.js';

export interface Ctx {
  store: Store;
  ssh: SshPool;
  deployer: DeploymentRunner;
  config: Config;
}

const INSTRUCTIONS = `这是一个运维中转站：一个入口管理很多项目、服务器和 GitHub 账号。
用法：先用 list_projects 按关键字找到项目（项目很多，别一次全列），再用 get_logs / project_status 看线上情况。
部署：deploy 先不带 confirm 调一次拿到执行计划，把计划给用户确认后再带 confirm=true 调用；它立即返回 deployment_id，用 get_deployment（可带 wait_seconds）跟进直到结束。
回滚：用 list_deployments 找到上一次成功部署的 before/after 提交，再 deploy 并把 ref 设成那个提交。
重启和部署会影响线上服务，除非用户明确要求，否则不要自行执行。`;

type Result = { content: { type: 'text'; text: string }[]; isError?: boolean };
const text = (s: string): Result => ({ content: [{ type: 'text', text: s }] });
const json = (o: unknown): Result => text(JSON.stringify(o, null, 2));
const tags = (s: string): string[] => JSON.parse(s);

export function buildMcpServer(ctx: Ctx, user: User): McpServer {
  const { store, ssh, deployer, config } = ctx;
  const server = new McpServer({ name: 'ops-relay', version: '0.1.0' }, { instructions: INSTRUCTIONS });
  const can = store.accessChecker(user);
  const isAdmin = user.role === 'admin';

  function define<S extends z.ZodRawShape>(
    name: string,
    cfg: { title: string; description: string; input: S; kind: 'read' | 'write' | 'destructive'; adminOnly?: boolean },
    handler: (args: z.infer<z.ZodObject<S>>) => Promise<Result> | Result,
  ) {
    if (cfg.adminOnly && !isAdmin) return;
    server.registerTool(
      name,
      {
        title: cfg.title,
        description: cfg.description,
        inputSchema: cfg.input,
        annotations: { readOnlyHint: cfg.kind === 'read', destructiveHint: cfg.kind === 'destructive', openWorldHint: true },
      },
      (async (args: any): Promise<Result> => {
        const started = Date.now();
        try {
          const result = await handler(args);
          store.audit(user.name, name, args, true, null, Date.now() - started);
          return result;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          store.audit(user.name, name, args, false, msg, Date.now() - started);
          return { ...text(`错误: ${msg}`), isError: true };
        }
      }) as any,
    );
  }

  // ---------- 权限与目标解析 ----------

  function getProject(name: string, need: Level): Project {
    const p = store.projectByName(name);
    const level = p ? can(p.name) : null;
    if (!p || !level) throw new Error(`项目 "${name}" 不存在或你没有权限。用 list_projects 搜索正确的名字。`);
    if (need === 'deploy' && level !== 'deploy') throw new Error(`你对项目 ${name} 只有只读权限，不能部署或重启`);
    return p;
  }

  function getTargets(p: Project, env?: string, servers?: string[]): { env: string; items: { target: Target; server: Server }[] } {
    const all = store.targetsOfProject(p.id);
    if (all.length === 0) throw new Error(`项目 ${p.name} 还没有配置部署目标`);
    const envs = [...new Set(all.map((t) => t.env))];
    if (!env) {
      if (envs.length > 1) throw new Error(`项目 ${p.name} 有多个环境（${envs.join('、')}），请指定 env`);
      env = envs[0];
    }
    let list = all.filter((t) => t.env === env);
    if (list.length === 0) throw new Error(`项目 ${p.name} 没有 ${env} 环境，可选：${envs.join('、')}`);
    if (servers?.length) {
      const unknown = servers.filter((s) => !list.some((t) => t.server_name === s));
      if (unknown.length) throw new Error(`项目 ${p.name} (${env}) 没有部署在: ${unknown.join('、')}。可选：${list.map((t) => t.server_name).join('、')}`);
      list = list.filter((t) => servers.includes(t.server_name));
    }
    return { env, items: list.map((t) => ({ target: t, server: store.serverById(t.server_id)! })) };
  }

  /** 非管理员只能看到「自己有权限的项目」所在的服务器。 */
  function visibleServerProjects(): Map<number, string[]> {
    const map = new Map<number, string[]>();
    for (const pair of store.projectServerPairs()) {
      if (!can(pair.project_name)) continue;
      const list = map.get(pair.server_id) ?? [];
      const label = `${pair.project_name}(${pair.env})`;
      if (!list.includes(label)) list.push(label);
      map.set(pair.server_id, list);
    }
    return map;
  }

  function getServer(name: string): Server {
    const s = store.serverByName(name);
    if (!s || (!isAdmin && !visibleServerProjects().has(s.id))) throw new Error(`服务器 "${name}" 不存在或你没有权限。用 list_servers 搜索。`);
    return s;
  }

  const paging = {
    limit: z.number().int().min(1).max(200).default(50).describe('每页条数'),
    offset: z.number().int().min(0).default(0).describe('跳过前多少条'),
  };

  // ---------- 查询 ----------

  define('whoami', { title: '我是谁', description: '查看当前身份、角色、项目权限，以及中转站里的项目/服务器总数。', input: {}, kind: 'read' }, () =>
    json({
      user: user.name,
      role: user.role,
      grants: isAdmin ? '管理员：全部项目可读可部署' : store.grantsOf(user.id).map((g) => ({ projects: g.pattern, level: g.level })),
      inventory: isAdmin ? store.counts() : undefined,
    }),
  );

  define(
    'list_projects',
    {
      title: '搜索项目',
      description: '按关键字（匹配项目名、描述、仓库）或标签搜索项目，返回每个项目的环境和所在服务器。项目很多时务必带 query。',
      input: { query: z.string().optional().describe('关键字'), tag: z.string().optional().describe('标签，精确匹配'), ...paging },
      kind: 'read',
    },
    ({ query, tag, limit, offset }) => {
      const visible = store.searchProjects(query, tag).filter((p) => can(p.name));
      const items = visible.slice(offset, offset + limit).map((p) => {
        const envs: Record<string, string[]> = {};
        for (const t of store.targetsOfProject(p.id)) (envs[t.env] ??= []).push(t.server_name);
        return { name: p.name, description: p.description || undefined, repo: p.repo || undefined, branch: p.branch || undefined, tags: tags(p.tags), access: can(p.name), envs };
      });
      return json({ total: visible.length, offset, items });
    },
  );

  define(
    'get_project',
    {
      title: '项目详情',
      description: '查看一个项目的完整配置：仓库、分支、GitHub 账号，以及每个部署目标的服务器、目录、运行方式和部署/重启命令。',
      input: { project: z.string().describe('项目名') },
      kind: 'read',
    },
    ({ project }) => {
      const p = getProject(project, 'read');
      const account = p.github_account_id !== null ? store.listGithubAccounts().find((a) => a.id === p.github_account_id)?.name : undefined;
      return json({
        name: p.name,
        description: p.description,
        repo: p.repo,
        branch: p.branch,
        github_account: account,
        tags: tags(p.tags),
        access: can(p.name),
        targets: store.targetsOfProject(p.id).map((t) => ({
          env: t.env,
          server: t.server_name,
          workdir: t.workdir,
          runtime: t.runtime,
          service: t.service || undefined,
          log_path: t.log_path || undefined,
          log_command: t.log_command || undefined,
          deploy_command: t.deploy_command || undefined,
          restart_command: t.restart_command || undefined,
          status_command: t.status_command || undefined,
          git_update: !!t.git_update,
        })),
      });
    },
  );

  define(
    'list_servers',
    {
      title: '搜索服务器',
      description: '按关键字（匹配名称、IP/域名、备注）或标签搜索服务器，返回每台服务器上部署了哪些项目。',
      input: { query: z.string().optional().describe('关键字'), tag: z.string().optional().describe('标签，精确匹配'), ...paging },
      kind: 'read',
    },
    ({ query, tag, limit, offset }) => {
      const projects = visibleServerProjects();
      const visible = store.searchServers(query, tag).filter((s) => isAdmin || projects.has(s.id));
      return json({
        total: visible.length,
        offset,
        items: visible.slice(offset, offset + limit).map((s) => ({
          name: s.name,
          host: s.host,
          user: s.username,
          tags: tags(s.tags),
          note: s.note || undefined,
          projects: projects.get(s.id) ?? [],
        })),
      });
    },
  );

  define(
    'get_logs',
    {
      title: '查看线上日志',
      description:
        '取项目的最新日志（docker / compose / pm2 / journald / 日志文件，按项目配置自动选择）。项目部署在多台服务器时默认全部取回并分段显示。grep 是在服务器上先过滤再返回，排查报错时优先用它。since 只对 docker、compose、systemd 生效。',
      input: {
        project: z.string().describe('项目名'),
        env: z.string().optional().describe('环境，如 prod；项目只有一个环境时可省略'),
        server: z.string().optional().describe('只看某一台服务器'),
        lines: z.number().int().min(1).max(2000).default(200).describe('每台服务器返回的行数'),
        grep: z.string().max(300).optional().describe('扩展正则（grep -E），例如 "ERROR|Exception"'),
        ignore_case: z.boolean().default(true).describe('grep 是否忽略大小写'),
        since: z.string().optional().describe('只看最近多久，如 15m、2h、1d'),
      },
      kind: 'read',
    },
    async ({ project, env, server: only, lines, grep, ignore_case, since }) => {
      const p = getProject(project, 'read');
      const { env: resolved, items } = getTargets(p, env, only ? [only] : undefined);
      const sinceSec = since ? parseSince(since) : undefined;
      const perTarget = Math.max(4000, Math.floor(120_000 / items.length));
      const parts = await mapLimit(items, 8, async ({ target, server: s }) => {
        const head = `===== ${p.name} (${resolved}) @ ${s.name} =====`;
        try {
          const r = await ssh.exec(s, logScript(target, { lines, sinceSec, grep, ignoreCase: ignore_case }), { timeoutSec: 45, maxChars: perTarget });
          const body = r.output.trim() || (grep ? '(没有匹配的日志)' : '(没有日志输出)');
          return `${head}\n${r.truncated ? '…(输出过长，只保留末尾)\n' : ''}${body}${r.timedOut ? '\n(取日志超时)' : ''}`;
        } catch (e) {
          return `${head}\n取日志失败: ${e instanceof Error ? e.message : String(e)}`;
        }
      });
      return text(parts.join('\n\n'));
    },
  );

  define(
    'project_status',
    {
      title: '项目运行状态',
      description: '查看项目在各服务器上的进程/容器状态，以及当前部署的 git 提交。可与 github_commits 对比判断线上是否落后。',
      input: {
        project: z.string().describe('项目名'),
        env: z.string().optional().describe('环境；项目只有一个环境时可省略'),
        server: z.string().optional().describe('只看某一台服务器'),
      },
      kind: 'read',
    },
    async ({ project, env, server: only }) => {
      const p = getProject(project, 'read');
      const { env: resolved, items } = getTargets(p, env, only ? [only] : undefined);
      const parts = await mapLimit(items, 8, async ({ target, server: s }) => {
        const head = `===== ${p.name} (${resolved}) @ ${s.name} =====`;
        try {
          const r = await ssh.exec(s, statusScript(target), { timeoutSec: 30, maxChars: 8000 });
          return `${head}\n${r.output.trim()}`;
        } catch (e) {
          return `${head}\n查询失败: ${e instanceof Error ? e.message : String(e)}`;
        }
      });
      return text(parts.join('\n\n'));
    },
  );

  define(
    'server_health',
    {
      title: '服务器健康状况',
      description: '查看一台服务器的负载、内存、磁盘、占用最高的进程和容器列表。',
      input: { server: z.string().describe('服务器名') },
      kind: 'read',
    },
    async ({ server: name }) => {
      const s = getServer(name);
      const r = await ssh.exec(s, HEALTH_SCRIPT, { timeoutSec: 30, maxChars: 12_000 });
      return text(r.output.trim());
    },
  );

  define(
    'github_commits',
    {
      title: 'GitHub 最近提交',
      description: '用项目关联的 GitHub 账号查看仓库最近的提交。',
      input: {
        project: z.string().describe('项目名'),
        branch: z.string().optional().describe('分支，默认用项目配置的分支'),
        limit: z.number().int().min(1).max(50).default(10),
      },
      kind: 'read',
    },
    async ({ project, branch, limit }) => json(await recentCommits(store, getProject(project, 'read'), branch, limit)),
  );

  define(
    'github_workflow_runs',
    {
      title: 'GitHub Actions 运行记录',
      description: '查看仓库最近的 CI 运行及结果，部署前可用来确认构建是否通过。',
      input: { project: z.string().describe('项目名'), branch: z.string().optional(), limit: z.number().int().min(1).max(30).default(5) },
      kind: 'read',
    },
    async ({ project, branch, limit }) => json(await workflowRuns(store, getProject(project, 'read'), branch, limit)),
  );

  // ---------- 部署 / 重启 ----------

  define(
    'deploy',
    {
      title: '部署项目',
      description:
        '把项目的代码更新到服务器并重新启动。不带 confirm 时只返回执行计划、不做任何改动；确认无误后带 confirm=true 再调一次才会真正执行。执行是后台任务，返回 deployment_id，用 get_deployment 跟进。多台服务器按顺序滚动部署，某一台失败就停止。',
      input: {
        project: z.string().describe('项目名'),
        env: z.string().optional().describe('环境；项目只有一个环境时可省略'),
        ref: z.string().optional().describe('要部署的分支、标签或提交哈希；默认用项目配置的分支。回滚时填旧的提交哈希'),
        servers: z.array(z.string()).optional().describe('只部署到这些服务器；默认该环境的全部服务器'),
        confirm: z.boolean().default(false).describe('true 才真正执行'),
      },
      kind: 'destructive',
    },
    ({ project, env, ref, servers, confirm }) => {
      const p = getProject(project, 'deploy');
      const { env: resolved, items } = getTargets(p, env, servers);
      if (ref) assertRef(ref);
      const plan = items.map(({ target, server: s }) => ({ server: s.name, steps: describeDeploy(target, p, ref ?? '') }));
      if (!confirm) {
        return json({ dry_run: true, project: p.name, env: resolved, ref: ref || p.branch || '(服务器当前分支)', plan, next: '确认后带 confirm=true 再调用一次' });
      }
      const id = deployer.start(p, resolved, ref ?? '', items, user.name);
      return json({ deployment_id: id, status: 'running', project: p.name, env: resolved, servers: items.map((i) => i.server.name), next: `调用 get_deployment(id=${id}, wait_seconds=30) 跟进` });
    },
  );

  define(
    'get_deployment',
    {
      title: '部署进度与输出',
      description: '查看一次部署的状态、每台服务器的结果（含部署前后的提交）和输出日志末尾。带 wait_seconds 可以等到部署结束或超时再返回，省得频繁轮询。',
      input: {
        id: z.number().int().describe('deployment_id'),
        wait_seconds: z.number().int().min(0).max(50).default(0).describe('最多等待多少秒'),
        tail_chars: z.number().int().min(500).max(60_000).default(6000).describe('返回输出的最后多少字符'),
      },
      kind: 'read',
    },
    async ({ id, wait_seconds, tail_chars }) => {
      const find = () => {
        const row = store.deploymentById(id);
        if (!row || !can(row.project_name)) throw new Error(`部署 #${id} 不存在或你没有权限`);
        return row;
      };
      let row = find();
      const deadline = Date.now() + wait_seconds * 1000;
      while (row.status === 'running' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1000));
        row = find();
      }
      const snap = deployer.snapshot(id)!;
      return json({
        id,
        project: row.project_name,
        env: row.env,
        ref: row.ref,
        by: row.user_name,
        status: row.status,
        started_at: row.started_at,
        finished_at: row.finished_at,
        results: snap.results,
        output_tail: snap.output.slice(-tail_chars),
      });
    },
  );

  define(
    'list_deployments',
    {
      title: '部署历史',
      description: '最近的部署记录（谁、何时、哪个版本、是否成功、部署前后的提交）。回滚时从这里找上一个可用的提交。',
      input: { project: z.string().optional().describe('只看某个项目'), limit: z.number().int().min(1).max(100).default(20) },
      kind: 'read',
    },
    ({ project, limit }) => {
      if (project) getProject(project, 'read');
      const rows = store.listDeployments(project, isAdmin || project ? limit : 500).filter((d) => can(d.project_name));
      return json(
        rows.slice(0, limit).map((d) => ({
          id: d.id,
          project: d.project_name,
          env: d.env,
          ref: d.ref,
          by: d.user_name,
          status: d.status,
          started_at: d.started_at,
          finished_at: d.finished_at,
          results: JSON.parse(d.results),
        })),
      );
    },
  );

  define(
    'restart',
    {
      title: '重启项目',
      description: '重启项目的服务（不更新代码）。不带 confirm 时只返回将要执行的命令；带 confirm=true 才执行。多台服务器逐台重启，某一台失败就停止。',
      input: {
        project: z.string().describe('项目名'),
        env: z.string().optional().describe('环境；项目只有一个环境时可省略'),
        servers: z.array(z.string()).optional().describe('只重启这些服务器上的实例'),
        confirm: z.boolean().default(false).describe('true 才真正执行'),
      },
      kind: 'destructive',
    },
    async ({ project, env, servers, confirm }) => {
      const p = getProject(project, 'deploy');
      const { env: resolved, items } = getTargets(p, env, servers);
      const scripts = items.map(({ target, server: s }) => ({ server: s, command: restartCommand(target), script: restartScript(target) }));
      if (!confirm) {
        return json({ dry_run: true, project: p.name, env: resolved, plan: scripts.map((x) => ({ server: x.server.name, command: x.command })), next: '确认后带 confirm=true 再调用一次' });
      }
      const out: string[] = [];
      for (const x of scripts) {
        const r = await ssh.exec(x.server, x.script, { timeoutSec: 180, maxChars: 8000 });
        out.push(`===== ${x.server.name}: ${r.code === 0 ? '成功' : `失败 (exit ${r.code})`} =====\n${r.output.trim()}`);
        if (r.code !== 0) {
          out.push('已停止，后面的服务器没有重启。');
          break;
        }
      }
      return text(out.join('\n\n'));
    },
  );

  if (config.allowRunCommand) {
    define(
      'run_command',
      {
        title: '在服务器上执行命令',
        description: '【仅管理员】在指定服务器上执行任意 shell 命令并返回输出。用于排查其它工具覆盖不到的问题。会改动系统的命令必须先征得用户同意。',
        input: {
          server: z.string().describe('服务器名'),
          command: z.string().min(1).max(4000).describe('bash 命令'),
          timeout_seconds: z.number().int().min(1).max(600).default(60),
        },
        kind: 'destructive',
        adminOnly: true,
      },
      async ({ server: name, command, timeout_seconds }) => {
        const r = await ssh.exec(getServer(name), command, { timeoutSec: timeout_seconds, maxChars: 60_000 });
        return text(`exit ${r.code}${r.timedOut ? ' (超时)' : ''}${r.truncated ? ' (输出过长，只保留末尾)' : ''}\n${r.output}`);
      },
    );
  }

  // ---------- 管理（仅管理员可见）。凭据本身只能用服务器上的 CLI 录入，不经过对话 ----------

  define(
    'admin_upsert_server',
    {
      title: '新增/修改服务器',
      description: '【仅管理员】按名字新增或修改服务器，只需传要改的字段。SSH 密钥用名字引用（密钥本身用 CLI 的 ssh-key add 录入）。',
      input: {
        name: z.string().regex(/^[\w.-]+$/).describe('唯一名称'),
        host: z.string().optional().describe('IP 或域名'),
        port: z.number().int().min(1).max(65535).optional(),
        username: z.string().optional(),
        ssh_key: z.string().optional().describe('已录入的 SSH 密钥名'),
        jump: z.string().optional().describe('跳板机的服务器名；空字符串表示取消'),
        tags: z.array(z.string()).optional(),
        note: z.string().optional(),
        reset_host_key: z.boolean().optional().describe('清除已记录的主机指纹（服务器重装后用）'),
      },
      kind: 'write',
      adminOnly: true,
    },
    (a) => {
      const s = store.upsertServer({ name: a.name, host: a.host, port: a.port, username: a.username, sshKey: a.ssh_key, jump: a.jump, tags: a.tags, note: a.note, resetHostKey: a.reset_host_key });
      return json({ saved: { name: s.name, host: s.host, port: s.port, username: s.username, tags: tags(s.tags), has_key: s.ssh_key_id !== null, host_fingerprint: s.host_fingerprint } });
    },
  );

  define(
    'admin_upsert_project',
    {
      title: '新增/修改项目',
      description: '【仅管理员】按名字新增或修改项目，只需传要改的字段。GitHub 账号用名字引用（令牌用 CLI 的 github add 录入）。',
      input: {
        name: z.string().regex(/^[\w.-]+$/).describe('唯一名称'),
        description: z.string().optional(),
        repo: z.string().optional().describe('owner/name'),
        branch: z.string().optional().describe('默认部署分支'),
        github_account: z.string().optional().describe('已录入的 GitHub 账号名；空字符串表示取消'),
        tags: z.array(z.string()).optional(),
      },
      kind: 'write',
      adminOnly: true,
    },
    (a) => json({ saved: store.upsertProject({ name: a.name, description: a.description, repo: a.repo, branch: a.branch, githubAccount: a.github_account, tags: a.tags }) }),
  );

  define(
    'admin_upsert_target',
    {
      title: '新增/修改部署目标',
      description:
        '【仅管理员】把项目关联到一台服务器的某个环境，并说明它怎么运行。runtime: compose（docker compose，需 workdir）/ docker（单容器）/ pm2 / systemd / file（只有日志文件）/ custom（全部自定义命令）。service 是 compose 服务名、容器名、pm2 进程名或 systemd 单元名。各 *_command 留空则按 runtime 用默认命令。',
      input: {
        project: z.string(),
        server: z.string(),
        env: z.string().default('prod'),
        workdir: z.string().optional().describe('服务器上的项目目录'),
        runtime: z.enum(RUNTIMES).optional(),
        service: z.string().optional(),
        log_path: z.string().optional().describe('runtime=file 时的日志文件路径'),
        log_command: z.string().optional().describe('自定义取日志命令，可用环境变量 $LINES 和 $SINCE_SECONDS'),
        deploy_command: z.string().optional().describe('git 更新之后执行的命令，例如 "npm ci && npm run build && pm2 reload api"'),
        restart_command: z.string().optional(),
        status_command: z.string().optional(),
        git_update: z.boolean().optional().describe('部署时是否先 git fetch/checkout，默认 true'),
      },
      kind: 'write',
      adminOnly: true,
    },
    (a) => json({ saved: store.upsertTarget(a) }),
  );

  define(
    'admin_delete',
    {
      title: '删除服务器/项目/部署目标',
      description: '【仅管理员】从清单里删除。只是删除中转站里的记录，不会动服务器上的任何东西。删除 target 需要同时给 project、server、env。',
      input: {
        kind: z.enum(['server', 'project', 'target']),
        name: z.string().optional().describe('服务器名或项目名'),
        project: z.string().optional(),
        server: z.string().optional(),
        env: z.string().optional(),
      },
      kind: 'destructive',
      adminOnly: true,
    },
    (a) => {
      let ok: boolean;
      if (a.kind === 'target') {
        if (!a.project || !a.server || !a.env) throw new Error('删除 target 需要 project、server、env');
        ok = store.deleteTarget(a.project, a.server, a.env);
      } else {
        if (!a.name) throw new Error('需要 name');
        ok = a.kind === 'server' ? store.deleteServer(a.name) : store.deleteProject(a.name);
      }
      return text(ok ? '已删除' : '没有找到要删除的记录');
    },
  );

  define(
    'admin_list_credentials',
    { title: '已录入的凭据', description: '【仅管理员】列出 SSH 密钥和 GitHub 账号的名字及使用数量（不含任何密钥内容）。', input: {}, kind: 'read', adminOnly: true },
    () => json({ ssh_keys: store.listSshKeys(), github_accounts: store.listGithubAccounts() }),
  );

  define(
    'admin_list_users',
    { title: '用户与权限', description: '【仅管理员】列出所有用户、角色、项目授权和令牌数量。', input: {}, kind: 'read', adminOnly: true },
    () =>
      json(
        store.listUsers().map((u) => ({
          name: u.name,
          role: u.role,
          disabled: !!u.disabled,
          grants: store.grantsOf(u.id).map((g) => `${g.pattern}: ${g.level}`),
          tokens: store.listTokens(u.id).length,
        })),
      ),
  );

  define(
    'admin_set_grant',
    {
      title: '设置项目授权',
      description: '【仅管理员】给成员授权。pattern 是项目名，可用 * 通配（如 shop-* 或 *）。level: read 只能看日志和状态；deploy 还能部署和重启；none 取消授权。新建用户和发令牌请用 CLI。',
      input: { user: z.string(), pattern: z.string().min(1), level: z.enum(['read', 'deploy', 'none']) },
      kind: 'write',
      adminOnly: true,
    },
    ({ user: name, pattern, level }) => {
      const u = store.userByName(name);
      if (!u) throw new Error(`用户 "${name}" 不存在`);
      if (level === 'none') store.removeGrant(u.id, pattern);
      else store.setGrant(u.id, pattern, level);
      return json({ user: u.name, grants: store.grantsOf(u.id).map((g) => `${g.pattern}: ${g.level}`) });
    },
  );

  define(
    'admin_audit_log',
    {
      title: '审计日志',
      description: '【仅管理员】查看谁在什么时候调用了什么工具、参数和结果。',
      input: { user: z.string().optional(), tool: z.string().optional(), limit: z.number().int().min(1).max(200).default(50) },
      kind: 'read',
      adminOnly: true,
    },
    (a) => json(store.listAudit(a)),
  );

  return server;
}
