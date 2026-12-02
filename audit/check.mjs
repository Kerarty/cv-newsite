/**
 * check.mjs — проверяет собранную страницу: контраст, длины строк,
 * наложения блоков, наличие alt, тап-таргеты, переполнение.
 *
 *   node audit/check.mjs --url index.html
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

const PORT = Number(arg('port', 6150 + Math.floor(Math.random() * 100)));
const CDP_PORT = PORT + 400;
const PROFILE = arg('profile', `audit/.check-${PORT}`);
const PAGES = [arg('url', 'index.html')];
const SIZES = [{ w: 1440, h: 900 }, { w: 1024, h: 768 }, { w: 768, h: 1024 }, { w: 390, h: 844 }, { w: 320, h: 700 }];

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
// Внешний URL проверяем напрямую, локальный — через свой сервер.
const EXTERNAL = /^https?:\/\//i.test(arg('url', 'index.html'));

const server = createServer((req, res) => {
  try {
    const rel = decodeURIComponent(req.url.split('?')[0]);
    const file = join(ROOT, rel === '/' ? '/index.html' : rel);
    if (!file.startsWith(ROOT)) { res.writeHead(403).end(); return; }
    const data = readFileSync(file);
    res.writeHead(200, { 'content-type': MIME[extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
  } catch {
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
const send = (method, params = {}, sessionId) => new Promise((resolve_, reject) => {
  const id = ++seq;
  pending.set(id, { resolve: resolve_, reject });
  ws.send(JSON.stringify({ id, method, params, sessionId }));
});

const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
const S = (m, p) => send(m, p, sessionId);

await S('Page.enable');
await S('Runtime.enable');

const EXPR = String.raw`(() => {
  const parse = (s) => {
    if (!s) return null;
    const m = s.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const parts = m[1].split(',').map(v => parseFloat(v.trim()));
    if (parts.length < 3 || parts.some(v => isNaN(v))) return null;
    if (parts.length === 4 && parts[3] === 0) return null;
    return [parts[0], parts[1], parts[2]];
  };
  const lum = (c) => {
    const [r, g, b] = c.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const bgOf = (el) => {
    let e = el;
    while (e) {
      const raw = getComputedStyle(e).backgroundColor;
      const m = (raw || '').match(/rgba?\(([^)]+)\)/);
      if (m) {
        const parts = m[1].split(',').map(v => parseFloat(v.trim()));
        const alpha = parts.length === 4 ? parts[3] : 1;
        // Полупрозрачную плашку пропускаем: она не формирует непрозрачный фон,
        // а «просвечивает» родителем. Иначе контраст считается против белого.
        if (alpha >= 0.85) {
          return [parts[0], parts[1], parts[2]];
        }
      }
      e = e.parentElement;
    }
    return [255, 255, 255];
  };

  const out = { low: [], warnings: [], longLines: [], overlaps: [], smallTargets: [], unnamedControls: [], issues: [] };
  let examined = 0;

  for (const e of document.querySelectorAll('p,h1,h2,h3,h4,li,span,a,td,th,code,strong,caption,button')) {
    if (!e.offsetParent) continue;
    const txt = (e.textContent || '').trim();
    if (txt.length < 3) continue;
    const st = getComputedStyle(e);
    const fg = parse(st.color);
    if (!fg) continue;
    examined++;
    const bg = bgOf(e);
    const L1 = lum(fg), L2 = lum(bg);
    const cr = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
    const size = parseFloat(st.fontSize);
    const bold = parseInt(st.fontWeight, 10) >= 700;
    const need = (size >= 24 || (bold && size >= 18.66)) ? 3 : 4.5;
    const rec = {
      text: txt.slice(0, 40), ratio: Math.round(cr * 100) / 100, need,
      fontSize: Math.round(size), cls: (e.className || e.tagName).toString().slice(0, 26),
      fg: st.color, bg: 'rgb(' + bg.map(Math.round).join(',') + ')',
    };
    if (cr < need - 0.01) out.low.push(rec);
    else if (cr < need + 0.5) out.warnings.push(rec);
  }

  for (const p of document.querySelectorAll('p, li')) {
    if (!p.offsetParent) continue;
    const fs = parseFloat(getComputedStyle(p).fontSize);
    const w = p.getBoundingClientRect().width;
    const chars = Math.round(w / (fs * 0.5));
    if (chars > 95) out.longLines.push({ cls: (p.className || 'p').slice(0, 22), chars, fontSize: Math.round(fs) });
  }

  const boxes = [...document.querySelectorAll('h1,h2,h3,h4,p,table,.bug,.fix,.proof,.tl,.scale,.contact__card')]
    .filter(n => n.offsetParent)
    .map(n => ({ n, r: n.getBoundingClientRect(), cls: (n.className || n.tagName).toString().slice(0, 22) }));
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const A = boxes[i], B = boxes[j];
      if (A.n.contains(B.n) || B.n.contains(A.n)) continue;
      const ox = Math.min(A.r.right, B.r.right) - Math.max(A.r.left, B.r.left);
      const oy = Math.min(A.r.bottom, B.r.bottom) - Math.max(A.r.top, B.r.top);
      if (ox > 4 && oy > 4) out.overlaps.push({ a: A.cls, b: B.cls, overlapX: Math.round(ox), overlapY: Math.round(oy) });
    }
  }

  for (const e of document.querySelectorAll('a[href],button,input,select,textarea')) {
    if (!e.offsetParent) continue;
    const r = e.getBoundingClientRect();
    if (r.height > 0 && r.height < 43.5 && !e.closest('p,li')) {
      out.smallTargets.push({ cls: (e.className || e.tagName).toString().slice(0, 24), h: Math.round(r.height), text: (e.textContent || '').trim().slice(0, 20) });
    }
    const name = (e.textContent || '').trim() || e.getAttribute('aria-label') || e.getAttribute('title') || e.querySelector('img[alt]');
    if (!name) out.unnamedControls.push(e.outerHTML.slice(0, 90));
  }

  if (document.documentElement.scrollWidth > window.innerWidth + 1) {
    out.issues.push('горизонтальное переполнение: ' + document.documentElement.scrollWidth + ' > ' + window.innerWidth);
  }
  const h1 = document.querySelectorAll('h1').length;
  if (h1 !== 1) out.issues.push('заголовков h1: ' + h1);

  let prev = 0;
  for (const h of document.querySelectorAll('h1,h2,h3,h4,h5,h6')) {
    const l = +h.tagName[1];
    if (prev && l > prev + 1) out.issues.push('пропуск уровня: h' + prev + ' → h' + l);
    prev = l;
  }

  const noAlt = [...document.images].filter(i => !i.hasAttribute('alt')).length;
  if (noAlt) out.issues.push('изображений без alt: ' + noAlt);

  out.examined = examined;
  out.lowCount = out.low.length;
  out.warnCount = out.warnings.length;
  out.overlapCount = out.overlaps.length;
  out.smallTargetCount = out.smallTargets.length;
  out.unnamedCount = out.unnamedControls.length;
  out.low = out.low.slice(0, 12);
  out.warnings = out.warnings.slice(0, 6);
  out.overlaps = out.overlaps.slice(0, 8);
  out.smallTargets = out.smallTargets.slice(0, 8);
  out.longLines = out.longLines.slice(0, 8);
  return out;
})()`;

let failures = 0;

for (const page of PAGES) {
  for (const size of SIZES) {
    await S('Emulation.setDeviceMetricsOverride', {
      width: size.w, height: size.h, deviceScaleFactor: 1, mobile: size.w < 700,
    });
    await S('Page.navigate', { url: EXTERNAL ? page : `http://127.0.0.1:${PORT}/${page}` });
    // Внешней странице нужно больше времени: шрифты и картинки идут по сети.
    await sleep(EXTERNAL ? 6000 : 1600);
    const { result } = await S('Runtime.evaluate', { expression: EXPR, returnByValue: true });
    const d = result.value;

    const bad = [];
    if (d.lowCount) bad.push(`контраст ниже нормы: ${d.lowCount}`);
    if (d.overlapCount) bad.push(`наложений: ${d.overlapCount}`);
    if (d.smallTargetCount) bad.push(`микро-таргетов: ${d.smallTargetCount}`);
    if (d.unnamedCount) bad.push(`контролов без имени: ${d.unnamedCount}`);
    if (d.issues.length) bad.push(...d.issues);
    if (bad.length) failures++;

    console.log(`\n=== ${page} @ ${size.w}×${size.h} ===`);
    console.log(`   проверено текстовых узлов: ${d.examined}`);
    console.log(`   ${bad.length ? 'FAIL: ' + bad.join(' · ') : 'PASS'}`);
    if (d.low.length) console.log('   ' + JSON.stringify(d.low, null, 1));
    if (d.overlaps.length) console.log('   наложения: ' + JSON.stringify(d.overlaps));
    if (d.smallTargets.length) console.log('   таргеты: ' + JSON.stringify(d.smallTargets));
    if (d.longLines.length) console.log('   длинные строки: ' + JSON.stringify(d.longLines));
    if (d.warnings.length) console.log(`   близко к порогу: ${d.warnCount} ${JSON.stringify(d.warnings)}`);
  }
}

console.log(failures === 0 ? '\nCHECK: PASS' : `\nCHECK: FAIL (${failures})`);

try { proc.kill(); } catch {}
try { server.close(); } catch {}
try { rmSync(PROFILE, { recursive: true, force: true }); } catch {}
process.exit(failures === 0 ? 0 : 1);
