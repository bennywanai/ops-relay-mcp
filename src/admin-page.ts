import { PERMISSIONS, PRESETS } from './permissions.js';

/** 登录后显示的产品名，只在这里改。登录页不要用它。 */
const PRODUCT_NAME = '纸鸢';

const CSS = `
*{box-sizing:border-box}
body{font:15px/1.6 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:#fff;color:#18181b;margin:0}
h1{font-size:18px;margin:0} h2{font-size:16px;margin:0} p{margin:0} .muted{color:#71717a;font-size:13px}
input,select,button{font:inherit;color:inherit}
input[type=text],input[type=password],select{padding:7px 10px;border:1px solid #d4d4d8;border-radius:8px;background:#fff;min-width:0}
input:focus-visible,select:focus-visible,button:focus-visible{outline:2px solid #2563eb;outline-offset:1px}
button{padding:7px 14px;border:1px solid #d4d4d8;border-radius:8px;background:#fff;cursor:pointer;white-space:nowrap}
button:hover{background:#f4f4f5} button:disabled{opacity:.45;cursor:default}
button.main{background:#18181b;border-color:#18181b;color:#fff} button.main:hover{background:#3f3f46}
button.small{padding:3px 10px;font-size:13px} button.danger{color:#b91c1c}
code{font:13px/1.5 ui-monospace,Menlo,Consolas,monospace;background:#f4f4f5;padding:2px 6px;border-radius:5px;overflow-wrap:anywhere}
.err{color:#b91c1c}`;

const APP_CSS = `
header{border-bottom:1px solid #e4e4e7;padding:12px 20px;display:flex;gap:8px 20px;align-items:center;flex-wrap:wrap}
nav{display:flex;gap:4px;flex:1;flex-wrap:wrap} nav button{border-color:transparent} nav button[aria-current=page]{background:#f4f4f5;font-weight:600}
main{max-width:860px;margin:0 auto;padding:24px 20px 60px;display:grid;gap:16px}
.card{border:1px solid #e4e4e7;border-radius:12px;padding:18px;display:grid;gap:14px;min-width:0}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap} .grow{flex:1;min-width:0}
.rule input[type=text]{flex-basis:220px}
.rule{border:1px solid #e4e4e7;border-radius:10px;padding:14px;display:grid;gap:10px}
.perms{display:grid;grid-template-columns:auto 1fr;gap:6px 16px} .perms b{font-weight:600}
.perms div{display:flex;gap:4px 14px;flex-wrap:wrap} .perms label{display:flex;gap:6px;align-items:center;cursor:pointer;min-width:52px}
.perms input{width:16px;height:16px;margin:0;accent-color:#18181b}
.token{border-color:#16a34a;background:#f0fdf4} .token code{background:#fff}
.tag{font-size:12px;border:1px solid #d4d4d8;border-radius:99px;padding:0 8px;color:#52525b}
#toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#18181b;color:#fff;padding:9px 16px;border-radius:8px;max-width:90vw}
#toast.bad{background:#b91c1c} #toast:empty{display:none}
.scroll{overflow-x:auto} table{border-collapse:collapse;width:100%;font-size:13px} th,td{text-align:left;padding:7px 10px 7px 0;border-bottom:1px solid #e4e4e7;vertical-align:top}
td.args{overflow-wrap:anywhere;min-width:220px} th,td.time,td.ok{white-space:nowrap}`;

const shell = (nonce: string, title: string, css: string, body: string) => `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style nonce="${nonce}">${CSS}${css}</style></head><body>${body}</body></html>`;

/** 没登录的人只能看到这个页面，所以不出现产品名，也不带任何后台脚本。 */
export function loginPage(nonce: string, base: string, error = ''): string {
  return shell(
    nonce,
    '登录',
    `body{display:grid;place-items:center;min-height:100vh} form{width:min(90vw,340px);display:grid;gap:12px}`,
    `<form method="post" action="${base}/login"><h1>登录</h1>${error ? `<p class="err">${error}</p>` : ''}
<input type="password" name="token" aria-label="令牌" placeholder="令牌" autocomplete="off" required autofocus><button class="main">登录</button></form>`,
  );
}

