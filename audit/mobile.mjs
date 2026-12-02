/**
 * mobile.mjs — мобильный аудит: переполнение, тап-таргеты, кегль,
 * посадка якорей под липкую шапку, «мелкий» текст.
 *
 *   node audit/mobile.mjs --url index.html
 *   node audit/mobile.mjs --url index.html --w 390 --h 844
 *
 * Без зависимостей: только Node 22+ и Edge/Chrome.
 */
import { spawn } from 'node:child_process';
import { readFileSync, rmSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, extname, resolve } from 'node:path';

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};

const PORT = Number(arg('port', 6300 + Math.floor(Math.random() * 100)));
const CDP_PORT = PORT + 400;
const PROFILE = arg('profile', `audit/.mob-${PORT}`);
const PAGE = arg('url', 'index.html');
const ONLY_W = Number(arg('w', 0));
const ONLY_H = Number(arg('h', 0));

const SIZES = ONLY_W
  ? [{ w: ONLY_W, h: ONLY_H || 844 }]
  : [
      { w: 390, h: 844, dpr: 3, mobile: true },
      { w: 360, h: 800, dpr: 3, mobile: true },
      { w: 320, h: 700, dpr: 2, mobile: true },
      { w: 768, h: 1024, dpr: 2, mobile: true },
      { w: 844, h: 390, dpr: 3, mobile: true },
    ];

const CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
];
const browser = CANDIDATES.find((p) => existsSync(p));
if (!browser) { console.error('Edge/Chrome не найден'); process.exit(2); }

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp',
  '.woff2': 'font/woff2', '.pdf': 'application/pdf', '.json': 'application/json; charset=utf-8',
};
const ROOT = resolve('.');
const EXTERNAL = /^https?:\/\//i.test(PAGE);

const server = createServer((req, res) => {
  try {
    const rel = decodeURIComponent(req.url.split('?')[0]);
    const file = join(ROOT, rel === '/' ? '/index.html' : rel);
    if (!file.startsWith(ROOT)) { res.writeHead(403).end(); return; }
    res.writeHead(200, { 'content-type': MIME[extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(readFileSync(file));
  } catch {
    // writeHead уже мог уйти: без проверки headersSent падаем на 404.
    if (!res.headersSent) res.writeHead(404);
    res.end('not found');
  }
});
if (!EXTERNAL) await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try { rmSync(PROFILE, { recursive: true, force: true }); } catch {}

const proc = spawn(browser, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars',
  `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${resolve(PROFILE)}`,
  '--no-first-run', 'about:blank',
], { stdio: 'ignore' });

async function devtools() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
      return (await r.json()).webSocketDebuggerUrl;
    } catch { await sleep(250); }
  }
  throw new Error('CDP не поднялся');
}

const ws = new WebSocket(await devtools());
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

let seq = 0;
const pending = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result);
  }
};
const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
  const id = ++seq;
  pending.set(id, { resolve: res, reject: rej });
  ws.send(JSON.stringify({ id, method, params, sessionId }));
});

const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
const S = (m, p) => send(m, p, sessionId);
await S('Page.enable');
await S('Runtime.enable');

