import { spawn } from 'node:child_process';
import net from 'node:net';
import ssh2 from 'ssh2';

export interface FakeSsh {
  port: number;
  /** 直接掐断所有连接，模拟断网 */
  dropAll: () => void;
  connections: () => number;
  close: () => void;
}

/** 假的 SSH 服务器：命令在本机执行，也能当跳板机。只接受 keyboard-interactive 密码 "pw"。 */
export async function fakeSsh(run = (command: string): string[] => ['sh', '-c', command], allowPassword = false): Promise<FakeSsh> {
  const sockets = new Set<net.Socket>();
  const server = new ssh2.Server({ hostKeys: [ssh2.utils.generateKeyPairSync('ed25519').private] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (a) => {
      if (allowPassword && a.method === 'password') return a.accept();
      if (a.method !== 'keyboard-interactive') return a.reject(['keyboard-interactive']);
      a.prompt([{ prompt: 'Password: ', echo: false }], (answers) => (answers[0] === 'pw' ? a.accept() : a.reject()));
    });
    client.on('tcpip', (accept, _reject, info) => {
      const out = net.connect(info.destPort, info.destIP);
      const stream = accept();
      stream.on('error', () => {});
      out.on('error', () => {});
      stream.pipe(out).pipe(stream);
      out.on('close', () => stream.close());
      stream.on('close', () => out.destroy());
    });
    client.on('session', (accept) => {
      accept().on('exec', (acceptExec, _reject, info) => {
        const stream = acceptExec();
        const [cmd, ...args] = run(info.command);
        const child = spawn(cmd, args);
        child.stdin.on('error', () => {});
        stream.on('error', () => {});
        stream.on('close', () => child.kill('SIGKILL'));
        stream.pipe(child.stdin);
        child.stdout.pipe(stream, { end: false });
        child.stderr.pipe(stream.stderr, { end: false });
        child.on('close', (code) => {
          stream.exit(code ?? 1);
          stream.end();
        });
      });
    });
  });
  const front = net.createServer((s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => {});
    (server as any).injectSocket(s);
  });
  await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
  return {
    port: (front.address() as net.AddressInfo).port,
    dropAll: () => sockets.forEach((s) => s.resetAndDestroy()),
    connections: () => sockets.size,
    close: () => {
      sockets.forEach((s) => s.destroy());
      front.close();
    },
  };
}
