'use strict';
// Starts the real app against a seeded userData folder, with every Riot API and
// League/Riot Client call stubbed out, then saves the README screenshots and
// quits. Run through run.js, which seeds the folder and passes SHOT_DATA (the
// folder) and SHOT_OUT (where the PNGs go).

const fs = require('fs');
const path = require('path');
const { app, ipcMain } = require('electron');

const ROOT = path.resolve(__dirname, '..', '..');
const DATA = process.env.SHOT_DATA;
const OUT = process.env.SHOT_OUT;
const lib = (p) => require(path.join(ROOT, p));

app.setPath('userData', DATA);

// Nothing leaves for Riot, and no real League Client is ever read. Patched
// before main.js loads, so every module that destructures these gets the stubs.
const http = lib('lib/riotApi/http.js');
http.riotGet = async () => { throw new Error('OFFLINE'); };
http.validateApiKey = async () => ({ ok: true });
const conn = lib('lib/leagueClient/connection.js');
conn.readLockfile = () => null;
conn.lcuGet = async () => { throw new Error('OFFLINE'); };
conn.lcuTry = async () => null;
const riotClient = lib('lib/riotClient.js');
riotClient.readRiotClientLockfile = () => null;
riotClient.localApiRequest = async () => { throw new Error('OFFLINE'); };

lib('main.js');

const { getAccounts } = lib('lib/store.js');
const { decayState } = lib('lib/decay.js');
const { computeGoalProgress } = lib('lib/goals.js');

app.whenReady().then(() => {
  // A card refresh answers with the seeded data instead of asking Riot.
  ipcMain.removeHandler('riot:fetch');
  ipcMain.handle('riot:fetch', async (_e, { id } = {}) => {
    const a = getAccounts().find((x) => x.id === id);
    if (!a) return { ok: false, error: 'NOT_FOUND' };
    return {
      ok: true, data: a.cache, sessionLP: a.sessionLP, goalProgress: computeGoalProgress(a, a.cache),
      playtimeToday: a.playtimeToday, netLpToday: a.netLpToday == null ? null : a.netLpToday, fivesQueueIds: [],
      decayState: decayState(a, Date.now()),
    };
  });
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.on('browser-window-created', (_e, win) => {
  win.webContents.once('did-finish-load', async () => {
    try {
      await shoot(win);
    } catch (e) {
      console.error('SHOT FAILED', e);
    }
    app.exit(0);
  });
});

async function shoot(win) {
  const wc = win.webContents;
  win.setContentSize(1380, 900);
  wc.debugger.attach('1.3');
  await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: 1380, height: 1500, deviceScaleFactor: 1, mobile: false });
  wc.setZoomFactor(1);
  const js = (code) => wc.executeJavaScript(code, true);

  // A PNG of an element (or the whole page), beyond the viewport if need be.
  async function capture(name, selector) {
    await wait(600);
    const rect = await js(`(() => {
      const el = ${selector ? `document.querySelector(${JSON.stringify(selector)})` : 'document.documentElement'};
      const r = el.getBoundingClientRect();
      const h = ${selector ? 'r.height' : 'Math.max(...[...document.querySelectorAll(".cards, #statsView:not(.hidden) .stats-layout, #statsMain, #statsRail")].filter((e) => e.offsetParent).map((e) => e.getBoundingClientRect().bottom + scrollY)) + 24'};
      return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: h };
    })()`);
    const { data } = await wc.debugger.sendCommand('Page.captureScreenshot', {
      format: 'png', captureBeyondViewport: true,
      clip: { x: rect.x, y: rect.y, width: Math.ceil(rect.width), height: Math.ceil(rect.height), scale: 1 },
    });
    fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(data, 'base64'));
    console.log('saved', name, Math.round(rect.width), 'x', Math.round(rect.height));
  }

  await wait(7000); // cards refresh, images load
  await capture('main');
  // The Diamond card with Decay, Loot and Rank history.
  await js("[...document.querySelectorAll('button')].find((b) => /Wide view/.test(b.textContent)).click()");
  await wait(1500);
  await capture('card', '.card:nth-child(5)');

  await js(`document.getElementById('viewStatsBtn').click()`);
  await wait(2500);
  await js('scrollTo(0, 0)');
  await capture('stats');
  await js(`[...document.querySelectorAll('.qcard')].find((b) => /ARAM/.test(b.textContent)).click()`);
  await wait(1500);
  await capture('statsQueues');
}
