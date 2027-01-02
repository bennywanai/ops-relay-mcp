import { createHash } from 'node:crypto';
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
      svc = `echo "(自定义运行方式，看不到服务状态；可以配置健康检查地址)"`;
  }
  return `${cd(t, t.runtime === 'compose')}echo "## 服务状态"
{ ${svc}
} 2>&1
if [ -e .git ]; then
  echo "## 当前代码"
  git log -1 --format='%h %s (%an, %cr)' 2>&1
  [ -n "$(git status --porcelain 2>/dev/null | head -1)" ] && echo "(工作区有未提交的改动)"
fi
true`;
}

/** 各种运行方式的常用命令，只用来提示管理员怎么填，不会自动执行。 */
function suggestion(t: Target, kind: 'deploy' | 'restart'): string {
  const s = t.service ? sh(t.service) : '';
  switch (t.runtime) {
    case 'compose':
      return `docker compose ${kind === 'deploy' ? 'up -d --build' : 'restart'} ${s}`.trim();
    case 'docker':
      return kind === 'restart' ? `docker restart ${s}`.trim() : '';
    case 'pm2':
      return kind === 'deploy' ? `npm ci && pm2 reload ${s} --update-env` : `pm2 restart ${s}`.trim();
    case 'systemd':
      return `sudo -n systemctl restart ${s}`.trim();
    default:
      return '';
  }
}

/** 在项目目录里执行一段任意命令。 */
export const commandScript = (t: Target, command: string) => `${cd(t, false)}${command}`;

/** 没填命令就不执行，不猜。 */
function required(t: Target, field: 'deploy_command' | 'restart_command'): string {
  if (t[field]) return t[field];
  const [label, kind] = field === 'deploy_command' ? (['部署', 'deploy'] as const) : (['重启', 'restart'] as const);
  const example = suggestion(t, kind);
  throw new Error(`还没有填${label}命令，所以不能执行。请管理员在网页后台的“项目”里填写“${label}命令”${example ? `，例如: ${example}` : ''}。项目有自己的脚本时填它的脚本`);
}

export const deployCommand = (t: Target) => required(t, 'deploy_command');
export const restartCommand = (t: Target) => required(t, 'restart_command');

export function restartScript(t: Target): string {
  const cmd = restartCommand(t);
  return `set -e\n${cd(t, false)}${cmd}`;
}

const repoUrl = (p: Project) => (/^[\w.-]+\/[\w.-]+$/.test(p.repo) ? `https://github.com/${p.repo}.git` : p.repo);
/** 目录是空的或不存在时，能不能由中转站拉代码 */
export const canClone = (t: Target, p: Project) => !!(t.workdir && t.git_update && p.repo);
const isEmptyDir = (t: Target) => `[ ! -e ${sh(t.workdir)} ] || { [ -r ${sh(t.workdir)} ] && [ -z "$(ls -A ${sh(t.workdir)})" ]; }`;
export const EMPTY_DIR_SCRIPT = (t: Target) => `if ${isEmptyDir(t)}; then echo "::empty"; fi`;

/** 实际会执行的步骤，返回给调用方看（不含任何凭据）。 */
export function describeDeploy(t: Target, project: Project, ref: string): string[] {
  const target = ref || project.branch;
  const steps = [`cd ${t.workdir}`];
  if (t.git_update) steps.push('git fetch --prune --tags origin', target ? `git checkout ${target} 并快进到 origin/${target}（若是标签/提交则 detach 到该版本）` : 'git pull --ff-only');
  steps.push(t.deploy_command);
  if (t.health_url) steps.push(`健康检查（最多等 ${HEALTH_SECONDS} 秒）: ${t.health_url}`);
  return steps;
}

/**
 * 只对 github.com 的 HTTPS 远端生效；令牌经环境变量给 git，不写入磁盘、不进命令行参数。
 * 要放在子 shell 里，后面的 deploy_command 才读不到。
 */
