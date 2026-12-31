import { PERMISSIONS, PRESETS } from './permissions.js';

/** 登录后显示的产品名，只在这里改。登录页不要用它。 */
const PRODUCT_NAME = '纸鸢';

const CSS = `
*{box-sizing:border-box}
body{font:15px/1.6 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:#fff;color:#18181b;margin:0}
h1{font-size:18px;margin:0} h2{font-size:16px;margin:0} p{margin:0} .muted{color:#71717a;font-size:13px}
input,select,button,textarea{font:inherit;color:inherit}
input[type=text],input[type=password],select,textarea{padding:7px 10px;border:1px solid #d4d4d8;border-radius:8px;background:#fff;min-width:0}
input:focus-visible,textarea:focus-visible,summary:focus-visible,select:focus-visible,button:focus-visible{outline:2px solid #2563eb;outline-offset:1px}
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
.stack{display:grid;gap:14px;min-width:0} details[open]>summary{margin-bottom:14px} summary{cursor:pointer;overflow-wrap:anywhere} details.card{display:block}
.fields{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,240px),1fr));gap:12px 16px;align-items:start} [hidden]{display:none!important}
.field{display:grid;gap:4px;min-width:0} .field:has(textarea){grid-column:1/-1} .field input,.field select,.field textarea{width:100%} textarea{font:13px/1.5 ui-monospace,Menlo,Consolas,monospace}
.check{display:flex;gap:8px;align-items:center;grid-column:1/-1;cursor:pointer} .check input{width:16px;height:16px;margin:0;accent-color:#18181b}
pre{margin:0;padding:12px;background:#f4f4f5;border-radius:8px;overflow:auto;font:12px/1.5 ui-monospace,Menlo,Consolas,monospace} .warn{border-color:#b91c1c;background:#fef2f2}
#toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#18181b;color:#fff;padding:9px 16px;border-radius:8px;max-width:90vw}
#toast.bad{background:#b91c1c} #toast:empty{display:none}
.scroll{overflow-x:auto} table{border-collapse:collapse;width:100%;font-size:13px} th,td{text-align:left;padding:7px 10px 7px 0;border-bottom:1px solid #e4e4e7;vertical-align:top}
@media(max-width:640px){nav{order:3;flex-basis:100%;flex-wrap:nowrap;overflow-x:auto} header h1{flex:1}}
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
  node.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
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
    !state.projects.length && el('p', { class: 'muted' }, '还没有项目。先到“服务器”添加服务器，再到“项目”添加项目，然后回来给 AI 勾权限。'),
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
      if (!t) return el('p', { class: 'muted' }, '还没有项目，先在“服务器”和“项目”里添加。');
      const command = el('input', { type: 'text', class: 'grow', value: t.db_command, 'aria-label': '连接命令' });
      const engine = el('select', { 'aria-label': '数据库类型' }, [['', '没有数据库'], ['postgres', 'PostgreSQL'], ['mysql', 'MySQL / MariaDB'], ['sqlite', 'SQLite']].map(([v, l]) => el('option', { value: v }, l)));
      engine.value = t.db_engine;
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

// ---------- 表单 ----------

/** 展开着的折叠块，保存后刷新页面内容时保持原样。 */
const opened = new Set();
function fold(id, title, meta, ...content) {
  const d = el('details', { class: 'card', open: opened.has(id) }, el('summary', {}, el('b', {}, title), ' ', el('span', { class: 'muted' }, meta || '')), el('div', { class: 'stack' }, content));
  d.ontoggle = () => (d.open ? opened.add(id) : opened.delete(id));
  return d;
}

/**
 * 字段: { key, label, type, value, options, placeholder, hint, show }。
 * type 是 text（默认）/ password / area / select / check；show(values) 返回 false 时隐藏。
 */
function form(fields, label, submit, ...extra) {
  const inputs = {};
  const rows = {};
  for (const f of fields) {
    let input;
    if (f.type === 'select') {
      input = el('select', {}, f.options.map((o) => (Array.isArray(o) ? el('option', { value: o[0] }, o[1]) : el('option', { value: o }, o))));
      input.value = f.value ?? '';
    } else if (f.type === 'check') input = el('input', { type: 'checkbox', checked: !!f.value });
    else if (f.type === 'area') input = el('textarea', { rows: 5, spellcheck: false, placeholder: f.placeholder || '' });
    else input = el('input', { type: f.type || 'text', value: f.value ?? '', placeholder: f.placeholder || '', autocomplete: f.type === 'password' ? 'new-password' : 'off' });
    inputs[f.key] = input;
    const text = el('span', {}, f.label);
    rows[f.key] = el('label', { class: f.type === 'check' ? 'check' : 'field' }, f.type === 'check' ? [input, text] : [text, input], f.hint && el('span', { class: 'muted' }, f.hint));
  }
  const values = () => Object.fromEntries(fields.map((f) => [f.key, f.type === 'check' ? inputs[f.key].checked : f.type === 'area' ? inputs[f.key].value : inputs[f.key].value.trim()]));
  const sync = () => { const v = values(); for (const f of fields) rows[f.key].hidden = !!f.show && !f.show(v); };
  const box = el('div', { class: 'stack' }, el('div', { class: 'fields' }, Object.values(rows)), el('div', { class: 'row' }, button(label, () => submit(values()), 'main'), extra));
  box.oninput = sync;
  sync();
  return box;
}
const list = (s) => s.split(/[,，\s]+/).filter(Boolean);
const path = (...parts) => '/' + parts.map(encodeURIComponent).join('/');

// ---------- 服务器与密钥 ----------

/** 读到但还没确认的主机指纹，按服务器名存 */
const hostKeys = new Map();
const readHostKey = async (name) => { hostKeys.set(name, await api('POST', path('servers', name, 'host-key'))); opened.add('server:' + name); };

function hostKeyView(s) {
  const k = hostKeys.get(s.name);
  if (!k) return null;
  if (k.fingerprint === s.fingerprint) return el('p', { class: 'muted' }, '指纹和记录的一致。');
  const file = /ed25519/.test(k.type) ? 'ed25519' : /ecdsa/.test(k.type) ? 'ecdsa' : 'rsa';
  return el('div', { class: 'rule' + (s.fingerprint ? ' warn' : '') },
    el('b', {}, s.fingerprint ? '主机指纹和以前记录的不一样' : '核对主机指纹'),
    el('p', {}, s.fingerprint ? '如果没有重装过系统，可能有人在冒充这台服务器，不要信任。' : '确认连到的是你自己的服务器。在服务器的控制台里执行下面的命令，看到的 SHA256 值应该和这里一样。'),
    el('code', {}, k.fingerprint), copyRow('在服务器上执行', 'ssh-keygen -lf /etc/ssh/ssh_host_' + file + '_key.pub'),
    el('div', { class: 'row' }, button('一致，信任并测试连接', async () => {
      await api('PUT', path('servers', s.name, 'host-key'), { fingerprint: k.fingerprint });
      hostKeys.delete(s.name);
      await reload();
      toast('连接成功：' + (await api('POST', path('servers', s.name, 'test'))).output);
    }, 'main'), button('先不管', async () => { hostKeys.delete(s.name); await render(); })));
}

/** 在服务器上找到、还没添加的项目，按服务器名存 */
const discovered = new Map();
async function discover(name) { discovered.set(name, await api('POST', path('servers', name, 'discover'))); opened.add('server:' + name); await render(); }

function discoverView(s) {
  const d = discovered.get(s.name);
  if (!d) return null;
  if (d.done) return el('div', { class: 'rule' },
    el('b', {}, '已添加 ' + d.done.length + ' 个项目，现在只能查看日志和状态'),
    el('p', { class: 'muted' }, '要能发布，先核对下面建议的命令，再到“项目”里填进部署命令并保存。然后到“接入与权限”给 AI 勾权限。'),
    d.done.map((f) => f.suggest ? copyRow(f.name, f.suggest) : el('p', {}, f.name + '：没有找到发布方式，填平时用的命令')),
    button('知道了', async () => { discovered.delete(s.name); await render(); }));
  const rows = d.found.map((f) => {
    // 只有代码目录的不知道怎么运行，默认不勾
    const box = el('input', { type: 'checkbox', checked: f.runtime !== 'custom' });
    const kind = f.runtime === 'custom' ? '只有代码' : RUNTIME_LABELS.find((r) => r[0] === f.runtime)[1];
    return { f, box, row: el('label', { class: 'check' }, box, el('span', {}, el('b', {}, f.name), ' ', el('span', { class: 'muted' }, [kind, f.workdir, f.repo].filter(Boolean).join(' · ')))) };
  });
  return el('div', { class: 'rule' },
    el('b', {}, d.found.length ? '找到 ' + d.found.length + ' 个还没添加的项目' : '没有找到新的项目'), d.added ? el('p', { class: 'muted' }, '另外 ' + d.added + ' 个已经添加过了。') : '',
    d.notes.map((n) => el('p', { class: 'err' }, n)), rows.map((r) => r.row),
    el('div', { class: 'row' }, rows.length ? button('添加选中的', async () => {
      const failed = [], done = [];
      const picked = rows.filter((r) => r.box.checked).map((r) => r.f);
      for (const f of picked) {
        try {
          // 重名时加上服务器名；同一个仓库部署在多台服务器则算同一个项目
          const same = state.projects.find((p) => p.name === f.name);
          const reuse = same && f.repo && same.repo === f.repo && !same.targets.some((t) => t.server === s.name);
          const name = same && !reuse ? f.name + '-' + s.name : f.name;
          if (!reuse) await api('PUT', path('projects', name), { create: true, repo: f.repo, branch: f.branch });
          await api('PUT', '/targets', { create: true, project: name, server: s.name, env: 'prod', runtime: f.runtime, workdir: f.workdir, service: f.service, git_update: !!f.branch, health_timeout: 60, auto_rollback: false });
          done.push({ ...f, name });
        } catch (e) { failed.push(f.name + '：' + e.message); }
      }
      discovered.set(s.name, { done });
      await reload();
      if (failed.length) toast(failed.join('；'), true);
    }, 'main') : '', button('关闭', async () => { discovered.delete(s.name); await render(); })));
}

function serverForm(s) {
  const fields = [
    !s && { key: 'name', label: '名字', placeholder: '例如 web-1，保存后不能改' },
    { key: 'host', label: 'IP 或域名', value: s?.host },
    { key: 'port', label: 'SSH 端口', value: s?.port ?? 22 },
    { key: 'username', label: '登录用户', value: s?.username ?? '', placeholder: '例如 deploy，尽量不用 root' },
    { key: 'ssh_key', label: 'SSH 密钥', type: 'select', value: s ? s.sshKey : state.sshKeys[0]?.name, options: [['', '不用密钥，用密码'], ...state.sshKeys.map((k) => k.name)] },
    { key: 'password', label: '密码', type: 'password', placeholder: s?.hasPassword ? '已保存，不改就留空' : '', show: (v) => !v.ssh_key || s?.hasPassword },
    s?.hasPassword && { key: 'clear_password', label: '删除已保存的密码', type: 'check', show: (v) => !!v.ssh_key },
    { key: 'jump', label: '跳板机', type: 'select', value: s?.jump, options: [['', '直接连接'], ...state.servers.map((x) => x.name).filter((n) => n !== s?.name)] },
    { key: 'tags', label: '标签', value: s?.tags.join(', '), placeholder: '可不填，逗号分隔' },
    { key: 'note', label: '备注', value: s?.note, placeholder: '可不填' },
  ].filter(Boolean);
  return form(fields, s ? '保存' : '添加服务器', async (v) => {
    const name = s ? s.name : v.name;
    if (!name) throw new Error('请填写名字');
    await api('PUT', path('servers', name), { ...v, name: undefined, create: !s, port: Number(v.port), tags: list(v.tags) });
    opened.delete('server:new');
    await reload();
    toast('已保存');
    if (!state.servers.find((x) => x.name === name).fingerprint) { await readHostKey(name); await render(); }
  }, s && [
    button('查找项目', () => discover(s.name)),
    button('测试连接', async () => {
      if (!s.fingerprint) { await readHostKey(s.name); return render(); }
      toast('连接成功：' + (await api('POST', path('servers', s.name, 'test'))).output);
    }),
    button('重新核对指纹', async () => { await readHostKey(s.name); await render(); }),
    confirmButton('删除', '确定删除', async () => { await api('DELETE', path('servers', s.name)); await reload(); toast('已从清单删除，服务器本身没有改动'); }),
  ]);
}

function keyView(k) {
  return el('div', { class: 'rule' },
    el('div', { class: 'row' }, el('b', { class: 'grow' }, k.name + ' ', el('span', { class: 'muted' }, k.servers + ' 台服务器在用')),
      confirmButton('删除', '确定删除', async () => { await api('DELETE', path('ssh-keys', k.name)); await reload(); })),
    k.publicKey ? copyRow('授权这把密钥：用要登录的那个用户，在服务器上执行', 'mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo "' + k.publicKey + ' ' + k.name + '" >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys') : el('p', { class: 'muted' }, '无法显示这把密钥的公钥。'));
}

function serversTab() {
  if (!state.servers.length) opened.add(state.sshKeys.length ? 'server:new' : 'keys');
  // 只有一台服务器、还没有项目时，直接展开
  if (state.servers.length === 1 && !state.projects.length) opened.add('server:' + state.servers[0].name);
  return [
    location.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(location.hostname) && el('p', { class: 'err' }, '现在不是 HTTPS，提交的私钥和密码可能被中途截获，请先配置 HTTPS。'),
    !state.servers.length && el('p', { class: 'muted' }, '项目和中转站在同一台服务器上？在中转站的目录里执行 ./install.sh --local，会自动添加本机，不用在这里填。'),
    fold('keys', 'SSH 密钥', state.sshKeys.length ? state.sshKeys.length + ' 把' : '第一步：先添加一把',
      state.sshKeys.map(keyView),
      form([
        { key: 'name', label: '名字', placeholder: '例如 main' },
        { key: 'mode', label: '方式', type: 'select', value: 'new', options: [['new', '生成新密钥（推荐）'], ['paste', '粘贴已有的私钥']], hint: '生成的私钥不会离开中转站。' },
        { key: 'private_key', label: '私钥', type: 'area', placeholder: '-----BEGIN OPENSSH PRIVATE KEY-----', hint: '加密保存，之后不会再显示。', show: (v) => v.mode === 'paste' },
        { key: 'passphrase', label: '私钥口令', type: 'password', placeholder: '没有就留空', show: (v) => v.mode === 'paste' },
      ], '添加密钥', async (v) => {
        if (v.mode === 'paste' && !v.private_key.trim()) throw new Error('请粘贴私钥');
        await api('POST', '/ssh-keys', v.mode === 'paste' ? { name: v.name, private_key: v.private_key, passphrase: v.passphrase } : { name: v.name });
        await reload();
        toast('已添加，接着在服务器上授权它');
      })),
    fold('server:new', '添加服务器', '', serverForm(null)),
    ...state.servers.map((s) => fold('server:' + s.name, s.name, s.username + '@' + s.host + ':' + s.port + (s.fingerprint ? '' : '，还没核对指纹'), hostKeyView(s), discoverView(s), serverForm(s))),
  ];
}

// ---------- 项目 ----------

const RUNTIME_LABELS = [['compose', 'Docker Compose'], ['docker', '单个 Docker 容器'], ['pm2', 'PM2'], ['systemd', 'systemd 服务'], ['file', '只有日志文件'], ['custom', '全部自定义命令']];
const SERVICE_LABELS = { compose: '服务名（可不填）', docker: '容器名', pm2: '进程名', systemd: '单元名' };

function targetForm(p, t) {
  const result = el('pre', { hidden: true });
  const service = el('span', {}, '');
  const fields = [
    { key: 'server', label: '服务器', type: 'select', value: t?.server ?? state.servers[0]?.name, options: t ? [t.server] : state.servers.map((s) => s.name) },
    t ? { key: 'env', label: '环境', type: 'select', value: t.env, options: [t.env] } : { key: 'env', label: '环境', value: 'prod' },
    { key: 'runtime', label: '运行方式', type: 'select', value: t?.runtime ?? 'compose', options: RUNTIME_LABELS },
    { key: 'workdir', label: '项目目录', value: t?.workdir, placeholder: '/srv/my-app' },
    { key: 'service', label: service, value: t?.service, show: (v) => { service.textContent = SERVICE_LABELS[v.runtime] || ''; return v.runtime in SERVICE_LABELS; } },
    { key: 'log_path', label: '日志文件', value: t?.log_path, placeholder: '/var/log/my-app.log', show: (v) => v.runtime === 'file' },
    { key: 'git_update', label: '部署时先从 GitHub 更新代码', type: 'check', value: t ? t.git_update : true },
    { key: 'more', label: '显示高级设置（自定义命令、健康检查、自动回滚）', type: 'check', value: !!t && !!(t.log_command || t.deploy_command || t.restart_command || t.status_command || t.health_url || t.health_command || t.auto_rollback) },
    ...[['deploy_command', '部署命令', '留空用默认命令，例如 npm ci && npm run build && pm2 reload api'], ['restart_command', '重启命令', '留空用默认命令'], ['log_command', '日志命令', '留空用默认命令'], ['status_command', '状态命令', '留空用默认命令'], ['health_url', '健康检查地址', 'http://127.0.0.1:3000/health'], ['health_command', '健康检查命令', '没有地址时用，退出码 0 算健康']]
      .map(([key, label, placeholder]) => ({ key, label, placeholder, value: t?.[key], show: (v) => v.more })),
    { key: 'health_timeout', label: '最多等几秒', value: t?.health_timeout ?? 60, show: (v) => v.more },
    { key: 'auto_rollback', label: '部署失败时自动退回上一个版本', type: 'check', value: t?.auto_rollback, show: (v) => v.more },
  ];
  return el('div', { class: 'rule' }, t && el('b', {}, t.env + ' @ ' + t.server), form(fields, t ? '保存' : '添加部署位置', async (v) => {
    await api('PUT', '/targets', { ...v, more: undefined, project: p.name, create: !t, health_timeout: Number(v.health_timeout) });
    opened.delete('target:new:' + p.name);
    await reload();
    toast('已保存');
  }, t && [
    button('检查运行状态', async () => { result.textContent = '检查中…'; result.hidden = false; try { result.textContent = (await api('POST', '/targets/' + t.id + '/check')).output || '(没有输出)'; } catch (e) { result.textContent = '失败：' + e.message; } }),
    confirmButton('删除', '确定删除', async () => { await api('DELETE', '/targets/' + t.id); await reload(); }),
  ]), result);
}

function projectForm(p) {
  return form([
    !p && { key: 'name', label: '名字', placeholder: '例如 shop-api，保存后不能改' },
    { key: 'repo', label: 'GitHub 仓库', value: p?.repo, placeholder: 'owner/name' },
    { key: 'branch', label: '部署分支', value: p?.branch ?? 'main' },
    { key: 'github_account', label: 'GitHub 账号', type: 'select', value: p?.githubAccount, options: [['', '不关联'], ...state.githubAccounts.map((a) => a.name)], hint: '私有仓库，或要查看提交和 CI 时需要。' },
    { key: 'description', label: '说明', value: p?.description, placeholder: '可不填' },
    { key: 'tags', label: '标签', value: p?.tags.join(', '), placeholder: '可不填，逗号分隔' },
  ].filter(Boolean), p ? '保存' : '添加项目', async (v) => {
    const name = p ? p.name : v.name;
    if (!name) throw new Error('请填写名字');
    await api('PUT', path('projects', name), { ...v, name: undefined, create: !p, tags: list(v.tags) });
    if (!p) { opened.delete('project:new'); opened.add('project:' + name); opened.add('target:new:' + name); }
    await reload();
    toast(p ? '已保存' : '已添加，接着填写它部署在哪台服务器');
  }, p && confirmButton('删除项目', '确定删除', async () => { await api('DELETE', path('projects', p.name)); await reload(); toast('已从清单删除，服务器上的文件没有改动'); }));
}

function projectsTab() {
  if (!state.projects.length) opened.add('project:new');
  return [
    fold('github', 'GitHub 账号', state.githubAccounts.length ? state.githubAccounts.length + ' 个' : '公开仓库可以不加',
      state.githubAccounts.map((a) => el('div', { class: 'row' }, el('span', { class: 'grow' }, a.name + ' ', el('span', { class: 'muted' }, a.projects + ' 个项目在用')),
        confirmButton('删除', '确定删除', async () => { await api('DELETE', path('github-accounts', a.name)); await reload(); }))),
      form([{ key: 'name', label: '名字', placeholder: '例如 personal' }, { key: 'token', label: '令牌', type: 'password', hint: '建议用 fine-grained PAT，只给需要的仓库 Contents 和 Actions 的只读权限。填已有的名字会换成新令牌。' }], '验证并保存', async (v) => {
        const r = await api('POST', '/github-accounts', v);
        await reload();
        toast('已保存，对应 GitHub 用户 ' + r.login);
      })),
    fold('project:new', '添加项目', '', projectForm(null)),
    ...state.projects.map((p) => fold('project:' + p.name, p.name, p.targets.map((t) => t.env + ' @ ' + t.server).join('、') || '还没有部署位置', projectForm(p), p.targets.map((t) => targetForm(p, t)),
      state.servers.length ? fold('target:new:' + p.name, '添加部署位置', '', targetForm(p, null)) : el('p', { class: 'muted' }, '先在“服务器”里添加一台服务器。'))),
  ];
}

const TABS = { access: ['接入与权限', accessTab], servers: ['服务器', serversTab], projects: ['项目', projectsTab], database: ['数据库连接', databaseTab], audit: ['操作记录', auditTab] };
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
