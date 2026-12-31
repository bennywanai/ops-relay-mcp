# 纸鸢（ops-relay-mcp）

**离开电脑，照样写代码。**

**官网：<https://bennywanai.github.io/ops-relay-mcp/>**

在 Claude 等 AI 的云环境里写代码，提交到 GitHub，再让 AI 通过纸鸢部署到你自己的服务器、查日志、排查问题，不用守着自己的电脑。

纸鸢是一个自己部署的 MCP 中转站。服务器多，可以单独用一台来装；只有一台，也可以直接装在上面（需要 80 和 443 端口空闲，或者接到你现有的反向代理后面）。任何支持远程 MCP 的 AI 客户端（Claude、Codex、Gemini、Grok…）都能连接。

```
 Claude / Codex / Gemini / …            纸鸢（ops-relay-mcp）                    你的服务器们
┌──────────────────────────┐  HTTPS  ┌─────────────────────────────┐  SSH   ┌──────────────┐
│  "shop-api 线上报什么错？" │ ──────▶ │ 鉴权 → 权限 → 审计            │ ─────▶ │ web-1 … web-N │
│  "把 pay-bot 部署到最新"   │  /mcp   │ 清单：项目/服务器/GitHub 账号  │        └──────────────┘
└──────────────────────────┘         │ 加密保存 SSH 密钥、GitHub 令牌 │ ─────▶ GitHub API
                                     └─────────────────────────────┘
```

- **目标服务器零安装**：中转站用 SSH 连过去执行命令，支持跳板机。
- **凭据不经过 AI**：SSH 私钥和 GitHub 令牌只能在网页后台或中转站本机的命令行录入，AES‑256‑GCM 加密后存库；对话里只出现它们的名字。
- **在网页后台配好权限，AI 直接操作**：每个 AI 或每个人一个令牌，按项目勾选运行（查看、更新、重启）、文件（增删改查）、数据（增删改查）；改完立即生效，所有调用写审计日志。
- **两种接入方式**：能带请求头的客户端直接用 Bearer 令牌；只支持 OAuth 的客户端（claude.ai 网页/手机等）走内置的 OAuth 2.1 登录页。

## 工具一览

| 工具 | 作用 |
| --- | --- |
| `list_projects` / `get_project` / `list_servers` | 按关键字、标签搜索清单 |
| `get_logs` | 取日志，自动适配 compose / docker / pm2 / journald / 日志文件；支持服务器端 `grep`、`since` |
| `diagnose_project` | 出问题先用它：一次拿到自动发现的问题、运行状态、报错日志、最近部署、与 GitHub 最新提交和 CI 的对比 |
| `find_issues` | 全局巡检：并行检查所有项目和服务器，只列出有问题的（连不上、服务没跑、健康检查不过、磁盘/内存快满、上次部署失败） |
| `project_status` / `server_health` | 进程/容器状态、当前部署的提交；主机负载、内存、磁盘 |
| `github_commits` / `github_workflow_runs` | 用项目关联的 GitHub 账号查提交和 CI |
| `deploy` | 先返回执行计划，`confirm=true` 才执行；后台运行、多台滚动、失败即停；可配健康检查和失败自动回滚 |
| `rollback` | 按部署历史退回上一个版本，同样先看计划再 `confirm=true`；连续回滚会一步步往前退 |
| `get_deployment` / `list_deployments` | 部署进度、输出、历史（含前后提交） |
| `restart` | 重启服务，同样需要 `confirm=true` |
| `list_files` / `read_file` / `write_file` / `edit_file` / `delete_file` | 项目目录里文件的增删改查，单个文件最大 256 KB |
| `data_schema` / `query_data` / `insert_data` / `update_data` / `delete_data` | 项目数据库的增删改查，支持 PostgreSQL、MySQL / MariaDB、SQLite |
| `run_command` | 管理员在任意服务器执行任意命令；默认关闭，`ALLOW_RUN_COMMAND=true` 才出现 |
| `admin_*` | 管理员维护服务器/项目/部署目标、授权、查看审计日志 |

支持 MCP prompts 的客户端还会多出三个现成流程：`troubleshoot`（排查故障）、`safe_deploy`（稳妥部署）、`estate_check`（全局巡检）。

## 部署

需要一台有公网域名的机器（网页端客户端要求 HTTPS）。

```bash
git clone https://github.com/bennywanai/ops-relay-mcp.git relay && cd relay
./install.sh
```

