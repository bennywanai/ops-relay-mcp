// 生成多语言官网：npm run site
// 文案在 site/i18n/*.json，产品名和语言列表在 site/config.json，样式和脚本在 docs/assets/。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (p) => JSON.parse(readFileSync(new URL(p, root), 'utf8'));
const { url, repo, name, languages } = read('site/config.json');

const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
/** 文案里只认反引号：`x` 变成 <code>x</code> */
const md = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');

/** 每种语言的结构必须和简体中文一致，漏翻直接报错 */
function check(ref, got, path) {
  if (typeof ref === 'string') {
    if (typeof got !== 'string' || !got.trim()) throw new Error(`${path} 缺少翻译`);
    if (ref.split('`').length !== got.split('`').length) throw new Error(`${path} 的反引号数量和简体中文不一致`);
    return;
  }
  const a = Object.keys(ref).join();
  const b = Object.keys(got ?? {}).join();
  if (a !== b) throw new Error(`${path} 结构不一致\n  应为 ${a}\n  实际 ${b}`);
  for (const k of Object.keys(ref)) check(ref[k], got[k], `${path}.${k}`);
}
const fill = (v, n) =>
  typeof v === 'string' ? v.replaceAll('{name}', n)
  : Array.isArray(v) ? v.map((x) => fill(x, n))
  : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, n)]));

// 放入 docs/assets/logo.svg 和 icon.svg 后，重新生成即可显示 logo 和网站图标
const has = (f) => existsSync(new URL(`docs/assets/${f}`, root));
const logo = has('logo.svg');
const icon = has('icon.svg');

const ref = read(`site/i18n/${languages[0].code}.json`);
const pages = languages.map((l) => {
  const raw = read(`site/i18n/${l.code}.json`);
  check(ref, raw, l.code);
  const n = name[l.code] ?? name.default;
  return { ...l, name: n, t: fill(raw, n) };
});

const TOOLS = [
  ['find_issues', 'diagnose_project', 'list_projects get_project', 'list_servers', 'get_logs', 'project_status', 'server_health', 'github_commits github_workflow_runs'],
  ['deploy', 'rollback', 'restart', 'get_deployment list_deployments'],
  ['list_files read_file', 'write_file edit_file delete_file', 'data_schema query_data', 'insert_data update_data delete_data'],
  ['admin_upsert_server admin_upsert_project admin_upsert_target admin_delete', 'admin_set_grant admin_list_users', 'admin_list_credentials', 'admin_audit_log', 'run_command'],
];
const CODE = [
  `git clone ${repo}.git\ncd ops-relay-mcp\ncp .env.example .env`,
  'docker compose run --rm --no-deps app opsmcp gen-key\ndocker compose run --rm --no-deps app opsmcp gen-path',
  'docker compose up -d --build\ndocker compose exec app opsmcp init',
];
const IMPORT = 'docker compose exec app opsmcp import /secrets/inventory.yaml';
const inventory = (comment) => `ssh_keys:
  - name: main
    file: /secrets/id_ed25519
github_accounts:
  - name: company
    token_env: GH_TOKEN_COMPANY  # ${comment}
servers:
  - name: shop-web-1
    host: 10.0.1.11
    user: deploy
    ssh_key: main
    tags: [prod]
projects:
  - name: shop-api
    repo: my-company/shop-api
    branch: main
    github_account: company
    targets:
      - server: shop-web-1
        env: prod
        workdir: /srv/shop-api
        runtime: compose
        service: api`;

const pre = (s) => `<pre><code>${esc(s)}</code></pre>`;
const each = (xs, f) => xs.map(f).join('\n');
const head = (s) => `<div class="head"><h2>${md(s.h)}</h2>${s.p ? `<p>${md(s.p)}</p>` : ''}</div>`;
const log = (time) => `${time} <b>ERROR</b> connect ETIMEDOUT 10.0.1.20:5432`;