const gitAuth = (token?: string) =>
  token
    ? [
        `export OPS_GH_TOKEN=${sh(token)} GIT_TERMINAL_PROMPT=0`,
        `export GIT_CONFIG_COUNT=2`,
        `export GIT_CONFIG_KEY_0=credential.https://github.com.helper GIT_CONFIG_VALUE_0=`,
        `export GIT_CONFIG_KEY_1=credential.https://github.com.helper GIT_CONFIG_VALUE_1='!f() { echo username=x-access-token; echo "password=$OPS_GH_TOKEN"; }; f'`,
        `# git 2.31 之前不认识上面的 GIT_CONFIG_*，用 -c 再给一次`,
        `git() { command git -c "$GIT_CONFIG_KEY_0=" -c "$GIT_CONFIG_KEY_1=$GIT_CONFIG_VALUE_1" "$@"; }`,
      ]
    : ['export GIT_TERMINAL_PROMPT=0'];

export function deployScript(t: Target, project: Project, ref: string, githubToken?: string): string {
  const target = ref || project.branch;
  if (target) assertRef(target);
  const lines = ['set -e'];
  if (canClone(t, project)) {
    // 新项目：先看到代码，才知道怎么启动、缺不缺 .env，所以第一次只拉代码
    lines.push(
      `if ${isEmptyDir(t)}; then`,
      `(`,
      ...gitAuth(githubToken),
      `echo "+ git clone ${repoUrl(project)}"`,
      `git clone ${target ? `-b ${sh(target)} ` : ''}-- ${sh(repoUrl(project))} ${sh(t.workdir)}`,
      `)`,
      `echo "::cloned"`,
      `echo "代码已经拉到服务器，还没有启动。请准备好 .env 等配置，填好部署命令，再部署一次"`,
      `exit 0`,
      `fi`,
    );
  }
  lines.push(cd(t, true).trimEnd());
  // 能走到这里而没有部署命令，说明调用方检查时目录还是空的
  if (!t.deploy_command) return [...lines, 'echo "还没有填部署命令"', 'exit 1'].join('\n');
  if (t.git_update) {
    lines.push(
      `[ -e .git ] || { echo "项目目录不是 git 仓库（或只是大仓库的子目录），没法更新代码。请关掉“部署时先从 GitHub 更新代码”，在部署命令里写清楚怎么更新"; exit 1; }`,
      `(`,
      ...gitAuth(githubToken),
      `echo "::before $(git rev-parse HEAD 2>/dev/null || echo unknown)"`,
      `echo "+ git fetch --prune --tags origin"`,
      // 分两次：git 1.9 之前 --tags 只取标签、不更新分支
      `git fetch --prune origin`,
      `git fetch --tags origin`,
    );
    if (target) {
      lines.push(
        `if git show-ref --verify --quiet ${sh(`refs/remotes/origin/${target}`)}; then`,
        `  echo "+ git checkout ${target} && git merge --ff-only origin/${target}"`,
        `  git checkout ${sh(target)}`,
        `  git merge --ff-only ${sh(`origin/${target}`)}`,
        `else`,
        `  echo "+ git checkout --detach ${target}"`,
        `  git checkout --detach ${sh(target)}`,
        `fi`,
      );
    } else {
      lines.push(`echo "+ git pull --ff-only"`, `git pull --ff-only`);
    }
    lines.push(`echo "::after $(git rev-parse HEAD)"`, `)`);
  }
  return [...lines, projectCommand(t, project, target, t.deploy_command)].join('\n');
}

function projectCommand(t: Target, project: Project, ref: string, cmd: string): string {
  return `export DEPLOY_PROJECT=${sh(project.name)} DEPLOY_ENV=${sh(t.env)} DEPLOY_REF=${sh(ref)}
echo "+ ${cmd.replace(/["$\`\\]/g, '').split('\n')[0]}"
${cmd}`;
}

/** 项目自己的回滚命令，用于中转站不负责更新代码的项目。 */
export const rollbackScript = (t: Target, project: Project) => `set -e\n${cd(t, false)}${projectCommand(t, project, '', t.rollback_command)}`;

// ---------- 断线也能跑完 ----------