export function adminPage(nonce: string, base: string): string {
  const boot = JSON.stringify({ base, permissions: PERMISSIONS, presets: PRESETS }).replace(/</g, '\\u003c');
  return shell(nonce, PRODUCT_NAME, APP_CSS, `<header><h1>${PRODUCT_NAME}</h1><nav id="nav"></nav><button class="small" id="logout">退出</button></header>
<main id="main"></main><div id="toast" role="status"></div><script nonce="${nonce}">const BOOT = ${boot};${CLIENT}</script>`);
}

/** 浏览器端脚本。所有内容都用 textContent 写入，名字和日志里的 HTML 不会被执行。 */
const CLIENT = String.raw`
const $ = (id) => document.getElementById(id);
function el(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === 'class') node.className = v;
    else if (k in node && k !== 'list') node[k] = v;
    else node.setAttribute(k, v);
  }
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}
let toastTimer;
function toast(msg, bad) {
  clearTimeout(toastTimer);
  $('toast').className = bad ? 'bad' : '';
  $('toast').textContent = msg;
  toastTimer = setTimeout(() => ($('toast').textContent = ''), bad ? 8000 : 3000);
}
async function api(method, path, body) {
  const res = await fetch(BOOT.base + '/api' + path, {
    method, headers: { 'content-type': 'application/json', 'x-requested-with': 'fetch' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) { location.reload(); throw new Error('登录已过期'); }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || '操作失败');
  return data;
}
/** 点击后执行异步操作，期间禁用按钮，出错时提示。 */
function button(label, run, cls) {
  const b = el('button', { type: 'button', class: cls || '' }, label);
  b.onclick = async () => {
    b.disabled = true;
    try { await run(b); } catch (e) { toast(e.message, true); } finally { b.disabled = false; }
  };
  return b;
}
/** 不可撤销的操作要点两次。 */
function confirmButton(label, sure, run) {
  let armed = false;
  return button(label, async (b) => {
    if (armed) return run();
    armed = true;
    b.textContent = sure;
    setTimeout(() => { armed = false; b.textContent = label; }, 4000);
  }, 'small danger');
}
const copyRow = (label, value) => el('div', {}, el('div', { class: 'muted' }, label), el('div', { class: 'row' }, el('code', { class: 'grow' }, value),
  button('复制', async () => { await navigator.clipboard.writeText(value); toast('已复制'); }, 'small')));
const time = (s) => (s ? new Date(s).toLocaleString() : '从未');

let state;
let tab = 'access';
let shownToken = null;
/** 还没保存的权限改动，按身份 id 存，刷新列表时不丢。 */
const drafts = new Map();

async function reload() { state = await api('GET', '/state'); await render(); }

const globMatch = (pattern, name) => new RegExp('^' + pattern.split('*').map((s) => s.replace(/[.+?^$()|[\]\\{}]/g, '\\$&')).join('.*') + '$').test(name);

function ruleView(user, grants, i, changed) {
  const g = grants[i];
  const has = new Set(g.permissions);
  const match = el('p', { class: 'muted' });
  const showMatch = () => {
    const names = g.pattern ? state.projects.map((p) => p.name).filter((n) => globMatch(g.pattern, n)) : [];
    match.textContent = names.length ? '对应项目：' + names.slice(0, 8).join('、') + (names.length > 8 ? ' 等 ' + names.length + ' 个' : '') : '现在没有对应的项目';
  };
  showMatch();
  const groups = [...new Set(BOOT.permissions.map((p) => p.group))];
  const boxes = groups.flatMap((group) => [
    el('b', {}, group),
    el('div', {}, BOOT.permissions.filter((p) => p.group === group).map((p) => el('label', { title: p.hint },
      el('input', { type: 'checkbox', checked: has.has(p.id), disabled: p.id === 'view', 'aria-label': group + '-' + p.label, onchange: (e) => {
        e.target.checked ? has.add(p.id) : has.delete(p.id);
        g.permissions = [...has];
        changed();
      } }), p.label))),
  ]);
  const preset = (label, id) => button(label, () => { g.permissions = [...BOOT.presets[id]]; changed(true); }, 'small');
  return el('div', { class: 'rule' },
    el('div', { class: 'row' },
      el('input', { type: 'text', class: 'grow', value: g.pattern, placeholder: '项目名，* 代表全部，shop-* 代表一类', 'aria-label': '项目', list: 'projects', oninput: (e) => { g.pattern = e.target.value.trim(); showMatch(); changed(); } }),
      preset('只看', 'read'), preset('更新项目', 'deploy'), preset('全部', 'all'),
      button('移除', () => { grants.splice(i, 1); changed(true); }, 'small danger')),
    match, el('div', { class: 'perms' }, boxes));
}

function userCard(u) {
  const card = el('section', { class: 'card' });
  const draw = () => {
    const grants = drafts.get(u.id) || structuredClone(u.grants);
    const save = button('保存权限', async () => {
      await api('PUT', '/users/' + u.id + '/grants', { grants });
      drafts.delete(u.id);
      toast('已保存，立即生效');
      await reload();
    }, 'main');
    const note = el('span', { class: 'muted' });
    const mark = () => { const dirty = drafts.has(u.id); save.disabled = !dirty; note.textContent = dirty ? '有未保存的改动' : ''; };
    const changed = (redraw) => { drafts.set(u.id, grants); redraw ? draw() : mark(); };
    const admin = u.role === 'admin';
    card.replaceChildren(
      el('div', { class: 'row' }, el('h2', {}, u.name), admin && el('span', { class: 'tag' }, '管理员'), u.disabled && el('span', { class: 'tag' }, '已停用'), el('span', { class: 'grow' }),
        u.name !== state.me && button(u.disabled ? '启用' : '停用', async () => { await api('PUT', '/users/' + u.id + '/disabled', { disabled: !u.disabled }); await reload(); }, 'small')),
      ...(admin
        ? [el('p', { class: 'muted' }, '管理员有全部权限，还能登录后台。不要把管理员的令牌交给 AI。')]
        : [...grants.map((_, i) => ruleView(u, grants, i, changed)),
          grants.length ? '' : el('p', { class: 'muted' }, '还没有任何权限，看不到任何项目。'),
          el('div', { class: 'row' }, button('添加项目权限', () => { grants.push({ pattern: grants.length ? '' : '*', permissions: ['view'] }); changed(true); }), save, note)]),
      el('div', {}, el('div', { class: 'muted' }, '令牌'), ...u.tokens.map((t) => el('div', { class: 'row' },
        el('span', { class: 'grow' }, '#' + t.id + ' ' + (t.name || '未命名') + ' ', el('span', { class: 'muted' }, '上次使用：' + time(t.lastUsed))),
        confirmButton('吊销', '确定吊销', async () => { await api('DELETE', '/tokens/' + t.id); toast('已吊销，用它登录的客户端也已断开'); await reload(); }))),
        el('div', { class: 'row' }, button('再发一个令牌', async () => { shownToken = { user: u.name, token: (await api('POST', '/users/' + u.id + '/tokens', { name: 'web' })).token, admin }; await reload(); scrollTo(0, 0); }, 'small'))));
    mark();
  };
  draw();
  return card;
}

function tokenCard() {
  const { user, token, admin } = shownToken;
  return el('section', { class: 'card token' },
    el('div', { class: 'row' }, el('h2', { class: 'grow' }, user + ' 的令牌，只显示这一次'), button('我已保存', async () => { shownToken = null; await render(); }, 'small')),
    copyRow('令牌', token),
    admin ? '' : copyRow('MCP 地址（网页端添加连接器时填它，然后在授权页粘贴令牌）', state.mcpUrl),
    admin ? '' : copyRow('Claude Code', 'claude mcp add --transport http ops ' + state.mcpUrl + ' --header "Authorization: Bearer ' + token + '"'));
}

function accessTab() {
  const input = el('input', { type: 'text', class: 'grow', placeholder: '例如 claude-cloud', 'aria-label': '名字' });
  const create = button('新建接入', async () => {
    const name = input.value.trim();
    const r = await api('POST', '/users', { name });
    shownToken = { user: name, token: r.token };
    drafts.set(r.id, [{ pattern: '*', permissions: ['view'] }]);
    await reload();
    toast('已创建，下面选好权限再保存');
  }, 'main');
  input.onkeydown = (e) => { if (e.key === 'Enter') create.click(); };
  return [
    shownToken && tokenCard(),
    el('section', { class: 'card' }, el('h2', {}, '给 AI 建一个接入'), el('p', { class: 'muted' }, '每个 AI 或每个人用一个接入，权限互不影响。在这里勾好之后，AI 就在这个范围内直接操作。'), el('div', { class: 'row' }, input, create)),
    ...[...state.users].sort((a, b) => (a.role === 'admin') - (b.role === 'admin')).map(userCard),
    el('p', { class: 'muted' }, '允许修改文件，等于允许改变这个程序的行为，包括下次部署时执行什么。只给信得过的接入。' + (state.runCommand ? ' 另外 ALLOW_RUN_COMMAND 已打开，管理员令牌可以在服务器上执行任意命令。' : '')),
  ];
}

const EXAMPLES = { postgres: 'docker compose exec -T db psql -U app app', mysql: "docker compose exec -T db sh -c 'exec mysql -uroot -p\"$MYSQL_ROOT_PASSWORD\" app \"$@\"' --", sqlite: 'sqlite3 data/app.db' };

function databaseTab() {
  const targets = state.projects.flatMap((p) => p.targets.map((t) => ({ ...t, project: p.name })));
  return [
    el('section', { class: 'card' }, el('h2', {}, '数据库连接'), el('p', { class: 'muted' }, '填写在服务器的项目目录里打开数据库客户端的命令，填好后“数据”权限才有用。密码不要写在命令里，用服务器上已有的环境变量，例如 '), el('code', {}, 'set -a; . ./.env; psql "$DATABASE_URL"')),
    ...(targets.length ? targets : [null]).map((t) => {
      if (!t) return el('p', { class: 'muted' }, '还没有项目。先导入清单，或者让管理员的 AI 添加项目和服务器。');
      const command = el('input', { type: 'text', class: 'grow', value: t.command, 'aria-label': '连接命令' });
      const engine = el('select', { 'aria-label': '数据库类型' }, [['', '没有数据库'], ['postgres', 'PostgreSQL'], ['mysql', 'MySQL / MariaDB'], ['sqlite', 'SQLite']].map(([v, l]) => el('option', { value: v }, l)));
      engine.value = t.engine;
      const sync = () => { command.disabled = !engine.value; command.placeholder = EXAMPLES[engine.value] || ''; };
      engine.onchange = sync;
      sync();
      const save = () => api('PUT', '/targets/' + t.id + '/database', { engine: engine.value, command: command.value.trim() });
      return el('section', { class: 'card' }, el('div', { class: 'row' }, el('h2', {}, t.project), el('span', { class: 'muted' }, t.env + ' @ ' + t.server)), el('div', { class: 'row' }, engine, command),
        el('div', { class: 'row' }, button('保存', async () => { await save(); toast('已保存'); }, 'main'),
          button('保存并测试', async () => { await save(); if (!engine.value) return toast('已保存'); const r = await api('POST', '/targets/' + t.id + '/database/test'); toast('连接成功，看到 ' + r.tables + ' 张表'); })));
    }),
  ];
}

async function auditTab() {
  const rows = await api('GET', '/audit');
  return [el('section', { class: 'card' }, el('h2', {}, '最近 100 次操作'), el('div', { class: 'scroll' }, el('table', {},
    el('thead', {}, el('tr', {}, ['时间', '接入', '操作', '结果', '参数'].map((h) => el('th', {}, h)))),
    el('tbody', {}, rows.map((r) => el('tr', {}, el('td', { class: 'time' }, time(r.ts)), el('td', {}, r.user_name), el('td', {}, r.tool),
      el('td', { class: r.ok ? 'ok' : 'err' }, r.ok ? '成功' : '失败：' + r.error), el('td', { class: 'args' }, r.args.slice(0, 300))))))))];
}

const TABS = { access: ['接入与权限', accessTab], database: ['数据库连接', databaseTab], audit: ['操作记录', auditTab] };
async function render() {
  $('nav').replaceChildren(...Object.entries(TABS).map(([id, [label]]) => {
    const b = button(label, async () => { tab = id; await reload(); });
    if (id === tab) b.setAttribute('aria-current', 'page');
    return b;
  }));
  const shown = tab;
  const content = (await TABS[tab][1]()).filter(Boolean);
  if (shown === tab) $('main').replaceChildren(...content, el('datalist', { id: 'projects' }, state.projects.map((p) => el('option', { value: p.name }))));
}
$('logout').onclick = async () => { await api('POST', '/logout').catch(() => {}); location.reload(); };
reload().catch((e) => toast(e.message, true));
`;
