import type { Project, Target } from './store.js';

/** 把任意字符串安全地作为单个 shell 参数。所有来自调用方的值都必须经过它。 */
export const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** "30s" / "15m" / "2h" / "1d" → 秒 */
export function parseSince(s: string): number {
  const m = /^(\d{1,6})([smhd])$/.exec(s.trim());
  if (!m) throw new Error('since 格式应为数字加单位，例如 30s、15m、2h、1d');
  return Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[m[2] as 's' | 'm' | 'h' | 'd'];
}

export function assertRef(ref: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._\/-]{0,199}$/.test(ref) || ref.includes('..')) {
    throw new Error('ref 只能是分支名、标签或提交哈希（字母数字和 . _ / -）');
  }
}

function cd(t: Target, required: boolean): string {
  if (!t.workdir) {
    if (required) throw new Error('这个部署目标没有配置 workdir');
    return '';
  }
  return `cd -- ${sh(t.workdir)} || { echo "工作目录不存在: ${t.workdir.replace(/["$\`\\]/g, '')}" >&2; exit 97; }\n`;
}

function needService(t: Target): string {
  if (!t.service) throw new Error(`runtime=${t.runtime} 的部署目标必须配置 service（容器名 / pm2 进程名 / systemd 单元名）`);
  return sh(t.service);
}

export function logScript(t: Target, opts: { lines: number; sinceSec?: number; grep?: string; ignoreCase?: boolean }): string {
  // 有过滤条件时多取一些原始行，过滤后再截到 lines
  const fetch = opts.grep ? Math.min(Math.max(opts.lines * 50, 5000), 100_000) : opts.lines;
  const since = opts.sinceSec;
  let base: string;
  if (t.log_command) {
    base = `export LINES=${fetch} SINCE_SECONDS=${since ?? ''}\n${t.log_command}`;
  } else {
    switch (t.runtime) {
      case 'compose':
        base = `docker compose logs --no-color --tail ${fetch}${since ? ` --since ${since}s` : ''}${t.service ? ' ' + sh(t.service) : ''}`;
        break;
      case 'docker':
        base = `docker logs --tail ${fetch}${since ? ` --since ${since}s` : ''} ${needService(t)}`;
        break;
      case 'pm2':
        base = `pm2 logs ${needService(t)} --lines ${fetch} --nostream --raw`;
        break;
      case 'systemd':
        base = `journalctl -u ${needService(t)} -n ${fetch} --no-pager -o short-iso${since ? ` --since ${sh(`${since} seconds ago`)}` : ''}`;
        break;
      case 'file':
        if (!t.log_path) throw new Error('runtime=file 的部署目标必须配置 log_path');
        base = `tail -n ${fetch} -- ${sh(t.log_path)}`;
        break;
      default:
        throw new Error('runtime=custom 的部署目标必须配置 log_command');
    }
  }
  const needCd = t.runtime === 'compose' && !t.log_command;
  let script = `${cd(t, needCd)}{\n${base}\n} 2>&1`;
  if (opts.grep) script += ` | grep -E${opts.ignoreCase ? 'i' : ''} -- ${sh(opts.grep)} | tail -n ${opts.lines}`;
  return script;
}

export function statusScript(t: Target): string {
  let svc: string;
  if (t.status_command) svc = t.status_command;
  else {
    switch (t.runtime) {
      case 'compose':
        svc = `docker compose ps${t.service ? ' ' + sh(t.service) : ''}`;
        break;
      case 'docker':
        svc = `docker ps -a --filter ${sh(`name=^/${t.service}$`)} --format 'table {{.Names}}\\t{{.Status}}\\t{{.Image}}'`;
        break;
      case 'pm2':
        svc = `pm2 describe ${needService(t)} | sed -n 1,30p`;
        break;
      case 'systemd':
        svc = `systemctl status ${needService(t)} --no-pager -n 0`;
        break;
      default:
        svc = `echo "(未配置 status_command)"`;
    }
  }
  return `${cd(t, t.runtime === 'compose' && !t.status_command)}echo "## 服务状态"
{ ${svc}
} 2>&1
if [ -d .git ]; then
  echo "## 当前代码"
  git log -1 --format='%h %s (%an, %cr)' 2>&1
  [ -n "$(git status --porcelain 2>/dev/null | head -1)" ] && echo "(工作区有未提交的改动)"
fi
true`;
}

function defaultRestart(t: Target): string {
  switch (t.runtime) {
    case 'compose':
      return `docker compose restart${t.service ? ' ' + sh(t.service) : ''}`;
    case 'docker':
      return `docker restart ${needService(t)}`;
    case 'pm2':
      return `pm2 restart ${needService(t)}`;
    case 'systemd':
      return `sudo -n systemctl restart ${needService(t)}`;
    default:
      throw new Error(`runtime=${t.runtime} 的部署目标必须配置 restart_command`);
  }
}

