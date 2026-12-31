#!/bin/sh
# 安装或升级中转站，并把这台机器自动加进去。可以反复运行，已有的配置不会被覆盖。
#   ./install.sh                安装；升级时先 git pull 再运行
#   ./install.sh --no-local     不添加这台机器（中转站专用服务器）
# 识别错了可以指定：SSH_PORT=2222 ./install.sh
set -eu
cd "$(dirname "$0")"

die() { echo "错误: $*" >&2; exit 1; }
random() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }
ask() { # ask 提示：在终端里才问，否则返回空
  answer=""
  if [ -t 0 ]; then printf '%s' "$1" >&2; read -r answer || true; fi
}

local=ask
case "${1:-}" in
  "") ;;
  --no-local) local=no ;;
  *) die "未知参数 $1，只支持 --no-local" ;;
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
fi

echo "正在构建和启动，第一次要几分钟…"
compose up -d --build
# 等服务起来再运行管理命令，避免两边同时升级数据库
i=0
until compose exec -T app node -e 'fetch("http://127.0.0.1:"+(process.env.PORT||8787)).then(()=>process.exit(0),()=>process.exit(1))' >/dev/null 2>&1; do
  i=$((i + 1)); [ "$i" -lt 30 ] || die "中转站没有启动成功，用 docker compose logs app 看原因"
  sleep 1
done

if [ "$local" = ask ] && ! opsmcp local exists >/dev/null 2>&1; then
  ask "让中转站也管理这台机器上的项目吗？会以 $(id -un) 用户授权一把新的 SSH 密钥 [Y/n] "
  case "$answer" in [Nn]*) local=no ;; esac
fi

add_local() {
  ls /etc/ssh/ssh_host_*_key.pub >/dev/null 2>&1 || die "这台机器没有 SSH 服务，请先安装 openssh-server"
  # SSH 端口：实际配置 > 当前登录用的端口 > 22
  port=${SSH_PORT:-$( (sshd -T || /usr/sbin/sshd -T) 2>/dev/null | awk '$1 == "port" { print $2; exit }')}
  [ -n "$port" ] || port=${SSH_CONNECTION:-}
  port=${port##* }
  port=${port:-22}
  key=$(opsmcp local key) || exit 1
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
if [ "$local" != no ]; then
  (add_local) || echo "本机没有添加成功，解决后重新运行 ./install.sh 即可，其它功能不受影响。" >&2
fi

opsmcp init --if-needed
echo
echo "网页后台: $(opsmcp admin-url)"
