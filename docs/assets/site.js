(() => {
// 界面文字由 site/build.mjs 写在 <body data-ui> 里
const ui = JSON.parse(document.body.dataset.ui);
document.documentElement.classList.add('js');

// 选项卡：没有 JavaScript 时所有内容依次显示
document.querySelectorAll('[data-tabs]').forEach((box, n) => {
  const panels = [...box.querySelectorAll('[data-tab]')];
  const bar = document.createElement('div');
  bar.className = 'tabs';
  bar.setAttribute('role', 'tablist');
  bar.setAttribute('aria-label', box.dataset.tabs);
  const select = (i, focus) => {
    panels.forEach((p, j) => {
      p.hidden = i !== j;
      buttons[j].setAttribute('aria-selected', i === j);
      buttons[j].tabIndex = i === j ? 0 : -1;
    });
    if (focus) buttons[i].focus();
  };
  const buttons = panels.map((p, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.id = `tab-${n}-${i}`;
    b.textContent = p.dataset.tab;
    b.setAttribute('role', 'tab');
    p.id = `panel-${n}-${i}`;
    p.setAttribute('role', 'tabpanel');
    p.setAttribute('aria-labelledby', b.id);
    b.setAttribute('aria-controls', p.id);
    b.onclick = () => select(i);
    b.onkeydown = e => {
      const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (step) { e.preventDefault(); select((i + step + panels.length) % panels.length, true); }
    };
    bar.append(b);
    return b;
  });
  box.prepend(bar);
  select(0);
});

// 复制按钮
if (navigator.clipboard) document.querySelectorAll('pre').forEach(pre => {
  const box = document.createElement('div');
  box.className = 'code';
  pre.replaceWith(box);
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'copy';
  b.textContent = ui.copy;
  b.setAttribute('aria-live', 'polite');
  b.onclick = async () => {
    try { await navigator.clipboard.writeText(pre.textContent); b.textContent = ui.copied; }
    catch { b.textContent = ui.failed; }
    setTimeout(() => { b.textContent = ui.copy; }, 1600);
  };
  box.append(pre, b);
});

// 语言：记住手动选择；没选过且浏览器语言不同时，提示一次，不自动跳转
const menu = document.querySelector('.lang');
const store = {
  get() { try { return localStorage.getItem('lang'); } catch { return null; } },
  set(v) { try { localStorage.setItem('lang', v); } catch { /* 隐私模式 */ } },
};
const links = [...menu.querySelectorAll('a')];
const go = a => { store.set(a.lang); a.hash = location.hash; };
links.forEach(a => a.addEventListener('click', () => go(a)));
document.addEventListener('click', e => { if (!menu.contains(e.target)) menu.open = false; });
menu.addEventListener('keydown', e => {
  if (e.key === 'Escape') { menu.open = false; menu.querySelector('summary').focus(); }
});

const match = want => {
  const w = want.toLowerCase();
  if (/^zh\b/.test(w)) return links.find(a => a.lang === (/hant|tw|hk|mo/.test(w) ? 'zh-TW' : 'zh-CN'));
  return links.find(a => a.lang.toLowerCase().split('-')[0] === w.split('-')[0]);
};
const best = (navigator.languages || [navigator.language]).map(match).find(Boolean);
if (!store.get() && best && best.lang !== document.documentElement.lang) {
  const bar = document.createElement('div');
  bar.className = 'suggest';
  bar.lang = best.lang;
  const row = document.createElement('div');
  row.className = 'wrap';
  const a = document.createElement('a');
  a.href = best.href;
  a.lang = best.lang;
  a.textContent = best.dataset.suggest;
  a.addEventListener('click', () => go(a));
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = best.dataset.dismiss;
  close.onclick = () => { store.set(document.documentElement.lang); bar.remove(); };
  row.append(a, close);
  bar.append(row);
  document.body.prepend(bar);
}
})();
