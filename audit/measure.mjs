/**
 * measure.mjs — снимает метрики страницы через Chrome DevTools Protocol.
 *
 *   node audit/measure.mjs --url https://example.com/ --out audit/measurements.json
 *
 * Нужен только Node 22+ и установленный Edge или Chrome. Без зависимостей.
 * Все числа в резюме сняты этим скриптом: его можно перезапустить и сравнить.
 */
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};

const URL_ = arg('url');
if (!URL_) {
  console.error('usage: node audit/measure.mjs --url <url> [--out file] [--width 1440] [--height 900]');
  process.exit(2);
}
const OUT = arg('out', 'audit/measurements.json');
const W = Number(arg('width', 1440));
const H = Number(arg('height', 900));
const PORT = Number(arg('port', 9411));
// Абсолютный путь обязателен: с относительным --user-data-dir CDP не стартует.
const PROFILE = resolve(arg('profile', 'audit/.chrome'));

const CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];
const browser = arg('browser') || CANDIDATES.find((p) => existsSync(p));
if (!browser) {
  console.error('Chrome или Edge не найден');
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try { rmSync(PROFILE, { recursive: true, force: true }); } catch {}
mkdirSync(PROFILE, { recursive: true });

const proc = spawn(
  browser,
  [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${PROFILE}`,
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

async function devtoolsUrl() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      return (await r.json()).webSocketDebuggerUrl;
    } catch {
      await sleep(250);
    }
  }
  throw new Error('CDP не поднялся');
}

const ws = new WebSocket(await devtoolsUrl());
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = rej;
});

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
const send = (method, params = {}, sessionId) =>
  new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });

const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
const S = (m, p) => send(m, p, sessionId);

await S('Page.enable');
await S('Runtime.enable');
await S('Network.enable');
await S('Network.setCacheDisabled', { cacheDisabled: true });
await S('Emulation.setDeviceMetricsOverride', {
  width: W,
  height: H,
  deviceScaleFactor: 1,
  mobile: W < 700,
});
await S('Page.navigate', { url: URL_ });
await sleep(Number(arg('wait', 12000)));

const EXPR = String.raw`(() => {
  const kb = n => Math.round((n || 0) / 1024);
  const res = performance.getEntriesByType('resource');
  const nav = performance.getEntriesByType('navigation')[0] || {};
  const q = s => document.querySelector(s);
  const meta = n => {
    const e = q('meta[name="' + n + '"]') || q('meta[property="' + n + '"]');
    return e ? (e.content || '') : null;
  };

  const byInitiator = {};
  let total = 0;
  for (const r of res) {
    const k = r.initiatorType || 'other';
    const b = r.transferSize || 0;
    byInitiator[k] = (byInitiator[k] || 0) + b;
    total += b;
  }
  const assets = res.map(r => ({
    file: (r.name || '').split('?')[0].split('/').pop().slice(0, 60),
    type: r.initiatorType || 'other',
    KB: kb(r.transferSize),
  })).sort((a, b) => b.KB - a.KB);

  const imgs = [...document.images];
  const links = [...document.querySelectorAll('a')];
  const btns = [...document.querySelectorAll('button')];
  const unnamed = e => !(e.textContent || '').trim()
    && !e.querySelector('img,svg')
    && !e.getAttribute('aria-label')
    && !e.getAttribute('title');

  const ids = {};
  for (const e of document.querySelectorAll('[id]')) ids[e.id] = (ids[e.id] || 0) + 1;

  const hs = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')]
    .map(h => ({ l: +h.tagName[1], t: (h.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 50) }));
  const skips = [];
  let prev = 0;
  for (const h of hs) {
    if (prev && h.l > prev + 1) skips.push('h' + prev + '→h' + h.l + ': ' + h.t);
    prev = h.l;
  }

  const focusables = [...document.querySelectorAll('a[href],button,input,select,textarea,[tabindex]')];
  const biggest = imgs
    .map(i => ({
      src: (i.currentSrc || i.src || '').split('?')[0].split('/').pop().slice(0, 60),
      w: i.naturalWidth,
      h: i.naturalHeight,
    }))
    .sort((a, b) => (b.w * b.h) - (a.w * a.h))[0] || null;

  return {
    url: location.href,
    title: document.title,
    titleLen: document.title.length,
    descriptionLen: (meta('description') || '').length,
    lang: document.documentElement.lang || null,
    viewport: meta('viewport'),
    canonical: q('link[rel=canonical]') ? q('link[rel=canonical]').href : null,
    ogImage: meta('og:image'),

    requests: res.length,
    totalKB: kb(total),
    totalMB: Math.round(total / 1024 / 1024 * 10) / 10,
    byInitiatorKB: Object.fromEntries(Object.entries(byInitiator).map(([k, v]) => [k, kb(v)])),
    imagesKB: kb(res
      .filter(r => /\.(jpe?g|png|webp|avif|gif|svg)/i.test((r.name || '').split('?')[0]))
      .reduce((s, r) => s + (r.transferSize || 0), 0)),
    imagesCount: imgs.length,
    biggestImage: biggest,
    topAssets: assets.slice(0, 8),

    domContentLoaded: Math.round(nav.domContentLoadedEventEnd || 0),
    loadEvent: Math.round(nav.loadEventEnd || 0),
    domNodes: document.querySelectorAll('*').length,
    docHeight: document.documentElement.scrollHeight,

    h1: hs.filter(h => h.l === 1).length,
    h1texts: hs.filter(h => h.l === 1).map(h => h.t).slice(0, 24),
    headings: hs.length,
    headingSkips: skips,

    imgTotal: imgs.length,
    imgsNoAlt: imgs.filter(i => !i.hasAttribute('alt')).length,
    imgsNoAltClass: imgs.filter(i => !i.hasAttribute('alt'))
      .map(i => i.className || i.src.slice(-40)).slice(0, 6),

    links: links.length,
    linksNoName: links.filter(unnamed).length,
    buttons: btns.length,
    buttonsNoName: btns.filter(unnamed).length,
    duplicateIds: Object.entries(ids).filter(([, v]) => v > 1).map(([k, v]) => k + ' ×' + v),
    positiveTabindex: focusables.filter(e => e.tabIndex > 0).length,
    skipLink: !!q('a[href^="#main"],a[href^="#content"],a[href][class*=skip]'),
    landmarks: {
      main: !!q('main'),
      nav: document.querySelectorAll('nav').length,
      header: !!q('header'),
      footer: !!q('footer'),
    },

    overflowX: document.documentElement.scrollWidth > window.innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,

    lazyImages: imgs.filter(i => i.loading === 'lazy').length,
    loadedBeforeScroll: imgs.filter(i => i.complete && i.naturalWidth > 0).length,
    loadedBelowFold: imgs
      .filter(i => i.complete && i.naturalWidth > 0 && i.getBoundingClientRect().top > window.innerHeight)
      .map(i => Math.round(i.getBoundingClientRect().top)),
  };
})()`;

const { result } = await S('Runtime.evaluate', { expression: EXPR, returnByValue: true });
const data = {
  measuredAt: new Date().toISOString(),
  viewport: { width: W, height: H },
  ...result.value,
};

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(data, null, 2), 'utf8');
console.log(JSON.stringify(data, null, 2));

try { proc.kill(); } catch {}
process.exit(0);
