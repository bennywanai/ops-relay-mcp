import type { Action, Project, Target } from './store.js';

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
        base = `docker compose logs --no-color --tail ${fetch}${since ? ` $([ -n "$OPS_COMPOSE_V1" ] || echo "--since ${since}s")` : ''}${t.service ? ' ' + sh(t.service) : ''}`;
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
if [ -e .git ]; then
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

const ACTION_LABELS: Record<Action, string> = { deploy: '部署', rollback: '回滚', restart: '重启' };

/** 管理员关掉了这个操作时返回原因。 */
export function disabledReason(t: Target, action: Action): string | undefined {
  if (!t.disabled.split(',').includes(action)) return undefined;
  return `管理员在这个部署目标上禁用了${ACTION_LABELS[action]}，需要的话请管理员在网页后台的“项目”里打开`;
}

/** 部署失败后能否由中转站检出旧提交来恢复。项目有自己的回滚方式时不能替它做。 */
export const canAutoRollback = (t: Target) => !!(t.auto_rollback && t.git_update && !t.rollback_command && !disabledReason(t, 'rollback'));

/** 找项目自带的部署脚本，找到就打印 ::script 路径。 */
export const FIND_DEPLOY_SCRIPT = (t: Target) => `${cd(t, true)}for f in deploy.sh scripts/deploy.sh script/deploy bin/deploy bin/deploy.sh deploy/deploy.sh; do
  if [ -f "$f" ]; then echo "::script $f"; break; fi
done
true`;

export const bypassWarning = (script: string) =>
  `项目自带部署脚本 ${script}，但没有配置部署命令。默认命令会绕过它里面的检查和回滚，所以不会执行。请管理员填写部署命令：用这个脚本，或者确认不需要它，把默认命令原样填进去`;

/** 人能看懂的部署步骤，用于 confirm 之前的预览（不含任何凭据）。 */
export function describeDeploy(t: Target, project: Project, ref: string): string[] {
  const steps: string[] = [`cd ${t.workdir || '(未配置 workdir)'}`];
  const target = ref || project.branch;
  if (t.git_update) {
    steps.push('git fetch --prune --tags origin   # 仅当 workdir 是 git 仓库');
    steps.push(target ? `git checkout ${target} 并快进到 origin/${target}（若是标签/提交则 detach 到该版本）` : 'git pull --ff-only');
  } else steps.push('（中转站不更新代码，由下面的命令自己处理）');
  steps.push(deployCommand(t));
  if (hasHealthCheck(t)) steps.push(`健康检查（最多等 ${t.health_timeout} 秒）: ${t.health_url || t.health_command}`);
  if (canAutoRollback(t)) steps.push('如果部署命令或健康检查失败：自动回滚到部署前的提交');
  else if (t.auto_rollback) steps.push('（自动回滚不会执行：中转站没有负责更新代码，或者项目有自己的回滚命令，或者回滚被禁用）');
  return steps;
}

const deployEnv = (t: Target, project: Project, ref: string) => `export DEPLOY_PROJECT=${sh(project.name)} DEPLOY_ENV=${sh(t.env)} DEPLOY_REF=${sh(ref || project.branch)}`;

/** 在项目目录里执行项目自己的命令（回滚、预览），环境变量和部署命令相同。 */
export function projectCommandScript(t: Target, project: Project, command: string, ref = ''): string {
  return ['set -e', cd(t, false).trimEnd(), deployEnv(t, project, ref), command].join('\n');
}

