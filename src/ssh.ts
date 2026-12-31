import * as crypto from 'node:crypto';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import ssh2, { Client, type ConnectConfig } from 'ssh2';
import type { Server, Store } from './store.js';

export interface ExecResult {
  /** 远端退出码；连接中断等情况下为 null */
  code: number | null;
  /** stdout 与 stderr 按到达顺序合并 */
  output: string;
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
}

export interface ExecOptions {
  timeoutSec?: number;
  /** 只保留输出的最后这么多字符 */
  maxChars?: number;
  onData?: (chunk: string) => void;
}

interface Conn {
  client: Client;
  parent?: Conn;
  broken: boolean;
}

/**
 * 每条远端脚本前都会加上，抹平各种服务器的差异：
 * - 补全 PATH，并加载 nvm（pm2/node 常装在 nvm 里，非交互 shell 默认找不到）
 * - root 登录但没装 sudo 的精简系统：sudo -n 直接执行
 * - 只有老版 docker-compose 的机器：docker compose 转给它（它的 logs 不支持 --since）
 */
const PREAMBLE = `export PATH="$PATH:/usr/local/bin:/usr/local/sbin:/usr/sbin:/sbin:/snap/bin:/opt/homebrew/bin:$HOME/.local/bin:$HOME/bin"
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1
if [ "$(id -u)" = 0 ] && ! command -v sudo >/dev/null 2>&1; then
  sudo() { if [ "$1" = -n ]; then shift; fi; "$@"; }
fi
if command -v docker-compose >/dev/null 2>&1 && ! docker compose version >/dev/null 2>&1 </dev/null; then
  OPS_COMPOSE_V1=1
  docker() { if [ "$1" = compose ]; then shift; docker-compose "$@"; else command docker "$@"; fi; }
fi
`;

/**
 * 启动远端脚本的命令。外面包一层 sh -c，登录 shell 是 fish、csh 也能用；没有 bash 就用 sh。
 * timeout 先试跑一次：老版 busybox 不支持 -k，macOS 没有这个命令。
 */
const launcher = (timeoutSec: number) =>
  `exec sh -c 's=$(command -v bash || echo sh); for k in "-k 5" ""; do timeout $k 5 true >/dev/null 2>&1 && exec timeout $k ${timeoutSec} "$s" -s; done; exec "$s" -s'`;

/** 抗量子的 SSH 密钥交换（ML-KEM-768 + X25519 混合）。Node 支持时 ssh2 默认优先用它，服务器要 OpenSSH 9.9 以上。 */
const PQ_KEX = 'mlkem768x25519-sha256';
export const PQ_SUPPORTED = 'encapsulate' in crypto;

/** 和 ssh-keygen -l 显示的格式一样 */
export const fingerprintOf = (key: Buffer): string => 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');

/** 生成一把新的 ed25519 私钥。 */
export const newSshKey = (): string => ssh2.utils.generateKeyPairSync('ed25519').private;

/** 校验私钥并算出公钥。格式不对、口令不对都会报错。 */
export function publicKeyOf(privateKey: string, passphrase?: string): string {
  const parsed = ssh2.utils.parseKey(privateKey, passphrase);
  if (parsed instanceof Error) throw new Error(/passphrase/i.test(parsed.message) ? '这把私钥有口令，口令没填或不对' : '看不懂这把私钥，请粘贴完整的私钥内容');
  const key = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!key.isPrivateKey()) throw new Error('这是公钥，请粘贴私钥');
  return `${key.type} ${key.getPublicSSH().toString('base64')}`;
}

export class SshPool {
  /** 每台服务器最近一次连接协商到的密钥交换算法 */
  private kex = new Map<number, string>();
  private idle = new Map<string, { conn: Conn; timer: NodeJS.Timeout; drop: () => void }[]>();

  constructor(
    private readonly store: Store,
    private readonly opts: { idleMs?: number; requirePq?: boolean } = {},
  ) {
    if (opts.requirePq && !PQ_SUPPORTED) throw new Error(`SSH_REQUIRE_PQ=true 需要 Node 24.7 以上，当前是 ${process.version}`);
  }

  /** 说明与这台服务器的 SSH 加密是否抗量子；还没连过则返回 undefined */
  kexInfo(serverId: number): string | undefined {
    const kex = this.kex.get(serverId);
    return kex && `SSH 密钥交换: ${kex}（${kex === PQ_KEX ? '抗量子' : `不抗量子，需要${PQ_SUPPORTED ? '服务器升级到 OpenSSH 9.9 以上' : '中转站改用 Node 24.7 以上'}`}）`;
  }

