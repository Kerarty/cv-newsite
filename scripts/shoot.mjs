/**
 * shoot.mjs — снимает скриншоты страницы через DevTools Protocol.
 *
 *   node scripts/shoot.mjs --w 1440 --h 900 --out shots/1440.png
 *   node scripts/shoot.mjs --w 390  --h 844 --full --out shots/full-390.png
 *   node scripts/shoot.mjs --pdf resume.pdf --url print.html
 *
 * Поднимает локальный сервер сам, находит Edge или Chrome, без зависимостей.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { join, extname, resolve, dirname, normalize } from 'node:path';

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const flag = (name) => argv.includes('--' + name);

const ROOT = resolve('.');
const W = Number(arg('w', 1440));
const H = Number(arg('h', 900));
const FULL = flag('full');
const OUT = arg('out', `shots/${W}.png`);
const PDF = arg('pdf');
const PAGE = arg('url', 'index.html');
const PORT = Number(arg('port', 4600 + Math.floor(Math.random() * 200)));
const CDP_PORT = PORT + 500;
const PROFILE = resolve(arg('profile', `.shoot-profile-${PORT}`));
const WAIT = Number(arg('wait', 2600));
// Плотность пикселей: полный скриншот 390 px при DPR 2 весит ~2,8 МБ.
// Для репозитория про экономию веса снимаем в 1x.
const DPR = Number(arg('dpr', W < 700 ? 2 : 1));

const CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
];
const browser = CANDIDATES.find((p) => existsSync(p));
if (!browser) { console.error('Chrome или Edge не найден'); process.exit(2); }

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.pdf': 'application/pdf',
  '.json': 'application/json; charset=utf-8',
};

const server = createServer(async (req, res) => {
  try {
    const url = decodeURIComponent(req.url.split('?')[0]);
    const rel = normalize(url === '/' ? '/index.html' : url).replace(/^(\.\.[/\\])+/, '');
    const file = join(ROOT, rel);
    if (!file.startsWith(ROOT)) { res.writeHead(403).end(); return; }
    const data = readFileSync(file);
    res.writeHead(200, { 'content-type': MIME[extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404).end('not found');
  }
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try { rmSync(PROFILE, { recursive: true, force: true }); } catch {}
mkdirSync(PROFILE, { recursive: true });

const proc = spawn(browser, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars',
  '--force-color-profile=srgb',
  `--remote-debugging-port=${CDP_PORT}`,
  `--user-data-dir=${PROFILE}`,
  '--no-first-run', '--no-default-browser-check', 'about:blank',
], { stdio: 'ignore' });

async function devtoolsUrl() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
      return (await r.json()).webSocketDebuggerUrl;
    } catch { await sleep(250); }
  }
  throw new Error('CDP не поднялся');
}

const ws = new WebSocket(await devtoolsUrl());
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
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = ++seq;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params, sessionId }));
});

const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
const S = (m, p) => send(m, p, sessionId);

await S('Page.enable');
await S('Runtime.enable');
await S('Emulation.setDeviceMetricsOverride', {
  width: W, height: H, deviceScaleFactor: DPR, mobile: W < 700,
});
// Снимаем в покое: без анимаций входа, чтобы кадр был стабильным.
await S('Emulation.setEmulatedMedia', {
  features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
});

const url = `http://127.0.0.1:${PORT}/${PAGE}`;
await S('Page.navigate', { url });
await sleep(WAIT);

if (PDF) {
  const { data } = await S('Page.printToPDF', {
    printBackground: true,
    preferCSSPageSize: true,
    marginTop: 0.4, marginBottom: 0.4, marginLeft: 0.4, marginRight: 0.4,
  });
  mkdirSync(dirname(PDF), { recursive: true });
  writeFileSync(PDF, Buffer.from(data, 'base64'));
  console.log('PDF:', PDF);
} else {
  let clip;
  if (FULL) {
    const { result } = await S('Runtime.evaluate', {
      expression: 'Math.max(document.documentElement.scrollHeight, document.body.scrollHeight)',
      returnByValue: true,
    });
    clip = { x: 0, y: 0, width: W, height: result.value, scale: 1 };
  }
  const { data } = await S('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: FULL,
    ...(clip ? { clip } : {}),
  });
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, Buffer.from(data, 'base64'));
  console.log('Скриншот:', OUT, OUT && `${W}×${FULL ? 'full' : H}`);
}

try { proc.kill(); } catch {}
try { server.close(); } catch {}
try { rmSync(PROFILE, { recursive: true, force: true }); } catch {}
mkdirSync(PROFILE, { recursive: true });
process.exit(0);