脚本会问域名、要不要管理这台机器本身，然后自动完成剩下的事：生成主密钥和随机入口路径、启动容器、创建管理员，最后打印管理员令牌（只显示一次）和网页后台的地址。生成的 `.env` 里有 `MASTER_KEY`，丢了就无法解密已保存的凭据，请另外备份。

升级也是同一个脚本，已有的配置不会变：

```bash
git pull && ./install.sh
```

管理员令牌丢了就重发一个，旧的会失效，用它连接的 AI 也会断开：

```bash
docker compose exec app opsmcp init --reset
```

### 服务器上已经有网站

80 或 443 端口被占用时，脚本不会启动自带的 Caddy，而是让中转站只在本机的一个端口上等待，并打印一段配置。把它加到现有的 nginx、Caddy 或宝塔里就行，域名要开启 HTTPS。这个选择记在 `.env` 里（`CADDY=0` 和 `APP_PORT`），升级时不会再变。`ALLOWED_IPS` 只对自带的 Caddy 有效，用自己的反向代理时请在那里限制。

### 中转站和项目在同一台服务器上

中转站跑在容器里，碰不到外面的机器，所以管理本机也要走 SSH。第一次安装时选 `y`，或者以后运行：

```bash
./install.sh --local
```

脚本会生成一把专用密钥，加到当前用户的 `~/.ssh/authorized_keys`（限定只能从内网地址使用），主机指纹直接从本机文件核对。装完后在后台的服务器 `local` 里点“查找项目”，勾选就能添加。页面会给出建议的发布命令，核对后自己填到项目里。

- 中转站会以运行脚本的那个用户登录本机。用 root 运行，拿到中转站管理员令牌的人就等于拿到了这台机器的 root；想收紧，就换一个能用 Docker 的普通用户运行。
- SSH 端口识别错了：`SSH_PORT=2222 ./install.sh --local`。
- 撤销：在后台删掉服务器 `local`，再从 `authorized_keys` 里删掉以 `relay-local` 结尾的那行。

没有把 Docker 的控制接口或整个磁盘挂进容器，因为那样容器一旦被攻破，整台机器就直接失守，而且没有办法按用户收紧。

### 不用 Docker

`npm ci && npm run build`，然后 `MASTER_KEY=… PUBLIC_URL=… node dist/server.js`，前面自己放一个带 HTTPS 的反向代理。需要 Node 22.13 以上，抗量子的 SSH 需要 24.7 以上（Docker 镜像已满足）。默认只监听 `127.0.0.1`，反向代理在别的机器上时设 `HOST=0.0.0.0`，并用防火墙挡住 8787 端口。

## 添加服务器和项目