export function deployScript(t: Target, project: Project, ref: string, githubToken?: string): string {
  const cmd = deployCommand(t);
  const target = ref || project.branch;
  if (target) assertRef(target);
  const lines: string[] = ['set -e', cd(t, true).trimEnd()];
  if (t.git_update && githubToken) {
    // 只对 github.com 的 HTTPS 远端生效；令牌经环境变量给 git，不写入磁盘、不进命令行参数。
    // 放在子 shell 里，后面的 deploy_command 读不到
    lines.push(
      `(`,
      `export OPS_GH_TOKEN=${sh(githubToken)} GIT_TERMINAL_PROMPT=0`,
      `export GIT_CONFIG_COUNT=2`,
      `export GIT_CONFIG_KEY_0=credential.https://github.com.helper GIT_CONFIG_VALUE_0=`,
      `export GIT_CONFIG_KEY_1=credential.https://github.com.helper GIT_CONFIG_VALUE_1='!f() { echo username=x-access-token; echo "password=$OPS_GH_TOKEN"; }; f'`,
      `# git 2.31 之前不认识上面的 GIT_CONFIG_*，用 -c 再给一次`,
      `git() { command git -c "$GIT_CONFIG_KEY_0=" -c "$GIT_CONFIG_KEY_1=$GIT_CONFIG_VALUE_1" "$@"; }`,
    );
  }
  if (t.git_update) {
    lines.push(
      `if [ -e .git ]; then`,
      `  echo "::before $(git rev-parse HEAD 2>/dev/null || echo unknown)"`,
      `  echo "+ git fetch --prune --tags origin"`,
      // 分两次：git 1.9 之前 --tags 只取标签、不更新分支
      `  git fetch --prune origin`,
      `  git fetch --tags origin`,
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
    if (githubToken) lines.push(')');
  }
  lines.push(
    deployEnv(t, project, ref),
    `echo "+ ${cmd.replace(/["$\`\\]/g, '').split('\n')[0]}"`,
    cmd,
  );
  return lines.join('\n');
}

export const hasHealthCheck = (t: Target) => !!(t.health_url || t.health_command);

/** 单次健康检查：定义 shell 函数 ops_probe。 */
function probeFunction(t: Target): string {
  if (t.health_url) {
    return `command -v curl >/dev/null 2>&1 || { echo "服务器上没有 curl，无法检查 health_url，请改用 health_command"; exit 96; }
ops_probe() { curl -fsS -o /dev/null --max-time 8 -- ${sh(t.health_url)} 2>&1; }`;
  }
  return `ops_limit=""; timeout 15 true >/dev/null 2>&1 && ops_limit="timeout 15"
ops_probe() { $ops_limit "\${BASH:-sh}" -c ${sh(t.health_command)} 2>&1; }`;
}

/** 部署后的健康检查：反复探测，连续两次通过才算健康（避免刚启动就崩溃的服务蒙混过关）。 */
export function healthCheckScript(t: Target): string {
  return `${cd(t, false)}${probeFunction(t)}
deadline=$(( $(date +%s) + ${t.health_timeout} )); passed=0; msg=""
while :; do
  sleep 1
  if msg=$(ops_probe); then passed=$((passed + 1)); else passed=0; fi
  [ "$passed" -ge 2 ] && { echo "健康检查通过"; exit 0; }
  [ "$(date +%s)" -ge "$deadline" ] && break
done
echo "健康检查在 ${t.health_timeout} 秒内没有通过: $(printf %s "$msg" | tail -c 500)"
exit 1`;
}

export const HEAD_SCRIPT = (t: Target) => `${cd(t, true)}echo "::head $(git rev-parse HEAD)"`;

/** 服务是否在跑。退出码 0=正常，1=异常，2=判断不了；原因打印在输出里。 */
function upScript(t: Target): string {
  const containers = (ids: string) => `ids=$(${ids}) || exit 2
[ -n "$ids" ] || { echo "没有容器"; exit 1; }
states=$(docker inspect -f '{{.Name}} {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' $ids) || exit 2
bad=$(printf '%s\n' "$states" | grep -E ' (restarting|dead|paused) | unhealthy$')
[ -z "$bad" ] || { echo "$bad"; exit 1; }
printf '%s\n' "$states" | grep -q ' running ' || { echo "$states"; exit 1; }`;
  switch (t.runtime) {
    case 'compose':
      return `${cd(t, true)}${containers(`docker compose ps -a -q${t.service ? ' ' + sh(t.service) : ''}`)}`;
    case 'docker':
      needService(t);
      return containers(`docker ps -a -q --filter ${sh(`name=^/${t.service}$`)}`);
    case 'pm2':
      return `pids=$(pm2 pid ${needService(t)}) || exit 2
printf '%s\n' "$pids" | grep -qE '^[1-9][0-9]*$' || { echo "pm2 进程没有在运行"; exit 1; }`;
    case 'systemd':
      return `command -v systemctl >/dev/null 2>&1 || { echo "没有 systemctl"; exit 2; }
s=$(systemctl is-active ${needService(t)}); [ "$s" = active ] || { echo "systemd 状态: $s"; exit 1; }`;
    default:
      return 'exit 3';
  }
}

/** 巡检一台服务器：主机资源 + 上面每个部署目标。输出由 parseProbe 解析。 */
export function probeScript(targets: Target[]): string {
  const lines = [
    // 不用 df -x：busybox 和 macOS 不支持
    `df -P 2>/dev/null | awk 'NR>1 && $5 ~ /%/ && $1 !~ /^(tmpfs|devtmpfs|udev|overlay|shm|none|devfs|map|\\/dev\\/loop)/ {sub("%","",$5); print "::disk " $5 " " $6}'`,
    `awk '/^MemTotal/{t=$2} /^MemAvailable/{a=$2} END{if(t>0 && a>0) printf "::mem %d\\n", (t-a)*100/t}' /proc/meminfo 2>/dev/null`,
    `echo "::load $(cut -d' ' -f1 /proc/loadavg 2>/dev/null || echo 0) $(nproc 2>/dev/null || echo 1)"`,
  ];
  // 每项检查单独一个子 shell，互不影响
  const check = (kind: string, id: number, script: string) =>
    `out=$( { ${script}
} 2>&1 ); echo "::${kind} ${id} $? $(printf %s "$out" | tr '\n' ' ' | tail -c 300)"`;
  for (const t of targets) {
    let up: string;
    try {
      up = upScript(t);
    } catch (e) {
      up = `echo ${sh(e instanceof Error ? e.message : String(e))}; exit 2`;
    }
    lines.push(check('up', t.id, up));
    if (hasHealthCheck(t)) lines.push(check('health', t.id, `${cd(t, false)}${probeFunction(t)}\nops_probe`));
  }
  return lines.join('\n') + '\ntrue';
}

export interface ProbeIssue {
  /** 对应的部署目标；主机层面的问题为空 */
  targetId?: number;
  severity: 'critical' | 'warning';
  message: string;
}

export function parseProbe(output: string): ProbeIssue[] {
  const issues: ProbeIssue[] = [];
  for (const line of output.split('\n')) {
    let m: RegExpExecArray | null;
    if ((m = /^::disk (\d+) (.+)$/.exec(line))) {
      const pct = Number(m[1]);
      if (pct >= 85) issues.push({ severity: pct >= 95 ? 'critical' : 'warning', message: `磁盘 ${m[2]} 已用 ${pct}%` });
    } else if ((m = /^::mem (\d+)$/.exec(line))) {
      if (Number(m[1]) >= 92) issues.push({ severity: 'warning', message: `内存已用 ${m[1]}%` });
    } else if ((m = /^::load ([\d.]+) (\d+)$/.exec(line))) {
      if (Number(m[1]) > Number(m[2]) * 2) issues.push({ severity: 'warning', message: `负载 ${m[1]}，只有 ${m[2]} 核` });
    } else if ((m = /^::up (\d+) (\d+) ?(.*)$/.exec(line))) {
      if (m[2] === '0' || m[2] === '3') continue;
      const down = m[2] === '1';
      issues.push({ targetId: Number(m[1]), severity: down ? 'critical' : 'warning', message: `${down ? '服务异常' : '无法判断服务状态'}: ${m[3].trim() || '没有输出'}` });
    } else if ((m = /^::health (\d+) (\d+) ?(.*)$/.exec(line))) {
      if (m[2] !== '0') issues.push({ targetId: Number(m[1]), severity: 'critical', message: `健康检查没有通过: ${m[3].trim() || `exit ${m[2]}`}` });
    }
  }
  return issues;
}

export const HEALTH_SCRIPT = `echo "## 主机"; hostname 2>/dev/null || uname -n; uptime
echo "## 内存"; free -h 2>/dev/null || vm_stat 2>/dev/null | head -8
echo "## 磁盘"; df -h -x tmpfs -x devtmpfs -x overlay 2>/dev/null || df -h
echo "## 负载最高的进程"; { ps -eo pid,pcpu,pmem,etime,comm --sort=-pcpu || ps aux || ps; } 2>/dev/null | head -8
if command -v docker >/dev/null 2>&1; then echo "## 容器"; docker ps --format 'table {{.Names}}\\t{{.Status}}' 2>&1 | head -40; fi
true`;