export function restartCommand(t: Target): string {
  return t.restart_command || defaultRestart(t);
}

export function restartScript(t: Target): string {
  const cmd = restartCommand(t);
  return `set -e\n${cd(t, t.runtime === 'compose' && !t.restart_command)}echo "+ ${cmd.replace(/["$\`\\]/g, '')}"\n${cmd}`;
}

function defaultDeploy(t: Target): string {
  switch (t.runtime) {
    case 'compose':
      return `docker compose up -d --build${t.service ? ' ' + sh(t.service) : ''}`;
    case 'pm2':
      return `pm2 reload ${needService(t)} --update-env`;
    case 'systemd':
      return `sudo -n systemctl restart ${needService(t)}`;
    default:
      throw new Error(`runtime=${t.runtime} 的部署目标必须配置 deploy_command`);
  }
}

export function deployCommand(t: Target): string {
  return t.deploy_command || defaultDeploy(t);
}

/** 人能看懂的部署步骤，用于 confirm 之前的预览（不含任何凭据）。 */
export function describeDeploy(t: Target, project: Project, ref: string): string[] {
  const steps: string[] = [`cd ${t.workdir || '(未配置 workdir)'}`];
  const target = ref || project.branch;
  if (t.git_update) {
    steps.push('git fetch --prune --tags origin   # 仅当 workdir 是 git 仓库');
    steps.push(target ? `git checkout ${target} 并快进到 origin/${target}（若是标签/提交则 detach 到该版本）` : 'git pull --ff-only');
  }
  steps.push(deployCommand(t));
  return steps;
}

export function deployScript(t: Target, project: Project, ref: string, githubToken?: string): string {
  const cmd = deployCommand(t);
  const target = ref || project.branch;
  if (target) assertRef(target);
  const lines: string[] = ['set -e', cd(t, true).trimEnd()];
  if (githubToken) {
    // 只对 github.com 的 HTTPS 远端生效；令牌经环境变量给 git，不写入磁盘、不进命令行参数
    lines.push(
      `export OPS_GH_TOKEN=${sh(githubToken)} GIT_TERMINAL_PROMPT=0`,
      `export GIT_CONFIG_COUNT=2`,
      `export GIT_CONFIG_KEY_0=credential.https://github.com.helper GIT_CONFIG_VALUE_0=`,
      `export GIT_CONFIG_KEY_1=credential.https://github.com.helper GIT_CONFIG_VALUE_1='!f() { echo username=x-access-token; echo "password=$OPS_GH_TOKEN"; }; f'`,
    );
  }
  if (t.git_update) {
    lines.push(
      `if [ -d .git ]; then`,
      `  echo "::before $(git rev-parse HEAD 2>/dev/null || echo unknown)"`,
      `  echo "+ git fetch --prune --tags origin"`,
      `  git fetch --prune --tags origin`,
    );
    if (target) {
      lines.push(
        `  if git show-ref --verify --quiet ${sh(`refs/remotes/origin/${target}`)}; then`,
        `    echo "+ git checkout ${target} && git merge --ff-only origin/${target}"`,
        `    git checkout ${sh(target)}`,
        `    git merge --ff-only ${sh(`origin/${target}`)}`,
        `  else`,
        `    echo "+ git checkout --detach ${target}"`,
        `    git checkout --detach ${sh(target)}`,
        `  fi`,
      );
    } else {
      lines.push(`  echo "+ git pull --ff-only"`, `  git pull --ff-only`);
    }
    lines.push(`  echo "::after $(git rev-parse HEAD)"`, `fi`);
  }
  lines.push(
    `export DEPLOY_PROJECT=${sh(project.name)} DEPLOY_ENV=${sh(t.env)} DEPLOY_REF=${sh(target)}`,
    `echo "+ ${cmd.replace(/["$\`\\]/g, '').split('\n')[0]}"`,
    cmd,
  );
  return lines.join('\n');
}

export const HEALTH_SCRIPT = `echo "## 主机"; hostname; uptime
echo "## 内存"; free -h 2>/dev/null || vm_stat 2>/dev/null | head -8
echo "## 磁盘"; df -h -x tmpfs -x devtmpfs -x overlay 2>/dev/null || df -h
echo "## 负载最高的进程"; ps -eo pid,pcpu,pmem,etime,comm --sort=-pcpu 2>/dev/null | head -8 || ps aux | head -8
if command -v docker >/dev/null 2>&1; then echo "## 容器"; docker ps --format 'table {{.Names}}\\t{{.Status}}' 2>&1 | head -40; fi
true`;
