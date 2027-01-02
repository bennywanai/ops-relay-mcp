#!/bin/sh
# 安装或升级中转站，可以反复运行，已有的配置不会被覆盖。
#   ./install.sh            安装；升级时先 git pull 再运行
#   ./install.sh --local    同时让中转站管理这台机器本身（第一次安装时会询问，不用加）
# 识别错了可以指定：SSH_PORT=2222 ./install.sh --local
set -eu
cd "$(dirname "$0")"

die() { echo "错误: $*" >&2; exit 1; }
random() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }
ask() { # ask 提示：在终端里才问，否则返回空
  answer=""
  if [ -t 0 ]; then printf '%s' "$1" >&2; read -r answer || true; fi
}

local=no
case "${1:-}" in
  "") ;;
  --local) local=yes ;;
  *) die "未知参数 $1，只支持 --local" ;;
esac

command -v docker >/dev/null 2>&1 || die "没有安装 Docker，见 https://docs.docker.com/engine/install/"
docker info >/dev/null 2>&1 || die "当前用户不能使用 Docker，请用 sudo 运行，或确认 Docker 已启动"
if docker compose version >/dev/null 2>&1; then compose() { docker compose "$@"; }
elif command -v docker-compose >/dev/null 2>&1; then compose() { docker-compose "$@"; }
else die "没有 docker compose，见 https://docs.docker.com/compose/install/"; fi
opsmcp() { compose exec -T app opsmcp "$@"; }

if [ ! -f .env ]; then
  domain=${DOMAIN:-}
  if [ -z "$domain" ]; then ask "域名（先解析到这台机器，用看不出用途的名字，例如 blue.example.com）: "; domain=$answer; fi
  echo "$domain" | grep -Eq '^[A-Za-z0-9.-]+\.[A-Za-z0-9-]+$' || die "域名格式不对，也可以这样指定: DOMAIN=blue.example.com ./install.sh"
  (umask 077; sed -e "s|^DOMAIN=.*|DOMAIN=$domain|" -e "s|^PUBLIC_URL=.*|PUBLIC_URL=https://$domain/$(random 16)|" -e "s|^MASTER_KEY=.*|MASTER_KEY=$(random 32)|" .env.example > .env.new && mv .env.new .env)
  echo "已生成 .env。里面的 MASTER_KEY 丢了就无法解密已保存的凭据，请另外备份一份。"
  if [ "$local" = no ]; then
    ask "让中转站也管理这台机器上的项目吗？会允许它用 SSH 以 $(id -un) 用户登录本机 [y/N] "
    case "$answer" in [Yy]*) local=yes ;; esac
  fi
fi

# 80 和 443 只能由一个程序使用。已经有网站时不启动自带的 Caddy（.env 里记为 CADDY=0），由现有的网站程序转发过来
listening() { # listening 端口：有程序在监听就成功
  cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk -v p=":$(printf %04X "$1")" '$4 == "0A" && substr($2, length($2) - 4) == p { f = 1 } END { exit !f }'
}
container() { # container 服务名：正在运行就打印容器 ID
  id=$(compose ps -q "$1" 2>/dev/null) || id=""
  if [ -n "$id" ] && [ "$(docker inspect -f '{{.State.Running}}' "$id" 2>/dev/null)" = true ]; then echo "$id"; fi
}
use_existing_proxy() { # 记住选择。中转站已经有固定端口的话就不再另开
  [ -z "$(tail -c 1 .env)" ] || echo >> .env
  echo "CADDY=0" >> .env
  if [ -n "$1" ] && [ -n "$(docker port "$1" 8787 2>/dev/null)" ]; then return; fi
  port=8787
  while listening "$port"; do port=$((port + 1)); done
  echo "APP_PORT=$port" >> .env
  proxy_port=$port
}
proxy_port=""
if ! grep -q '^CADDY=' .env && [ -z "$(container caddy)" ]; then
  app=$(container app)
  # 中转站在运行而自带的 Caddy 没有，说明前面已经有别的反向代理
  if [ -n "$app" ] || listening 80 || listening 443; then use_existing_proxy "$app"; fi
