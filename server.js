const express = require('express');
const fs = require('fs');
const { chromium } = require('playwright');

const SOURCE = 'https://top100token.com/';
const PORT = process.env.PORT || 3000;
const INTERVAL_MIN = Number(process.env.INTERVAL_MIN || 30);
const DB_FILE = 'data.json';

let db = { tokens: {}, lastRun: null, lastError: null, lastCount: 0 };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch {}
const save = () => { try { fs.writeFileSync(DB_FILE, JSON.stringify(db)); } catch {} };

let running = false;
let lastRaw = [];
let lastInfo = {};

// Runs inside the browser page. Finds every Telegram icon/link, then walks up
// to the table row / card that contains ONLY that one Telegram element.
function extractInPage() {
  const isTg = (el) => {
    const h = (el.getAttribute('href') || '').toLowerCase();
    if (/t\.me|telegram\.(me|org)/.test(h)) return true;
    const s = [
      el.getAttribute('src'), el.getAttribute('class'), el.getAttribute('alt'),
      el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-icon')
    ].join(' ').toLowerCase();
    return s.includes('telegram');
  };
  const marks = [...document.querySelectorAll('a,img,svg,i,span,use')].filter(isTg);
  const top = marks.filter((m) => !marks.some((o) => o !== m && o.contains(m)));
  const seen = new Set();
  const out = [];
  for (const m of top) {
    let row = m;
    while (
      row.parentElement &&
      row.parentElement !== document.body &&
      top.filter((x) => row.parentElement.contains(x)).length <= 1
    ) row = row.parentElement;
    if (seen.has(row)) continue;
    seen.add(row);
    const lines = (row.innerText || '').split('\n').map((s) => s.trim()).filter(Boolean);
    const links = [...row.querySelectorAll('a[href]')].map((a) => a.href);
    const tg = links.find((h) => /t\.me|telegram\.(me|org)/i.test(h)) || null;
    const img = row.querySelector('img');
    out.push({
      lines: lines.slice(0, 12),
      links: [...new Set(links)].slice(0, 10),
      telegram: tg,
      image: img ? img.src : null,
      html: row.outerHTML.slice(0, 1500)
    });
  }
  return out;
}

async function scrape() {
  const browser = await chromium.launch({
    args: ['--no-sandbox', '--disable-blink-features=AutomationControlled']
  });
  try {
    const ctx = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      viewport: { width: 1366, height: 900 }
    });
    const page = await ctx.newPage();
    await page.goto(SOURCE, { waitUntil: 'networkidle', timeout: 60000 });
    for (let i = 0; i < 8; i++) {
      await page.mouse.wheel(0, 2000);
      await page.waitForTimeout(700);
    }
    try { await page.screenshot({ path: 'public/shot.png' }); } catch {}
    lastInfo = await page.evaluate(() => ({
      title: document.title,
      url: location.href,
      anchors: document.querySelectorAll('a').length,
      images: document.querySelectorAll('img').length,
      tmeLinks: document.querySelectorAll('a[href*="t.me"]').length,
      telegramWord: document.documentElement.innerHTML.toLowerCase().split('telegram').length - 1,
      text: (document.body.innerText || '').slice(0, 500)
    }));
    return await page.evaluate(extractInPage);
  } finally {
    await browser.close();
  }
}

async function run() {
  if (running) return { ok: false, msg: 'already running' };
  running = true;
  try {
    const rows = await scrape();
    lastRaw = rows;
    const now = new Date().toISOString();
    let added = 0;
    for (const r of rows) {
      const name = r.lines.find((l) => /[a-zA-Z]/.test(l) && l.length <= 40) || 'Unknown';
      const id = (r.telegram || name).toLowerCase();
      if (!db.tokens[id]) {
        db.tokens[id] = { id, name, firstSeen: now };
        added++;
      }
      Object.assign(db.tokens[id], {
        name, telegram: r.telegram, image: r.image, links: r.links,
        lines: r.lines, lastSeen: now
      });
    }
    db.lastRun = now;
    db.lastError = null;
    db.lastCount = rows.length;
    save();
    return { ok: true, found: rows.length, added };
  } catch (e) {
    db.lastError = String(e.message || e);
    db.lastRun = new Date().toISOString();
    save();
    return { ok: false, msg: db.lastError };
  } finally {
    running = false;
  }
}

const app = express();
app.use(express.static('public'));

app.get('/api/tokens', (req, res) => {
  const all = Object.values(db.tokens).sort((a, b) => b.firstSeen.localeCompare(a.firstSeen));
  const since = Date.now() - 24 * 3600 * 1000;
  const list = req.query.filter === 'all' ? all : all.filter((t) => new Date(t.firstSeen).getTime() >= since);
  res.json({ lastRun: db.lastRun, lastError: db.lastError, lastCount: db.lastCount, tokens: list });
});

app.get('/api/refresh', async (req, res) => res.json(await run()));

// Open this to see raw rows the scraper found (used to fix selectors if needed)
app.get('/api/debug', (req, res) => res.json({ error: db.lastError, info: lastInfo, count: lastRaw.length, sample: lastRaw.slice(0, 3) }));

app.listen(PORT, () => {
  console.log('Running on', PORT);
  run();
  setInterval(run, INTERVAL_MIN * 60 * 1000);
});