function page({ code, label, dir, name, t }) {
  const up = dir ? '../' : '';
  const { demo } = t;
  return `<!doctype html>
<!-- 由 site/build.mjs 生成，请勿直接修改 -->
<html lang="${code}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(t.title)}</title>
<meta name="description" content="${esc(t.description)}">
<link rel="canonical" href="${url}${dir}">
${each(pages, (l) => `<link rel="alternate" hreflang="${l.code}" href="${url}${l.dir}">`)}
<link rel="alternate" hreflang="x-default" href="${url}en/">
${icon ? `<link rel="icon" href="${up}assets/icon.svg" type="image/svg+xml">\n` : ''}<link rel="stylesheet" href="${up}assets/site.css">
</head>
<body data-ui="${esc(JSON.stringify(t.ui))}">

<header class="top">
  <div class="wrap">
    <a class="brand" href="#top">${logo ? `<img src="${up}assets/logo.svg" alt="" width="28" height="28">` : ''}${esc(name)}</a>
    <nav aria-label="${esc(t.nav.label)}">
      <a class="opt" href="#features">${esc(t.nav.features)}</a>
      <a href="#start">${esc(t.nav.start)}</a>
      <a class="opt" href="#clients">${esc(t.nav.clients)}</a>
      <a class="opt" href="#security">${esc(t.nav.security)}</a>
      <a class="opt" href="${repo}">GitHub</a>
      <details class="lang">
        <summary aria-label="${esc(`${t.nav.language}: ${label}`)}">${label}</summary>
        <ul>
${each(pages, (l) => `          <li><a href="${up}${l.dir || (up ? '' : './')}" lang="${l.code}" hreflang="${l.code}" data-suggest="${esc(l.t.suggest.view)}" data-dismiss="${esc(l.t.suggest.dismiss)}"${l.code === code ? ' aria-current="page"' : ''}>${l.label}</a></li>`)}
        </ul>
      </details>
    </nav>
  </div>
</header>

<main id="top">
  <div class="wrap hero">
    <div>
      <h1><span>${esc(t.h1[0])}</span>${/^(zh|ja)/.test(code) ? '' : ' '}<span>${esc(t.h1[1])}</span></h1>
      <p class="lead">${md(t.lead)}</p>
      <div class="cta">
        <a class="btn primary" href="#start">${esc(t.cta.start)}</a>
        <a class="btn" href="${repo}">${esc(t.cta.source)}</a>
      </div>
    </div>

    <div class="demo" data-tabs="${esc(demo.label)}">
      <div class="stage">
        <div class="talk" data-tab="${esc(demo.deploy.tab)}">
          <div class="ask">${esc(demo.deploy.ask)}</div>
          <div class="call">${md(demo.deploy.call)}</div>
          <div class="out">${esc(demo.deploy.version)} a41c9e2 → 7f03bd8<br>${esc(demo.deploy.order)}</div>
          <div class="ask">${esc(demo.deploy.confirm)}</div>
          <div class="out">pay-1 <i>${esc(demo.deploy.ok)}</i><br>pay-2 <i>${esc(demo.deploy.ok)}</i></div>
        </div>
        <div class="talk" data-tab="${esc(demo.logs.tab)}">
          <div class="ask">${esc(demo.logs.ask)}</div>
          <div class="call">${md(demo.logs.call)}</div>
          <div class="out">${['14:02:11', '14:02:41', '14:03:11'].map(log).join('<br>')}</div>
          <p>${esc(demo.logs.answer)}</p>
        </div>
        <div class="talk" data-tab="${esc(demo.scan.tab)}">
          <div class="ask">${esc(demo.scan.ask)}</div>
          <div class="call">${md(demo.scan.call)}</div>
          <div class="out">shop-api <b>${esc(demo.scan.restarting)}</b><br>shop-web-1 <b>${esc(demo.scan.disk)}</b></div>
          <p>${esc(demo.scan.answer)}</p>
        </div>
      </div>
      <div class="foot">${esc(demo.note)}</div>
    </div>
  </div>

  <section id="how">
    <div class="wrap">
      ${head(t.how)}
      <div class="flow">
        <div class="node"><h3>${esc(t.how.client[0])}</h3><p>${esc(t.how.client[1])}</p></div>
        <div class="link">HTTPS</div>
        <div class="node mid"><h3>${esc(name)}</h3><p>${esc(t.how.relay)}</p></div>
        <div class="link">SSH</div>
        <div class="node"><h3>${esc(t.how.server[0])}</h3><p>${esc(t.how.server[1])}</p></div>
      </div>
    </div>
  </section>

  <section id="features">
    <div class="wrap">
      ${head(t.features)}
      <div class="feats">
${each(t.features.items, ([h, p]) => `        <div><h3>${esc(h)}</h3><p>${md(p)}</p></div>`)}
      </div>
    </div>
  </section>

  <section id="start">
    <div class="wrap split">
      ${head(t.start)}
      <ol class="steps">
${each(t.start.steps, ([h, p], i) => {
  const text = `<p>${md(p)}</p>`;
  const body = [
    CODE[i] && pre(CODE[i]),
    text,
    i === 3 && `<details><summary>${esc(t.start.example)}</summary><p>${md(t.start.importNote)}</p>${pre(IMPORT)}${pre(inventory(t.start.comment))}</details>`,
  ].filter(Boolean).join('\n          ');
  return `        <li>\n          <h3>${esc(h)}</h3>\n          ${body}\n        </li>`;
})}
      </ol>
    </div>
  </section>

  <section id="clients">
    <div class="wrap split">
      ${head(t.clients)}
      <div data-tabs="${esc(t.clients.label)}">
        <div class="panel" data-tab="Claude Code">
          <p class="muted">${md(t.clients.code)}</p>
          ${pre(`claude mcp add --transport http ops \\\n  https://blue.example.com/${t.clients.path}/mcp \\\n  --header "Authorization: Bearer ${t.clients.token}"`)}
        </div>
        <div class="panel" data-tab="claude.ai">
${each(t.clients.claude, (p) => `          <p>${md(p)}</p>`)}
        </div>
        <div class="panel" data-tab="${esc(t.clients.otherTab)}">
${each(t.clients.other, (p) => `          <p>${md(p)}</p>`)}
        </div>
      </div>
    </div>
  </section>

  <section id="tools">
    <div class="wrap split">
      ${head(t.tools)}
      <div>
${each(t.tools.groups, ({ h, items }, g) => `        <details>
          <summary>${esc(h)}</summary>
          <dl>
${each(items, (d, i) => `            <div><dt>${TOOLS[g][i].split(' ').map((x) => `<code>${x}</code>`).join('')}</dt><dd>${esc(d)}</dd></div>`)}
          </dl>
        </details>`)}
      </div>
    </div>
  </section>

  <section id="security">
    <div class="wrap split">
      ${head(t.security)}
      <ul class="safe">
${each(t.security.items, ([h, p]) => `        <li><b>${md(h)}</b>${md(p)}</li>`)}
      </ul>
    </div>
  </section>
</main>

<footer>
  <div class="wrap">
    <span>${esc(t.footer.license)}</span>
    <a href="${repo}#readme">${esc(t.footer.docs)}</a>
    <a href="${repo}">GitHub</a>
  </div>
</footer>

<script src="${up}assets/site.js"></script>
</body>
</html>
`;
}

for (const p of pages) {
  mkdirSync(new URL(`docs/${p.dir}`, root), { recursive: true });
  writeFileSync(new URL(`docs/${p.dir}index.html`, root), page(p));
}
console.log(`已生成 ${pages.length} 种语言`);
