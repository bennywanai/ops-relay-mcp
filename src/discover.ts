import os from 'node:os';
import type { Runtime } from './store.js';

/**
 * 找出一台服务器上已有的项目，只读。每行：来源、名字、目录、服务名、容器 ID、git 远端、git 分支。
 * pm2 的完整输出里有环境变量，所以在服务器上就只挑出名字和目录。
 */
export const DISCOVER_SCRIPT = `
emit() {
  url=""; branch=""
  if [ -n "$3" ] && [ -f "$3/.git/HEAD" ]; then
    url=$(git config --file "$3/.git/config" --get remote.origin.url 2>/dev/null)
    branch=$(sed -n 's#^ref: refs/heads/##p' "$3/.git/HEAD" 2>/dev/null)
  fi
  printf '::found|%s|%s|%s|%s|%s|%s|%s\\n' "$1" "$2" "$3" "$4" "$5" "$url" "$branch"
}
if command -v docker >/dev/null 2>&1; then
  if list=$(docker ps -a --no-trunc --format '{{.ID}}|{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.project.working_dir"}}|{{.Names}}' 2>/dev/null); then
    printf '%s\\n' "$list" | while IFS='|' read -r id project dir name; do
      [ -n "$id" ] || continue
      if [ -n "$project" ]; then emit compose "$project" "$dir" "" "$id"; else emit docker "$name" "" "$name" "$id"; fi
    done
  else echo "::note|登录用户没有使用 Docker 的权限，看不到容器"; fi
fi
if [ -S "$HOME/.pm2/rpc.sock" ] && command -v pm2 >/dev/null 2>&1; then
  pm2 jlist 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const i=s.indexOf("[{");if(i>=0)for(const p of JSON.parse(s.slice(i)))console.log(p.name+"|"+p.pm2_env.pm_cwd)})' | sort -u |
    while IFS='|' read -r name dir; do emit pm2 "$name" "$dir" "$name" ""; done
fi
if [ -d /run/systemd/system ]; then
  for f in /etc/systemd/system/*.service; do
    unit=\${f##*/}; unit=\${unit%.service}
    case "$unit" in *@|snap.*|pm2-*|docker*|containerd*) continue ;; esac
    [ -f "$f" ] && [ ! -L "$f" ] && systemctl is-active --quiet "$unit" || continue
    dir=$(systemctl show -p WorkingDirectory "$unit" | sed 's/^WorkingDirectory=!*//')
    case "$dir" in /?*) emit systemd "$unit" "$dir" "$unit" "" ;; esac
  done
fi
find /srv /opt /var/www /home /root "$HOME" -maxdepth 4 -name .git -type d 2>/dev/null | grep -v '/\\.[^/]*/' | sort -u | head -n 100 | while read -r g; do
  dir=\${g%/.git}; kind=custom
  for c in compose.yaml compose.yml docker-compose.yaml docker-compose.yml; do [ -f "$dir/$c" ] && kind=compose; done
  emit "$kind" "\${dir##*/}" "$dir" "" ""
done
true`;

export interface Found {
  runtime: Runtime;
  name: string;
  workdir: string;
  service: string;
  /** owner/name；不是 GitHub 仓库则为空 */
  repo: string;
  branch: string;
}

/** self 是中转站自己的容器 ID（容器里的主机名），它所在的项目不列出来：让它部署自己会中途断掉。 */
export function parseDiscover(output: string, self = os.hostname()): { found: Found[]; notes: string[] } {
  const rows = [...output.matchAll(/^::found\|(.*)$/gm)].map((m) => m[1].split('|')).filter((r) => r.length === 7);
  const isSelf = (id: string) => /^[0-9a-f]{12}$/.test(self) && id.startsWith(self);
  const own = rows.find((r) => isSelf(r[4]));
  const found: Found[] = [];
  const seen = new Set<string>();
  for (const [runtime, rawName, workdir, service, id, url, branch] of rows) {
    if (isSelf(id) || (own && own[0] === 'compose' && ((runtime === 'compose' && rawName === own[1]) || workdir === own[2]))) continue;
    // 同一个目录只留最先找到的（正在运行的排在前面）；一个目录里可以有多个 pm2 进程或服务
    const key = runtime === 'compose' || runtime === 'custom' ? workdir || rawName : `${runtime}:${service}`;
    if (seen.has(key) || ((runtime === 'compose' || runtime === 'custom') && seen.has(`dir:${workdir}`))) continue;
    seen.add(key);
    if (workdir) seen.add(`dir:${workdir}`);
    // 远端地址里可能带令牌，只取仓库名
    const repo = /github\.com[:/]+([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url)?.[1] ?? '';
    found.push({ runtime: runtime as Runtime, name: rawName.replace(/[^\w.-]+/g, '-').slice(0, 64) || 'app', workdir, service, repo, branch });
  }
  return { found, notes: [...output.matchAll(/^::note\|(.*)$/gm)].map((m) => m[1]) };
}