/** 按项目目录区分，所以同一个目录不会同时跑两个部署 */
const runFile = (t: Target) => `"$HOME/.ops-deploy/${createHash('sha256').update(t.workdir || `${t.runtime}:${t.service}`).digest('hex').slice(0, 12)}"`;

/** 这次部署的记录不在服务器上：没启动过，或者已经被后来的部署覆盖 */
export const RUN_NOT_FOUND = 96;

/** 部署进程还在不在。服务器重启后进程号会被别的程序用掉，所以还要看是不是同一次开机（macOS 没有这个文件，就只看进程号）。 */
const ALIVE = `boot=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)
alive() { [ ! -s "$f.boot" ] || [ "$(cat "$f.boot")" = "$boot" ] || return 1; kill -0 "$(cat "$f.pid" 2>/dev/null)" 2>/dev/null; }`;

/** 接着看一次部署的输出，直到结束，退出码就是部署的退出码。中转站重启、断线后也能用。 */
export function followScript(t: Target, id: string): string {
  return `f=${runFile(t)}
${ALIVE}
[ "$(cat "$f.id" 2>/dev/null)" = ${sh(id)} ] || { echo "服务器上没有这次部署的记录"; exit ${RUN_NOT_FOUND}; }
tail -n +1 -f "$f.log" & tail=$!
while [ ! -s "$f.code" ] && alive; do sleep 1; done
sleep 1
{ kill "$tail"; wait "$tail"; } 2>/dev/null
[ -s "$f.code" ] || { echo "部署进程已经不在，也没有留下结果（服务器重启过，或者超时被停掉）"; exit 1; }
exit "$(cat "$f.code")"`;
}

/**
 * 在后台启动，输出和退出码写到服务器上的文件，再用 followScript 跟进。
 * 直接往断开的连接里写，docker compose 之类会在切换到一半时退出。
 */
export function startScript(script: string, t: Target, id: string): string {
  return `f=${runFile(t)}
( umask 077; mkdir -p "$HOME/.ops-deploy" && : >> "$f.log" ) || { echo "不能在 $HOME 里写文件"; exit 1; }
${ALIVE}
if [ ! -s "$f.code" ] && alive; then echo "这个目录上一次的部署还在服务器上跑（进程 $(cat "$f.pid")），等它结束再试"; exit 98; fi
rm -f "$f.code"; : > "$f.log"; echo ${sh(id)} > "$f.id"; echo "$boot" > "$f.boot"
# 套两层，让它脱离当前 shell，结束后不会留下僵尸进程
( (
trap '' HUP
(
${script}
) > "$f.log" 2>&1 </dev/null
echo $? > "$f.tmp"; mv "$f.tmp" "$f.code"
) >/dev/null 2>&1 </dev/null & echo $! > "$f.pid" )
${followScript(t, id)}`;
}

/** 部署后最多等多少秒变健康 */
const HEALTH_SECONDS = 60;

/** 单次健康检查：定义 shell 函数 ops_probe。 */
const probeFunction = (t: Target) => `command -v curl >/dev/null 2>&1 || { echo "服务器上没有 curl，无法检查 health_url"; exit 96; }
ops_probe() { curl -fsS -o /dev/null --max-time 8 -- ${sh(t.health_url)} 2>&1; }`;

/** 部署后的健康检查：反复探测，连续两次通过才算健康（避免刚启动就崩溃的服务蒙混过关）。 */
export function healthCheckScript(t: Target, seconds = HEALTH_SECONDS): string {
  return `${probeFunction(t)}
deadline=$(( $(date +%s) + ${seconds} )); passed=0; msg=""
while :; do
  sleep 1
  if msg=$(ops_probe); then passed=$((passed + 1)); else passed=0; fi
  [ "$passed" -ge 2 ] && { echo "健康检查通过"; exit 0; }
  [ "$(date +%s)" -ge "$deadline" ] && break
done
echo "健康检查在 ${seconds} 秒内没有通过: $(printf %s "$msg" | tail -c 500)"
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
    if (t.health_url) lines.push(check('health', t.id, `${probeFunction(t)}\nops_probe`));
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