fi

echo "正在构建和启动，第一次要几分钟…"
# 先取最新的 Node 和 Caddy 镜像，安全补丁才装得上；取不到就用本机已有的
compose build --pull || compose build || die "构建失败，原因见上面"
if ! grep -q '^CADDY=0' .env; then compose pull caddy || true; fi
compose up -d || die "启动失败，原因见上面。如果是 80 或 443 端口被占用，在 .env 里加上 CADDY=0 和 APP_PORT=8787 再运行"
# 等服务起来再运行管理命令，避免两边同时升级数据库
i=0
until compose exec -T app node -e 'fetch("http://127.0.0.1:"+(process.env.PORT||8787)).then(()=>process.exit(0),()=>process.exit(1))' >/dev/null 2>&1; do
  i=$((i + 1)); [ "$i" -lt 30 ] || die "中转站没有启动成功，用 docker compose logs app 看原因"
  sleep 1
done

add_local() {
  ls /etc/ssh/ssh_host_*_key.pub >/dev/null 2>&1 || die "这台机器没有 SSH 服务，请先安装 openssh-server"
  # SSH 端口：实际配置 > 当前登录用的端口 > 22
  port=${SSH_PORT:-$( (sshd -T || /usr/sbin/sshd -T) 2>/dev/null | awk '$1 == "port" { print $2; exit }')}
  [ -n "$port" ] || port=${SSH_CONNECTION:-}
  port=${port##* }
  port=${port:-22}
  key=$(cat /etc/ssh/ssh_host_*_key.pub | opsmcp local key) || exit 1
  home=$(getent passwd "$(id -un)" 2>/dev/null | cut -d: -f6)
  keys=${home:-$HOME}/.ssh/authorized_keys
  if ! grep -qF "$key" "$keys" 2>/dev/null; then
    umask 077
    mkdir -p "${keys%/*}" || exit 1
    # 原文件末尾没有换行时先补上，免得接在别人的密钥后面
    if [ -s "$keys" ] && [ -n "$(tail -c 1 "$keys")" ]; then echo >> "$keys"; fi
    # 只允许从内网地址（Docker 网络）使用这把密钥
    echo "from=\"10.0.0.0/8,172.16.0.0/12,192.168.0.0/16\" $key relay-local" >> "$keys" || exit 1
  fi
  # 指纹直接取自本机文件，不经过网络，所以不用人工核对
  cat /etc/ssh/ssh_host_*_key.pub | opsmcp local add --user "$(id -un)" --port "$port"
}
if [ "$local" = yes ]; then
  (add_local) || echo "本机没有添加成功，解决后重新运行 ./install.sh --local 即可，其它功能不受影响。" >&2
fi

opsmcp init --if-needed
echo
# 通过中转站升级自己时，输出会进部署记录，不能带上后台地址
if [ -t 1 ]; then echo "网页后台: $(opsmcp admin-url)"; else echo "查看网页后台的地址: docker compose exec app opsmcp admin-url"; fi
if [ -n "$proxy_port" ]; then
  domain=$(sed -n 's/^DOMAIN=//p' .env)
  cat <<END

80 或 443 端口已经有别的程序在用，所以没有启动自带的 Caddy，中转站只在本机的 $proxy_port 端口上。
请在现有的网站程序里给 $domain 建一个站点，开启 HTTPS，把整个站点转发过来（已经接好的不用改）:

  nginx，或宝塔的站点配置文件:
    location / {
        proxy_pass http://127.0.0.1:$proxy_port;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_buffering off;
        proxy_read_timeout 1h;
    }

  Caddy:
    $domain {
        reverse_proxy 127.0.0.1:$proxy_port
    }
END
fi
