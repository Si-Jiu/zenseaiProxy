// List loaded JS chunks of the current page and download them for static analysis.
const { chromium } = require('/home/sijiu49/.npm/_npx/9833c18b2d85bc59/node_modules/playwright-core');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const OUT = path.join(__dirname, '..', '.capture', 'static');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
  const ctx = browser.contexts()[0];
  const page = ctx.pages().find(p => p.url().includes('zenseai')) || ctx.pages()[0];
  const urls = await page.evaluate(() => {
    const set = new Set();
    for (const e of performance.getEntriesByType('resource')) {
      if (e.name.includes('.js')) set.add(e.name);
    }
    for (const s of document.querySelectorAll('script[src]')) set.add(s.src);
    return [...set];
  });
  console.log('JS resources:', urls.length);
  const manifest = {};
  let i = 0;
  const queue = urls.slice();
  async function worker() {
    while (queue.length) {
      const url = queue.shift();
      const name = `${String(i++).padStart(3, '0')}_${path.basename(new URL(url).pathname).replace(/[^a-zA-Z0-9._-]/g, '_')}`;
      const dest = path.join(OUT, name);
      try {
        const res = await fetch(url);
        if (!res.ok) { console.log('FAIL', res.status, url); continue; }
        const buf = Buffer.from(await res.arrayBuffer());
        fs.writeFileSync(dest, buf);
        manifest[name] = url;
      } catch (e) { console.log('ERR', url, e.message); }
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log('Downloaded:', Object.keys(manifest).length, '-> .capture/static');
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