日常操作都可以在[网页后台](#网页后台)完成，不用碰命令行。中转站所在的机器用 `install.sh --local` 添加，下面第 1、2 步只用于其它服务器：

1. **服务器 → SSH 密钥**：生成一把新密钥，把页面给出的命令放到目标服务器上执行。也可以粘贴已有的私钥。
2. **服务器 → 添加服务器**：保存后页面会显示主机指纹，和服务器控制台里看到的核对一致，再点信任。没有核对就使用的话，第一次连接时会自动记住当时的指纹。
3. **项目 → GitHub 账号**：私有仓库，或者要看提交和 CI 时才需要。
4. **服务器 → 查找项目**：列出这台服务器上已有的 Docker Compose、Docker、pm2、systemd 项目和 git 目录，勾选后一次添加。也可以在**项目 → 添加项目**里手动填，再给它添加部署位置（哪台服务器、哪个目录、怎么运行），点“检查运行状态”确认填对了。
5. **接入与权限**：给 AI 勾选这个项目的权限。

私钥、口令、密码和 GitHub 令牌加密保存，之后不会再显示，也不会写进操作记录。

### 用命令行批量导入

服务器很多时，可以写一份清单一次导入。把私钥文件和清单放到 `./secrets/`（已只读挂载到容器的 `/secrets`），照着 [inventory.example.yaml](inventory.example.yaml) 写一份，然后：

```bash
docker compose exec app opsmcp import /secrets/inventory.yaml
```

清单按名字新增或更新，可以反复执行。GitHub 令牌通过 `.env` 里的环境变量传入（清单里只写变量名）。导入完成后私钥文件可以从 `./secrets/` 删掉。

服务器、项目、部署目标这些不含机密的信息，管理员也可以在对话里让 AI 用 `admin_upsert_*` 工具维护。

### 部署目标怎么配

| runtime | `service` 含义 | 默认日志 | 默认部署（git 更新之后） | 默认重启 |
| --- | --- | --- | --- | --- |
| `compose` | 服务名（可省略） | `docker compose logs` | `docker compose up -d --build` | `docker compose restart` |
| `docker` | 容器名 | `docker logs` | 必须配 `deploy_command` | `docker restart` |
| `pm2` | 进程名 | `pm2 logs` | `pm2 reload` | `pm2 restart` |
| `systemd` | 单元名 | `journalctl -u` | `sudo -n systemctl restart` | 同左 |
| `file` | — | `tail` `log_path` | 必须配 `deploy_command` | 必须配 `restart_command` |
| `custom` | — | 必须配 `log_command` | 必须配 `deploy_command` | 必须配 `restart_command` |

目标服务器没有 bash 时会改用 sh（如 Alpine），没有 `docker compose` 时会改用老版 `docker-compose`，root 登录且没装 sudo 时会直接执行。自定义命令读不到标准输入，需要确认的命令请加 `-y` 之类的参数。

任何一项都可以用 `log_command` / `deploy_command` / `restart_command` / `status_command` 覆盖。

部署流程：进入 `workdir` → 如果是 git 仓库就 `fetch`，切到目标分支并 **只允许快进**（服务器上有分叉的本地提交会直接失败，不会被覆盖）；目标是标签或提交哈希时 detach 到该版本 → 执行 `deploy_command` 或上表默认命令。项目关联了 GitHub 账号时，令牌只在更新代码这一步通过环境变量提供给 git（仅对 `https://github.com` 远端生效），不落盘，`deploy_command` 读不到。`deploy_command` 里可以用 `$DEPLOY_PROJECT`、`$DEPLOY_ENV`、`$DEPLOY_REF`。

### 健康检查与自动回滚

命令执行成功不等于服务真的起来了。给部署目标加上检查，部署后中转站会在那台服务器上反复探测，连续两次通过才算成功：

```yaml
health_url: http://127.0.0.1:3000/health   # 需要服务器上有 curl；2xx/3xx 算健康
# health_command: ./scripts/check.sh       # 或者用命令，退出码 0 算健康
health_timeout: 60                         # 最多等多少秒，5 到 600，默认 60
auto_rollback: true                        # 默认关闭
```

`auto_rollback` 打开后，部署命令或健康检查失败时，会把**失败的那台**退回部署前的提交并重新执行部署命令。滚动部署中已经成功的其它服务器不会跟着退，需要的话再用 `rollback`。SSH 中断时不会自动回滚，因为远端命令可能还在跑。回滚只针对代码，**不会撤销数据库迁移**。

### 部署结果通知

在 `.env` 里填 `NOTIFY_WEBHOOK_URL`，部署和回滚结束后会发一条消息。飞书、钉钉、企业微信、Slack、Discord、Telegram 按域名自动识别格式，其它地址会收到 JSON。Telegram 的写法是 `https://api.telegram.org/bot<令牌>/sendMessage?chat_id=<会话ID>`；钉钉机器人的安全设置请选“自定义关键词”，填 `部署` 和 `回滚`。只想收失败消息就设 `NOTIFY_ON=failure`。

## 网页后台

查看后台地址，用管理员令牌登录：

```bash
docker compose exec app opsmcp admin-url
```

后台没有固定路径，默认路径由 `MASTER_KEY` 派生，外人猜不到；也可以用 `ADMIN_PATH` 自己指定。没登录时只显示一个不带产品名的登录页。

1. 在“接入与权限”里给 AI 新建一个接入，勾选权限并保存，把令牌填到 AI 客户端。**不要把管理员令牌交给 AI**，管理员不受权限限制。
2. 需要读写数据库的项目，在“数据库连接”里填一条打开数据库客户端的命令。
3. “操作记录”里能看到每个接入做过什么。

| 分组 | 权限点 |
| --- | --- |
| 运行 | `view` 查看日志和状态、`deploy` 部署和回滚、`restart` 重启 |
| 文件 | `file_read` 查、`file_create` 增、`file_update` 改、`file_delete` 删 |
| 数据 | `data_read` 查、`data_create` 增、`data_update` 改、`data_delete` 删 |

新接入默认什么都看不到。同一个项目被多条授权匹配时，权限取并集。从旧版本升级时，`read` 变成 `view`，`deploy` 变成 `view,deploy,restart`，不会多出文件和数据权限。

命令行也能做同样的事：

```bash
docker compose exec app opsmcp user add alice
```

```bash
docker compose exec app opsmcp grant alice 'shop-*' view,deploy,data_read
```

`opsmcp user disable alice` 会让他的全部令牌（包括 OAuth 登录产生的）立即失效；吊销某个令牌时，用它登录得到的会话也一起失效。完整命令见 `opsmcp --help`。

### 文件操作的范围

只能碰部署目标的 `workdir` 里面的文件，`.git` 和指向目录外的符号链接都会被拒绝。代码改动请提交到 GitHub 再 `deploy`；直接改服务器上被 git 跟踪的文件，会让下次部署冲突。

能改文件就等于能改变这个程序的行为，包括下次部署时执行什么，所以文件的“增”和“改”只给信得过的接入。

### 数据库怎么接

中转站在服务器的 `workdir` 里执行 `db_command`，把语句从 stdin 交给数据库客户端，数据库不需要对外开放端口，密码也留在服务器上。最后一条命令必须是数据库客户端：

| 数据库 | `db_command` 例子 |
| --- | --- |
| PostgreSQL | `docker compose exec -T db psql -U app app` 或 `set -a; . ./.env; psql "$DATABASE_URL"` |
| MySQL / MariaDB | `docker compose exec -T db sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" app "$@"' --` |
| SQLite | `sqlite3 data/app.db`（3.33 以上） |

工具只接受表名、条件这样的结构化参数，不接受 SQL 原文，所以“只能查”的接入没有办法改数据，代价是不能联表。修改和删除必须带条件，影响行数超过 `max_rows`（默认 100）时不会生效；MySQL 的 MyISAM 表不支持事务，中途出错无法撤销。系统表一律不能访问。数据库账号本身也建议只给需要的权限。

## 连接客户端

MCP 地址是 `PUBLIC_URL` 后面加 `/mcp`，例如 `https://blue.example.com/3f9c…/mcp`（Streamable HTTP）。

**Claude Code**

```bash
claude mcp add --transport http ops https://blue.example.com/随机路径/mcp --header "Authorization: Bearer ops_你的令牌"
```

**claude.ai 网页 / 手机 / 桌面版**：设置 → Connectors → 添加自定义连接器，填 MCP 地址。浏览器会跳到中转站的授权页，粘贴你的个人令牌即可。令牌只用于这次登录，客户端拿到的是 1 小时有效、可自动续期的 OAuth 令牌。

**其它客户端（Codex、Gemini CLI、Grok 等）**：凡是支持远程 MCP（Streamable HTTP）的都能接。支持自定义请求头的，加 `Authorization: Bearer ops_…`；只支持 OAuth 的，填地址后会自动发现并走上面的授权页（支持动态客户端注册和 PKCE）。具体配置文件写法以各客户端文档为准。

## 防扫描

FOFA、Shodan、ZoomEye 这类网络测绘平台会不停扫描全网，按页面标题、响应头、固定路径给服务分类。按上面的步骤部署后：

- 直接扫 IP：拿不到证书，也看不到域名；80 端口只在申请证书时临时使用。
- 扫域名：除了随机路径，任何地址都返回空的 404，没有产品名、`Server` 等响应头或错误详情。`/mcp`、授权页、OAuth 元数据和 `/healthz` 都在随机路径下面。

**随机路径只是让人找不到，不能代替令牌。** 它会出现在 AI 客户端的配置里，泄露后换一段新的、重启并重新连接客户端即可。域名本身藏不住，因为 HTTPS 证书会登记在公开的证书日志里，所以要起一个看不出用途的名字。

想再收紧，可以在 `.env` 里用 `ALLOWED_IPS` 限制来源 IP，其它来源会被直接断开。Claude 连接器目前从 `160.79.104.0/21` 和 `153.61.208.0/20` 发起请求（以 [Anthropic 官方列表](https://platform.claude.com/docs/en/api/ip-addresses) 为准）；另外要加上你打开授权页和网页后台时用的 IP，以及直接连接中转站的其它客户端的 IP。前面有 CDN 时不要用这一项，因为看到的都是 CDN 的 IP。

已经部署过的：给 `PUBLIC_URL` 加上随机路径后，所有客户端要用新地址重新连接一次。不加也能照常使用，但会被识别出来。

## 抗量子加密

防的是“现在录下流量，等以后有了量子计算机再解密”。用的是标准的混合密钥交换（ML-KEM-768 + X25519），两种算法都被攻破才会失守。

| 链路 | 怎么做 | 对方不支持时 |
| --- | --- | --- |
| AI 客户端 → 中转站（HTTPS） | Caddy 2.10 以上默认启用 `X25519MLKEM768` | 自动退回 X25519，照常加密但不抗量子 |
| 中转站 → 服务器（SSH） | 优先用 `mlkem768x25519-sha256`，服务器需要 OpenSSH 9.9 以上 | 同上；设 `SSH_REQUIRE_PQ=true` 则拒绝连接 |
| 数据库里的凭据 | AES‑256‑GCM，本来就被认为能抵御量子攻击 | — |

`server_health` 会显示与那台服务器的 SSH 是否抗量子。证书和 SSH 主机密钥的**签名**还是传统算法，目前主流客户端和 OpenSSH 都还不支持抗量子签名；它们只有在量子计算机真正出现之后才可能被伪造，已经录下的流量不受影响。

## 安全须知

- 这台机器握有全部服务器的 SSH 权限，请当作最高敏感等级对待：限制登录人员、及时打补丁、备份 `ops-data` 卷和 `MASTER_KEY`（两者要分开存放）。
- 建议给中转站单独生成一把 SSH 密钥，在目标服务器上用专门的部署用户，只给必要的 sudo（如 `systemctl restart 某服务`），不要直接用 root。
- GitHub 令牌建议用 fine‑grained PAT，只授予需要的仓库的 Contents 只读和 Actions 只读。
- 首次连接某台服务器时会记录它的主机指纹，之后指纹变化会拒绝连接；服务器重装后，管理员在网页后台点“重新核对指纹”。
- 能登录网页后台就等于能控制全部服务器，管理员令牌要像 root 密码一样保管，只在 HTTPS 下使用后台。
- 文件和数据的增删改在有权限时直接执行，没有二次确认，删除后无法恢复。请先做好数据库备份，按需要勾选。
- `deploy` 和 `restart` 需要显式 `confirm=true`，但最终是否执行取决于 AI 客户端和使用者；给成员授权 `deploy` 前请想清楚。
- 日志和命令输出返回给 AI 之前，会把常见格式的密码、令牌、私钥、连接串打码（`REDACT_OUTPUT=false` 可关闭）。这是按格式匹配的兜底，不保证识别所有写法；数据库里存的部署输出是原文。
- `run_command` 等于把所有服务器的 shell 交给管理员的 AI 会话，默认关闭。

## 开发

```bash
npm test
```

PostgreSQL 和 MySQL 的测试需要用环境变量给出连接一个空库的命令，例如 `TEST_POSTGRES='psql app' TEST_MYSQL='mysql app' npm test`，不设置就跳过；SQLite 的测试需要本机有 `sqlite3`。

测试会在本机起一个假的 SSH 服务器和 HTTP 服务，走真实的 MCP 客户端把取日志、权限、部署/回滚、OAuth 全流程跑一遍。

官网文案在 `site/i18n/`，产品名和语言列表在 `site/config.json`。修改后运行 `npm run site`，会重新生成 `docs/` 里的各语言页面。

```
src/
  app.ts          HTTP 入口：OAuth 路由、Bearer 校验、/mcp
  tools.ts        全部 MCP 工具与权限检查
  permissions.ts  权限点定义
  admin.ts        网页后台的接口；页面在 admin-page.ts
  files.ts        项目文件操作的脚本
  data.ts         数据库语句生成与结果解析
  runtime.ts      各种 runtime 的日志/状态/部署命令生成（含 shell 转义）
  ssh.ts          SSH 连接池、跳板机、主机指纹校验
  deployments.ts  后台部署任务、健康检查、自动回滚
  notify.ts       部署结果通知
  redact.ts       输出打码
  prompts.ts      MCP prompts
  github.ts       GitHub API
  oauth.ts        内置 OAuth 2.1 授权服务器
  store.ts        SQLite 存储（清单、用户、令牌、审计）
  crypto.ts       凭据加密、令牌哈希
  cli.ts          opsmcp 管理命令
```

## 许可证

[MIT](LICENSE)