  /**
   * 在服务器上执行一段脚本（有 bash 用 bash，否则 sh）。脚本走 stdin 传输，不会出现在远端进程参数里。
   * 整段包在 { } 里：shell 读完全部内容才开始执行，里面的命令读不到、也吃不掉后面的脚本。
   */
  async exec(server: Server, script: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const started = Date.now();
    const timeoutSec = opts.timeoutSec ?? 60;
    const maxChars = opts.maxChars ?? 200_000;
    const key = `${server.id}:${server.updated_at}`;
    const conn = this.takeIdle(key) ?? (await this.connect(server, 0));

    return new Promise<ExecResult>((resolve, reject) => {
      let output = '';
      let truncated = false;
      let timedOut = false;
      let settled = false;

      const finish = (code: number | null, err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        conn.client.removeListener('error', onConnError);
        if (conn.broken) this.close(conn);
        else this.putIdle(key, conn);
        if (err) return reject(err);
        if (output.length > maxChars) {
          output = output.slice(-maxChars);
          truncated = true;
        }
        const durationMs = Date.now() - started;
        // busybox 的 timeout 超时后返回的不是 124，所以也看实际用时
        timedOut ||= code === 124 || (code !== 0 && durationMs >= timeoutSec * 1000);
        resolve({ code, output, truncated, timedOut, durationMs });
      };
      const onConnError = (e: Error) => {
        conn.broken = true;
        finish(null, new Error(`与 ${server.name} 的 SSH 连接中断: ${e.message}`));
      };
      const append = (s: string) => {
        if (!s || settled) return;
        output += s;
        if (output.length > maxChars * 2) {
          output = output.slice(-maxChars);
          truncated = true;
        }
        opts.onData?.(s);
      };
      // 兜底：远端没有 timeout 命令或卡死时，本地强制断开
      const timer = setTimeout(() => {
        timedOut = true;
        conn.broken = true;
        finish(null);
        conn.client.destroy();
      }, (timeoutSec + 15) * 1000);

      conn.client.once('error', onConnError);
      conn.client.exec(launcher(timeoutSec), (err, stream) => {
        if (err) {
          conn.broken = true;
          return finish(null, new Error(`在 ${server.name} 上启动命令失败: ${err.message}`));
        }
        const out = new StringDecoder('utf8');
        const errd = new StringDecoder('utf8');
        stream.on('data', (d: Buffer) => append(out.write(d)));
        stream.stderr.on('data', (d: Buffer) => append(errd.write(d)));
        stream.on('close', (code?: number | null, signal?: string) => {
          append(out.end() + errd.end());
          if (typeof code === 'number') return finish(code);
          // 既没有退出码也没有信号，说明连接断了，不能当成“没有输出”
          if (!signal) return onConnError(new Error('连接已关闭'));
          conn.broken = true;
          finish(null);
        });
        stream.end(`${PREAMBLE}{ :\n${script}\n} </dev/null\n`);
      });
    });
  }

  closeAll() {
    for (const list of this.idle.values()) {
      for (const { conn, timer } of list) {
        clearTimeout(timer);
        this.close(conn);
      }
    }
    this.idle.clear();
  }

  private takeIdle(key: string): Conn | undefined {
    const entry = this.idle.get(key)?.pop();
    if (!entry) return undefined;
    clearTimeout(entry.timer);
    entry.conn.client.removeListener('error', entry.drop);
    entry.conn.client.removeListener('close', entry.drop);
    return entry.conn;
  }

  private putIdle(key: string, conn: Conn) {
    const list = this.idle.get(key) ?? [];
    this.idle.set(key, list);
    const remove = () => {
      const i = list.indexOf(entry);
      if (i >= 0) list.splice(i, 1);
      if (list.length === 0) this.idle.delete(key);
    };
    const entry = {
      conn,
      timer: setTimeout(() => {
        remove();
        this.close(conn);
      }, this.opts.idleMs ?? 60_000),
      // 空闲期间连接断了就直接丢弃，跳板机的连接也要一起关，否则会一直留着
      drop: () => {
        clearTimeout(entry.timer);
        remove();
        this.close(conn);
      },
    };
    entry.timer.unref();
    conn.client.once('error', entry.drop);
    conn.client.once('close', entry.drop);
    list.push(entry);
  }

