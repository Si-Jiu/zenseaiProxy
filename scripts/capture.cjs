// Capture XHR/fetch traffic while reloading the current page. Secrets are redacted.
const { chromium } = require('/home/sijiu49/.npm/_npx/9833c18b2d85bc59/node_modules/playwright-core');
const fs = require('fs');
const path = require('path');

const OUT = path.join(__dirname, '..', '.capture');
const REDACT = (s) => {
  if (!s) return s;
  return s
    .replace(/(authorization\s*[:=]\s*)(\S+)/gi, '$1<REDACTED>')
    .replace(/("?(?:token|refreshToken|access_token|id_token|password)"?\s*[:=]\s*"?)[^"&,}\s]+/gi, '$1<REDACTED>');
};

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
  const ctx = browser.contexts()[0];
  const page = ctx.pages().find(p => p.url().includes('zenseai')) || ctx.pages()[0];
  console.log('Target page:', page.url());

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
      postData: req.postData() || null,
      status: null,
      responseHeaders: null,
    };
    records.push(rec);
    const p = page.waitForResponse(r => r.url() === req.url() && r.request() === req, { timeout: 30000 })
      .then(async (res) => {
        rec.status = res.status();
        rec.responseHeaders = res.headers();
        try {
          const ct = res.headers()['content-type'] || '';
          if (ct.includes('json') || ct.includes('text') || ct.includes('event-stream')) {
            const body = await res.text();
            rec.responseBody = body.slice(0, 20000);
          }
        } catch (e) { rec.bodyError = e.message; }
      })
      .catch(() => { rec.status = 'pending/no-response'; });
    pending.push(p);
  });

  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(10000);
  await Promise.allSettled(pending);

  fs.writeFileSync(path.join(OUT, 'reload.har.json'), REDACT(JSON.stringify(records, null, 2)));
  console.log(`Captured ${records.length} XHR/fetch requests -> .capture/reload.har.json\n`);
  for (const r of records) {
    console.log(`${r.status ?? '---'} ${r.method} ${r.url}`);
  }
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
