import { createApp, createContext } from './app.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const ctx = createContext(config);
const app = createApp(ctx);

const httpServer = app.listen(config.port, config.host, (err) => {
  if (err) {
    console.error(`监听 ${config.host}:${config.port} 失败: ${err.message}`);
    process.exit(1);
  }
  console.log(`ops-relay-mcp 已启动: ${config.publicUrl}/mcp （监听 ${config.host}:${config.port}）`);
  if (ctx.store.listUsers().length === 0) {
    console.log('还没有任何用户。先运行 `opsmcp init` 创建管理员并拿到令牌。');
  }
  if (new URL(config.publicUrl).pathname === '/') console.log('建议: 给 PUBLIC_URL 加一段随机路径（用 `opsmcp gen-path` 生成），避免被网络测绘平台识别。');
  if (config.allowRunCommand) console.log('注意: ALLOW_RUN_COMMAND=true，管理员可以在任意服务器执行任意命令。');
});

function shutdown() {
  httpServer.close();
  ctx.ssh.closeAll();
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