  private close(conn: Conn) {
    conn.client.end();
    if (conn.parent) this.close(conn.parent);
  }

  /** 只取主机公钥的指纹，不登录，给管理员核对用。 */
  async hostKey(server: Server): Promise<{ type: string; fingerprint: string }> {
    let found: { type: string; fingerprint: string } | undefined;
    try {
      this.close(await this.connect(server, 0, (k) => (found = k)));
    } catch (e) {
      if (!found) throw e;
    }
    return found!;
  }

  /** 传了 probe 就只上报主机指纹，然后断开，不会把凭据发给对方。 */
  private async connect(server: Server, depth: number, probe?: (k: { type: string; fingerprint: string }) => void): Promise<Conn> {
    if (depth > 3) throw new Error('跳板机层级过深（最多 3 层）');
    const cfg: ConnectConfig = {
      host: server.host,
      port: server.port,
      username: server.username,
      readyTimeout: 20_000,
      keepaliveInterval: 20_000,
    };
    if (this.opts.requirePq) cfg.algorithms = { kex: [PQ_KEX as any] };
    if (server.ssh_key_id !== null) {
      const key = this.store.sshKeyMaterial(server.ssh_key_id);
      if (key) {
        cfg.privateKey = key.privateKey;
        if (key.passphrase) cfg.passphrase = key.passphrase;
      }
    }
    if (server.password_enc) {
      cfg.password = this.store.vault.decrypt(server.password_enc);
      cfg.tryKeyboard = true; // 有些系统只开了 keyboard-interactive，密码要从这里给
    }
    if (!cfg.privateKey && !cfg.password) throw new Error(`服务器 ${server.name} 没有配置 SSH 密钥或密码`);

    // 主机指纹：首次连接时记录（TOFU），之后必须一致，防止中间人
    let fingerprintMismatch: string | undefined;
    cfg.hostVerifier = (hostKey: Buffer) => {
      const fp = fingerprintOf(hostKey);
      if (probe) {
        probe({ type: hostKey.toString('latin1', 4, 4 + hostKey.readUInt32BE(0)), fingerprint: fp });
        return false;
      }
      const known = this.store.serverById(server.id)?.host_fingerprint;
      if (!known) {
        this.store.setServerFingerprint(server.id, fp);
        return true;
      }
      if (known === fp) return true;
      fingerprintMismatch = fp;
      return false;
    };

    let parent: Conn | undefined;
    if (server.jump_server_id !== null) {
      const jump = this.store.serverById(server.jump_server_id);
      if (!jump) throw new Error(`服务器 ${server.name} 的跳板机不存在`);
      parent = await this.connect(jump, depth + 1);
      cfg.sock = await new Promise((resolve, reject) => {
        parent!.client.forwardOut('127.0.0.1', 0, server.host, server.port, (err, stream) => {
          if (err) {
            this.close(parent!);
            reject(new Error(`经跳板机 ${jump.name} 连接 ${server.name} 失败: ${err.message}`));
          } else resolve(stream);
        });
      });
    }

    const client = new Client();
    // 必须一直有人接 error：否则跳板机断线、认证失败后又被重置等情况会让整个中转站进程退出
    client.on('error', () => {});
    client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, answer) => answer(prompts.map(() => cfg.password ?? '')));
    return new Promise<Conn>((resolve, reject) => {
      client.once('handshake', (n) => this.kex.set(server.id, n.kex));
      client.once('ready', () => {
        client.removeListener('error', onError);
        resolve({ client, parent, broken: false });
      });
      const onError = (e: Error) => {
        client.destroy();
        if (parent) this.close(parent);
        reject(
          new Error(
            fingerprintMismatch
              ? `服务器 ${server.name} 的主机指纹变了（现在是 ${fingerprintMismatch}）。如果是重装了系统，请管理员在网页后台重新核对指纹，或用 admin_upsert_server 的 reset_host_key 重置；否则可能存在中间人攻击。`
              : `SSH 连接 ${server.name} (${server.username}@${server.host}:${server.port}) 失败: ${e.message}${this.opts.requirePq && /key exchange/i.test(e.message) ? '（已设置 SSH_REQUIRE_PQ=true，服务器需要 OpenSSH 9.9 以上）' : ''}`,
          ),
        );
      };
      client.once('error', onError);
      client.connect(cfg);
    });
  }
}

/** 并发上限的 map，批量操作多台服务器时用。 */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i]);
      }
    }),
  );
  return results;
}
