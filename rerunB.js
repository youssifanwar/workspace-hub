const puppeteer = require('puppeteer-core');
const fs = require('fs');
const BASE = 'http://localhost:3100';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = '/tmp/shots2';

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    defaultViewport: { width: 1440, height: 1100 },
  });
  const page = await browser.newPage();
  page.setDefaultNavigationTimeout(90000);
  page.on('pageerror', () => {});

  await page.goto(BASE + '/login', { waitUntil: 'domcontentloaded' });
  await sleep(1200);
  await page.evaluate(async () => {
    await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPass12345' }),
    });
  });

  // package session (booking 3) now that the detail-page fix is on this branch
  await page.goto(BASE + '/bookings/3', { waitUntil: 'domcontentloaded' });
  await sleep(6000);
  let opened = false;
  for (let i = 0; i < 8; i++) {
    await page.evaluate(() => {
      const b = Array.from(document.querySelectorAll('button')).find((e) => /الدفع/.test(e.innerText || ''));
      if (b) b.click();
    });
    await sleep(900);
    opened = await page.evaluate(() => !!document.querySelector('.fixed.inset-0'));
    if (opened) break;
  }
  console.log('package page opened modal:', opened);
  if (opened) {
    console.log('PKG MODAL:', await page.evaluate(() => document.querySelector('.fixed.inset-0').innerText.replace(/\s+/g, ' ').slice(0, 320)));
    await page.screenshot({ path: OUT + '/B0-package-checkout.png' });
    await page.evaluate(() => {
      const b = Array.from(document.querySelectorAll('.fixed.inset-0 button')).find((e) => /تأكيد/.test(e.innerText || ''));
      if (b) b.click();
    });
    for (let i = 0; i < 20; i++) {
      if (await page.evaluate(() => location.pathname.startsWith('/invoice/'))) break;
      await sleep(700);
    }
    await sleep(1200);
    console.log('pkg invoice url:', page.url());
  }

  // shift page + close
  await page.goto(BASE + '/shift', { waitUntil: 'domcontentloaded' });
  await sleep(7000);
  await page.screenshot({ path: OUT + '/B1-shift-open.png', fullPage: true });
  const drawer = await page.evaluate(() => {
    const m = document.body.innerText.match(/درج الكاش[\s\S]{0,260}/);
    return m ? m[0].replace(/\s+/g, ' ') : 'not found';
  });
  console.log('DRAWER:', drawer);

  await page.click('#actual-cash', { clickCount: 3 });
  await page.type('#actual-cash', '530');
  await sleep(500);
  const clickSubmit = async () => page.evaluate(() => {
    const b = document.querySelector('form button[type=submit]');
    if (!b) return 'none';
    const label = b.innerText;
    b.click();
    return label;
  });
  console.log('submit 1:', await clickSubmit());
  await sleep(2200);
  console.log('submit 2:', await clickSubmit());
  for (let i = 0; i < 25; i++) {
    if (await page.evaluate(() => location.pathname.includes('/shift/summary/'))) break;
    await sleep(700);
  }
  console.log('after close:', page.url());
  await sleep(3000);
  await page.screenshot({ path: OUT + '/B2-shift-summary.png', fullPage: true });
  console.log('SUMMARY:', await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(300, 1200)));

  await browser.close();
})().catch((e) => {
  console.error('FAILED', e.message);
  process.exit(1);
});