const PROBE = String.raw`(() => {
  const out = { overflow: [], breaks: [], tiny: [], targets: [], anchors: [], notes: [] };
  const vw = window.innerWidth;

  // 1. Элементы, которые вылезают за вьюпорт и при этом не скроллятся сами.
  for (const el of document.querySelectorAll('body *')) {
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden') continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0) continue;
    if (r.right > vw + 1 || r.left < -1) {
      const canScroll = st.overflowX === 'auto' || st.overflowX === 'scroll';
      const parentScrolls = el.parentElement && ['auto','scroll'].includes(getComputedStyle(el.parentElement).overflowX);
      if (!canScroll && !parentScrolls) {
        out.overflow.push({ cls: (el.className||el.tagName).toString().slice(0,40),
          left: Math.round(r.left), right: Math.round(r.right), w: Math.round(r.width) });
      }
    }
  }

  // 2. Длинные неразрывные строки (URL, код) шире своего контейнера.
  for (const el of document.querySelectorAll('p, li, td, th, h1, h2, h3, h4, a, code, span')) {
    if (!el.offsetParent) continue;
    if (el.scrollWidth > el.clientWidth + 2 && getComputedStyle(el).overflowX === 'visible') {
      out.breaks.push({ cls: (el.className||el.tagName).toString().slice(0,32),
        scroll: el.scrollWidth, client: el.clientWidth, text: (el.textContent||'').trim().slice(0,45) });
    }
  }

  // 3. Текст мельче 12 px (на мобильном читается только с зумом).
  for (const el of document.querySelectorAll('p,li,span,a,td,th,code,strong,em,b,h1,h2,h3,h4,h5,h6')) {
    if (!el.offsetParent) continue;
    const t = (el.textContent||'').trim();
    if (t.length < 2) continue;
    const fs = parseFloat(getComputedStyle(el).fontSize);
    if (fs < 12) out.tiny.push({ cls:(el.className||el.tagName).toString().slice(0,30), px:Math.round(fs*10)/10, text:t.slice(0,32) });
  }

  // 4. Тап-таргеты меньше 44×44.
  for (const el of document.querySelectorAll('a[href],button,input,select,textarea,summary')) {
    if (!el.offsetParent) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (r.height < 44 || r.width < 24) {
      out.targets.push({ cls:(el.className||el.tagName).toString().slice(0,26),
        w:Math.round(r.width), h:Math.round(r.height), text:(el.textContent||'').trim().slice(0,22) });
    }
  }

  // 5. Якоря: липкая шапка перекрывает цель после перехода.
  const header = document.querySelector('.top');
  if (header) {
    const hh = header.getBoundingClientRect().height;
    for (const id of ['top','scale','findings','fixed','skills','plan','contact']) {
      const t = document.getElementById(id);
      if (!t) continue;
      const sm = getComputedStyle(t).scrollMarginTop;
      out.anchors.push({ id, headerH: Math.round(hh), scrollMarginTop: sm || '0px' });
    }
    out.notes.push('шапка: ' + Math.round(hh) + ' px');
  }

  // 6. Служебное: ширина документа, шрифт body, safe-area.
  out.docWidth = document.documentElement.scrollWidth;
  out.innerWidth = vw;
  out.bodyFont = getComputedStyle(document.body).fontSize;
  const cs = getComputedStyle(document.documentElement);
  out.notes.push('scroll-padding-top: ' + (cs.scrollPaddingTop || '0px'));

  // 7. Шапка действительно липнет? overflow-x на body ломает sticky.
  window.scrollTo({ top: 1200, behavior: 'instant' });
  const sticky = document.querySelector('.top');
  out.stickyTop = sticky ? Math.round(sticky.getBoundingClientRect().top) : null;
  out.stickyPosition = sticky ? getComputedStyle(sticky).position : null;
  window.scrollTo({ top: 0, behavior: 'instant' });

  // 8. Меню на телефоне: должна быть либо видимая навигация, либо гармошка.
  const nav = document.querySelector('.top__nav');
  const menu = document.querySelector('.menu');
  const menuBtn = document.querySelector('.menu__btn');
  out.navDisplay = nav ? getComputedStyle(nav).display : null;
  out.navLinksVisible = nav
    ? [...nav.querySelectorAll('a')].filter(a => a.getBoundingClientRect().height > 0).length
    : 0;
  const menuVisible = !!(menu && getComputedStyle(menu).display !== 'none');
  const btnBox = menuVisible && menuBtn ? menuBtn.getBoundingClientRect() : null;
  out.menuVisible = menuVisible;
  out.menuBtn = btnBox ? { w: Math.round(btnBox.width), h: Math.round(btnBox.height) } : null;
  // Раскрываем и считаем видимые пункты — проверяем, что меню работает.
  let menuLinks = 0;
  if (menuVisible) {
    menu.open = true;
    menuLinks = [...menu.querySelectorAll('.menu__panel a')]
      .filter(a => a.getBoundingClientRect().height > 0).length;
    menu.open = false;
  }
  out.menuLinks = menuLinks;
  return out;
})()`;

/* Геометрия мобильных блоков и наложения текста: проверяем то,
   что видно глазами, числом. */
