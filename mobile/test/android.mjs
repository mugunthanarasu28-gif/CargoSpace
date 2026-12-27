// Drives the screens inside the installed Android app.
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const { _android } = createRequire(new URL('../package.json', import.meta.url))('playwright-core');
const PKG = 'app.cargospace.mobile';
const adb = (...a) => execFileSync('adb', a, { maxBuffer: 1e8 });
const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });
const shot = async (name) => { await pause(800); writeFileSync(`test-results/${name}.png`, adb('exec-out', 'screencap', '-p')); };

const [device] = await _android.devices();
const open = async () => (await device.webView({ pkg: PKG }, { timeout: 60000 })).page();
let page = await open();
await page.waitForSelector('.hero', { timeout: 60000 });
await shot('1-home');

await page.click('a[href="#/login"]');
await page.fill('[name=email]', 'trader@demo.in');
await page.fill('[name=password]', 'demo123');
await page.click('button[type=submit]');
await page.waitForSelector('.trip');
await page.waitForSelector('.live:not(.off)'); // live updates are connected
await shot('2-search');
// Nothing important sits under the status bar or the gesture bar.
const edge = await page.evaluate(() => {
  const inset = (side) => { const d = document.createElement('div'); d.style.cssText = `position:fixed;height:env(safe-area-inset-${side},0px)`; document.body.append(d); const h = d.offsetHeight; d.remove(); return h; };
  const tab = document.querySelector('nav.main a').getBoundingClientRect();
  return { top: inset('top'), bottom: inset('bottom'), logo: document.querySelector('.logo').getBoundingClientRect().top, tabBottom: tab.bottom, height: innerHeight, screen: screen.height };
});
console.log('screen edges', edge);
assert.ok(edge.logo >= edge.top, 'logo is below the status bar');
assert.ok(edge.tabBottom <= edge.height - edge.bottom + 1, 'tabs are above the gesture bar');
assert.ok(edge.top > 0 || edge.height < edge.screen, 'the status bar has its own space');

await page.fill('[name=origin]', 'bangalore');
await page.fill('[name=destination]', 'mumbai');
await page.click('#filters button[type=submit]');
await page.waitForSelector('.trip:has-text("Part of Tiruppur")');
await page.click('.trip');
await page.click('[data-book]');
await page.fill('[name=cbm]', '2');
await page.fill('[name=weight_kg]', '100');
await page.fill('[name=cargo_description]', 'Cotton shirts');
await shot('3-book');
await page.click('#bk button[type=submit]');
await page.click('#bk-done');
await page.waitForSelector('.pill.pending');

// The provider accepts from elsewhere, and the phone number appears here without a refresh.
const server = async (path, body, token) => (await fetch(`http://localhost:3000${path}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'X-Client': 'app', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) })).json();
const { token } = await server('/api/auth/login', { email: 'provider@demo.in', password: 'demo123' });
const { bookings } = await server('/api/provider/bookings', null, token);
await server(`/api/bookings/${bookings[0].id}/accept`, {}, token);
await page.waitForSelector('.contact a[href^="tel:"]');
await shot('4-bookings');

await page.click('[data-chat]');
await page.tap('#composer input').catch(() => page.click('#composer input'));
await pause(1500);
await shot('5-chat-keyboard');
const typing = await page.evaluate(() => ({ open: document.body.classList.contains('keyboard-open'), bottom: document.querySelector('#composer').getBoundingClientRect().bottom, visible: visualViewport.height, screen: screen.height }));
console.log('typing', typing);
if (typing.open) {
  assert.ok(typing.visible < typing.screen * 0.8, 'the keyboard pushes the screen up');
  assert.ok(typing.bottom <= typing.visible + 1, 'the message box stays above the keyboard');
} else assert.fail('the keyboard did not open');
await page.fill('#composer input', 'When do you load?');
await page.click('#composer button');
await page.waitForSelector('.msg.me');

// Android's Back button walks back through the app.
for (let i = 0; i < 4 && !(await page.evaluate(() => location.hash)).startsWith('#/market'); i += 1) { adb('shell', 'input', 'keyevent', '4'); await pause(1200); }
assert.match(await page.evaluate(() => location.hash), /^#\/market/);

// Closing and reopening the app keeps the person signed in.
adb('shell', 'am', 'force-stop', PKG);
await pause(1500);
adb('shell', 'am', 'start', '-W', '-n', `${PKG}/.MainActivity`);
page = await open();
await page.waitForSelector('.signed-in .trip', { timeout: 60000 });
await shot('6-reopened');
await device.close();
console.log('Android app works');
