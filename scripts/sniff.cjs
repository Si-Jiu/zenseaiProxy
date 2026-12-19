// Generic capture: connect over CDP, optionally navigate/run a snippet, dump XHR/fetch traffic.
// Usage: node sniff.cjs <url> [waitMs] [outName]
const { chromium } = require('/home/sijiu49/.npm/_npx/9833c18b2d85bc59/node_modules/playwright-core');
const fs = require('fs');
const path = require('path');

const url = process.argv[2] || null;
const waitMs = parseInt(process.argv[3] || '10000', 10);
const outName = process.argv[4] || 'sniff';
const OUT = '/home/sijiu49/Projects/zenseaiProxy/.capture';

const REDACT = (s) => {
  if (!s) return s;
  return s
    .replace(/(authorization\s*[:=]\s*["']?)(\S+)/gi, '$1<REDACTED>')
    .replace(/("?(?:token|refreshToken|access_token|id_token|password)"?\s*[:=]\s*"?)[^"&,}\s]+/gi, '$1<REDACTED>');
};

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
  const ctx = browser.contexts()[0];
  const page = ctx.pages().find(p => p.url().includes('zenseai')) || ctx.pages()[0];

  const records = [];
  const pending = [];
  page.on('request', (req) => {
    const type = req.resourceType();
    if (type !== 'xhr' && type !== 'fetch') return;
    const rec = {
      ts: new Date().toISOString(),
      method: req.method(),
      url: req.url(),
      type,
      headers: req.headers(),
      postData: req.postData() ? req.postData().slice(0, 20000) : null,
      status: null,
    };
    records.push(rec);
    const p = page.waitForResponse(r => r.request() === req, { timeout: 60000 })
      .then(async (res) => {
        rec.status = res.status();
        rec.responseHeaders = res.headers();
        try {
          const ct = res.headers()['content-type'] || '';
          if (ct.includes('json') || ct.includes('text') || ct.includes('event-stream')) {
            rec.responseBody = (await res.text()).slice(0, 30000);
          }
        } catch (e) { rec.bodyError = e.message; }
      })
      .catch(() => { rec.status = 'pending/no-response'; });
    pending.push(p);
  });

  if (url) {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  }
  await page.waitForTimeout(waitMs);
  await Promise.allSettled(pending);

  const file = path.join(OUT, `${outName}.har.json`);
  fs.writeFileSync(file, REDACT(JSON.stringify(records, null, 2)));
  console.log(`Page: ${page.url()}`);
  console.log(`Captured ${records.length} -> ${file}`);
  for (const r of records) {
    const pd = r.postData ? ' body=' + r.postData.slice(0, 120).replace(/\s+/g, ' ') : '';
    console.log(`${r.status ?? '---'} ${r.method} ${r.url}${pd}`);
  }
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