const LAYOUT_PROBE = String.raw`(() => {
  const vw = window.innerWidth;
  const rect = (el) => {
    const r = el.getBoundingClientRect();
    return { t: Math.round(r.top), l: Math.round(r.left), r: Math.round(r.right), b: Math.round(r.bottom) };
  };

  // Таблица-карточки: подпись колонки есть, ничего не наезжает.
  const rows = [...document.querySelectorAll('.cmp tbody tr')].map((tr) => {
    const th = tr.querySelector('th');
    const tds = [...tr.querySelectorAll('td')];
    const labels = tds.map((td) => getComputedStyle(td, '::before').content.replace(/^"|"$/g, ''));
    const trR = rect(tr);
    return {
      metric: (th.textContent || '').trim().slice(0, 22),
      labels,
      th: rect(th),
      tds: tds.map(rect),
      width: trR.r - trR.l,
      overflowRight: trR.r > vw + 1,
      // наезжают ли строки друг на друга
      stacked: tds.every((td, i) => i === 0 || rect(td).t >= rect(tds[i - 1]).b - 1),
    };
  });

  // Кнопки и ссылки: полная ширина, высота ≥ 44.
  const btn = document.querySelector('.hero__actions .btn');
  const contactCard = document.querySelector('.contact__card a');

  // Перекрытие текстовых блоков: как в check.mjs, но для телефона.
  const boxes = [...document.querySelectorAll('h1,h2,h3,h4,p,table,pre,.bug,.fix,.proof,.tl,.scale,.contact__card,.cmp tr')]
    .filter((n) => n.offsetParent)
    .map((n) => ({ n, r: n.getBoundingClientRect(), cls: (n.className || n.tagName).toString().slice(0, 20) }));
  const overlaps = [];
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const A = boxes[i], B = boxes[j];
      if (A.n.contains(B.n) || B.n.contains(A.n)) continue;
      const ox = Math.min(A.r.right, B.r.right) - Math.max(A.r.left, B.r.left);
      const oy = Math.min(A.r.bottom, B.r.bottom) - Math.max(A.r.top, B.r.top);
      if (ox > 4 && oy > 4) overlaps.push({ a: A.cls, b: B.cls });
    }
  }

  // Раскрытое меню: панель внутри экрана и не перекрывает шапку.
  const menu = document.querySelector('.menu');
  let panel = null;
  if (menu && getComputedStyle(menu).display !== 'none') {
    menu.open = true;
    const p = menu.querySelector('.menu__panel');
    const r = p.getBoundingClientRect();
    panel = {
      ...rect(p),
      width: Math.round(r.width),
      insideX: r.left >= -1 && r.right <= vw + 1,
      insideY: r.bottom <= window.innerHeight + 1,
      linkHeights: [...p.querySelectorAll('a')].map((a) => Math.round(a.getBoundingClientRect().height)),
    };
    menu.open = false;
  }

  return {
    vw,
    rows,
    rowCount: rows.length,
    btnW: btn ? Math.round(btn.getBoundingClientRect().width) : null,
    btnH: btn ? Math.round(btn.getBoundingClientRect().height) : null,
    contactCardH: contactCard ? Math.round(contactCard.getBoundingClientRect().height) : null,
    overlaps: overlaps.slice(0, 6),
    overlapCount: overlaps.length,
    panel,
  };
})()`;

/* Поведение меню: открытие, закрытие по Esc, закрытие после выбора пункта. */
const MENU_BEHAVIOUR = String.raw`(() => {
  const menu = document.querySelector('.menu');
  if (!menu || getComputedStyle(menu).display === 'none') return { skipped: true };
  const summary = menu.querySelector('.menu__btn');
  const out = {};

  summary.click();
  out.opensOnClick = menu.open === true;

  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  out.closesOnEsc = menu.open === false;

  summary.click();
  out.reopened = menu.open === true;
  const link = menu.querySelector('.menu__panel a');
  link.click();
  out.closesOnPick = menu.open === false;

  return out;
})()`;

const ANCHOR_PROBE = String.raw`(() => {
  // scroll-behavior: smooth прокручивает асинхронно, поэтому поведение
  // задаём явно: иначе замер сразу после вызова меряет ещё старое место.
  const res = [];
  for (const id of ['scale','findings','fixed','skills','plan','contact']) {
    const t = document.getElementById(id);
    if (!t) continue;
    t.scrollIntoView({ behavior: 'instant', block: 'start' });
    const r = t.getBoundingClientRect();
    const head = document.querySelector('.top');
    const hh = head ? head.getBoundingClientRect().height : 0;
    const firstText = t.querySelector('p,h2,h3');
    const tr = firstText ? firstText.getBoundingClientRect() : null;
    res.push({ id, topAfterScroll: Math.round(r.top), headerH: Math.round(hh),
      coveredBy: Math.round(hh - r.top),
      firstTextCovered: tr ? Math.round(hh - tr.top) : 0 });
  }
  window.scrollTo({ top: 0, behavior: 'instant' });
  return res;
})()`;

let failures = 0;

for (const size of SIZES) {
  await S('Emulation.setDeviceMetricsOverride', {
    width: size.w, height: size.h, deviceScaleFactor: size.dpr || 1, mobile: !!size.mobile,
  });
  await S('Page.navigate', { url: EXTERNAL ? PAGE : `http://127.0.0.1:${PORT}/${PAGE}` });
  // Внешней странице нужно больше времени: шрифты и картинки идут по сети.
  await sleep(EXTERNAL ? 6000 : 1600);

  const { result } = await S('Runtime.evaluate', { expression: PROBE, returnByValue: true });
  const d = result.value;
  const { result: ares } = await S('Runtime.evaluate', { expression: ANCHOR_PROBE, returnByValue: true });
  const anchors = ares.value;
  const { result: lres } = await S('Runtime.evaluate', { expression: LAYOUT_PROBE, returnByValue: true });
  const L = lres.value;
  const { result: mres } = await S('Runtime.evaluate', { expression: MENU_BEHAVIOUR, returnByValue: true });
  const M = mres.value;

  const bad = [];
  if (d.overflow.length) bad.push(`вылезает за экран: ${d.overflow.length}`);
  if (d.breaks.length) bad.push(`рвёт контейнер: ${d.breaks.length}`);
  if (d.tiny.length) bad.push(`текст <12px: ${d.tiny.length}`);
  if (d.targets.length) bad.push(`таргетов <44px: ${d.targets.length}`);
  const covered = anchors.filter((a) => a.coveredBy > 2);
  if (covered.length) bad.push(`якорей под шапкой: ${covered.map((c) => c.id).join(',')}`);
  if (d.docWidth > d.innerWidth + 1) bad.push(`горизонтальный скролл: ${d.docWidth} > ${d.innerWidth}`);
  // Навигация: на широком экране — ссылки, на узком — видимая гармошка.
  const needsMenu = size.w <= 900;
  if (needsMenu) {
    if (!d.menuVisible) bad.push('нет мобильного меню');
    else if (d.menuLinks < 6) bad.push(`в меню ${d.menuLinks} пунктов вместо 6`);
    else if (d.menuBtn && (d.menuBtn.h < 44 || d.menuBtn.w < 44)) {
      bad.push(`кнопка меню ${d.menuBtn.w}×${d.menuBtn.h}`);
    }
  } else if (d.navLinksVisible < 6) {
    bad.push(`в шапке ${d.navLinksVisible} ссылок вместо 6`);
  }
  if (bad.length) failures++;

  // Таблица в карточном режиме и раскрытое меню — только на узких экранах.
  const cardMode = size.w <= 600;
  if (cardMode) {
    const brokenRows = L.rows.filter((r) => r.overflowRight || !r.stacked || r.labels.some((s) => !s));
    if (brokenRows.length) {
      failures++;
      bad.push(`таблица-карточки: ${brokenRows.length} строк из ${L.rowCount}`);
    }
  }
  if (L.panel) {
    if (!L.panel.insideX || !L.panel.insideY) {
      failures++;
      bad.push(`меню-панель вне экрана: ${JSON.stringify(L.panel)}`);
    }
    const shortLinks = L.panel.linkHeights.filter((h) => h < 44);
    if (shortLinks.length) {
      failures++;
      bad.push(`пункты меню ниже 44 px: ${shortLinks.length}`);
    }
  }
  if (L.overlapCount) {
    failures++;
    bad.push(`наложений: ${L.overlapCount}`);
  }
  if (M && !M.skipped) {
    const broken = Object.keys(M).filter((k) => M[k] !== true);
    if (broken.length) {
      failures++;
      bad.push('меню не работает: ' + broken.join(','));
    }
  }

  console.log(`\n=== ${PAGE} @ ${size.w}×${size.h}${size.dpr ? ' @' + size.dpr + 'x' : ''} ===`);
  console.log(`   body: ${d.bodyFont} · ${d.notes.join(' · ')}`);
  console.log(`   шапка: ${d.stickyPosition} top ${d.stickyTop} px · меню: ${d.menuVisible ? `${d.menuBtn.w}×${d.menuBtn.h}, ${d.menuLinks} пунктов` : 'нет'} · ссылок в шапке: ${d.navLinksVisible}`);
  console.log(`   ${bad.length ? 'FAIL: ' + bad.join(' · ') : 'PASS'}`);
  if (d.overflow.length) console.log('   overflow: ' + JSON.stringify(d.overflow.slice(0, 6)));
  if (d.breaks.length) console.log('   breaks: ' + JSON.stringify(d.breaks.slice(0, 6)));
  if (d.tiny.length) console.log('   tiny: ' + JSON.stringify(d.tiny.slice(0, 8)));
  if (d.targets.length) console.log('   targets: ' + JSON.stringify(d.targets.slice(0, 8)));
  if (covered.length) console.log('   anchors: ' + JSON.stringify(covered));
  if (L.overlaps.length) console.log('   наложения: ' + JSON.stringify(L.overlaps));
  if (cardMode && L.rows.length) {
    const r = L.rows[0];
    console.log(`   таблица-карточки: ${L.rowCount} строк, первая «${r.metric}» [${r.labels.join(' | ')}], ширина ${r.width} px`);
  }
  if (L.panel) console.log(`   меню-панель: ${L.panel.width} px, x ${L.panel.l}…${L.panel.r}, пункты ${L.panel.linkHeights.join('/')} px`);
  if (L.btnW !== null) console.log(`   кнопка ${L.btnW}×${L.btnH} px · ссылка-контакт ${L.contactCardH} px`);
}

console.log(failures === 0 ? '\nMOBILE: PASS' : `\nMOBILE: FAIL (${failures})`);

try { proc.kill(); } catch {}
try { server.close(); } catch {}
try { rmSync(PROFILE, { recursive: true, force: true }); } catch {}
process.exit(failures === 0 ? 0 : 1);
