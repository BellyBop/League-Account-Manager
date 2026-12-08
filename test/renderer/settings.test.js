'use strict';

// Settings and appearance: accent/theme pickers and their stylesheet, the
// settings modal (API key state, close-to-tray).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { loadRenderer, settle } = require('../helpers/rendererVm');
const { fromRoot } = require('../helpers/stubs');

const R = loadRenderer();

test('new features (renderer): appearance', async (t) => {
  t.afterEach(() => R.run("accounts = []; findIndex = null; championById = new Map(); settings = {}"));

  await t.test('applyAppearance sets known accent/theme on <html>, falls back otherwise', () => {
    const root = R.document.documentElement;
    R.run("settings = { accentColor: 'pink', theme: 'slate' }; applyAppearance()");
    assert.equal(root.dataset.accent, 'pink');
    assert.equal(root.dataset.theme, 'slate');
    R.run("settings = { accentColor: 'url(x)', theme: 42 }; applyAppearance()");
    assert.equal(root.dataset.accent, 'gold');
    assert.equal(root.dataset.theme, 'dark');
  });

  await t.test('renderer accent/theme lists match the main-process allow-list and the stylesheet', () => {
    const settingsSrc = fs.readFileSync(fromRoot('ipc/settingsIpc.js'), 'utf8');
    const css = fs.readFileSync(fromRoot('src/styles.css'), 'utf8');
    const accents = R.run('ACCENTS.map((a) => a.key)');
    const themes = [...R.run('THEME_KEYS')];
    assert.deepEqual([...accents], JSON.parse(settingsSrc.match(/ACCENT_COLORS = (\[[^\]]*\])/)[1].replace(/'/g, '"')));
    assert.deepEqual(themes, JSON.parse(settingsSrc.match(/THEMES = (\[[^\]]*\])/)[1].replace(/'/g, '"')));
    for (const a of accents.filter((k) => k !== 'gold')) assert.ok(css.includes(`:root[data-accent="${a}"]`), a);
    for (const th of themes.filter((k) => k !== 'dark')) assert.ok(css.includes(`:root[data-theme="${th}"]`), th);
  });
});

test('keyFormatInvalid is driven by apiKeySet/apiKeyFormatOk only (L2)', () => {
  R.run("settings = { apiKeySet: true, apiKeyFormatOk: true }");
  assert.equal(R.keyFormatInvalid(), false);
  R.run("settings = { apiKeySet: true, apiKeyFormatOk: false }");
  assert.equal(R.keyFormatInvalid(), true);
  R.run("settings = { apiKey: 'RGAPI-legacy' }");
  assert.equal(R.keyFormatInvalid(), true, 'a raw apiKey field is no longer consulted');
});

// ---------------------------------------------------------------------------
// Appearance
// ---------------------------------------------------------------------------
test('appearance pickers', async (t) => {
  const saves = [];
  let respond = (changes, current) => ({ ...current, ...changes });
  const R = loadRenderer({ saveSettings: async (changes) => { saves.push(changes); return respond(changes, R.run('settings')); } });
  R.run('setupAppearance()');
  const swatches = () => R.byId('accentSwatches').children;
  const byKey = (k) => swatches().find((s) => s.dataset.accent === k);
  const root = () => R.document.documentElement;

  await t.test('six labelled radio swatches; exactly one checked and tabbable', () => {
    R.run("settings = { accentColor: 'gold', theme: 'dark' }; syncAppearancePickers()");
    assert.deepEqual(swatches().map((s) => s.dataset.accent), ['gold', 'blue', 'purple', 'green', 'red', 'pink']);
    for (const s of swatches()) {
      assert.equal(s.getAttribute('role'), 'radio');
      assert.ok(s.getAttribute('aria-label'));
      assert.equal(s.type, 'button');
    }
    assert.deepEqual(swatches().map((s) => s.getAttribute('aria-checked')), ['true', 'false', 'false', 'false', 'false', 'false']);
    assert.deepEqual(swatches().map((s) => s.tabIndex), [0, -1, -1, -1, -1, -1]);
  });

  await t.test('arrow keys wrap, select, move focus, apply live and save only the accent', async () => {
    saves.length = 0;
    const evt = byKey('gold').dispatch('keydown', { key: 'ArrowLeft' });
    assert.equal(evt.defaultPrevented, true);
    assert.equal(root().dataset.accent, 'pink');
    assert.equal(R.state.activeElement, byKey('pink'));
    assert.equal(byKey('pink').tabIndex, 0);
    assert.equal(byKey('gold').tabIndex, -1);
    await settle();
    assert.deepEqual(saves.map((s) => ({ ...s })), [{ accentColor: 'pink' }]);
    byKey('pink').dispatch('keydown', { key: 'ArrowDown' });
    assert.equal(root().dataset.accent, 'gold');
    byKey('gold').dispatch('keydown', { key: 'Tab' });
    await settle();
    assert.deepEqual(saves.map((s) => ({ ...s })), [{ accentColor: 'pink' }, { accentColor: 'gold' }], 'other keys do nothing');
  });

  await t.test('clicking a swatch and changing the theme select each save just that field', async () => {
    saves.length = 0;
    byKey('green').click();
    R.byId('fieldTheme').dispatch('change', { target: { value: 'midnight' } });
    await settle();
    assert.deepEqual(saves.map((s) => ({ ...s })), [{ accentColor: 'green' }, { theme: 'midnight' }]);
    assert.equal(root().dataset.theme, 'midnight');
    assert.equal(R.run('settings.accentColor'), 'green');
    assert.equal(R.run('settings.theme'), 'midnight');
  });

  await t.test('two quick changes end on the last one (responses arrive in order)', async () => {
    const pending = [];
    respond = (changes, current) => new Promise((res) => pending.push(() => res({ ...current, ...changes })));
    byKey('blue').click();
    byKey('purple').click();
    assert.equal(root().dataset.accent, 'purple');
    await settle();
    pending.shift()();
    await settle();
    pending.shift()();
    await settle();
    assert.equal(R.run('settings.accentColor'), 'purple');
    assert.equal(root().dataset.accent, 'purple');
    respond = (changes, current) => ({ ...current, ...changes });
  });

  await t.test(
    'an unknown saved accent (older/newer settings.json) still leaves the radiogroup reachable by keyboard',
    { todo: "BUG (Low): syncAppearancePickers (src/renderer/settings.js) uses settings.accentColor || 'gold' without the ACCENTS check applyAppearance does, so with an unknown value (e.g. 'teal' from a hand edit or a newer version) no swatch is aria-checked and every swatch has tabIndex -1: Tab skips the whole group. Use the same fallback as applyAppearance" },
    () => {
      R.run("settings = { accentColor: 'teal', theme: 'dark' }; applyAppearance(); syncAppearancePickers()");
      assert.equal(root().dataset.accent, 'gold');
      assert.equal(swatches().filter((s) => s.tabIndex === 0).length, 1);
      assert.equal(byKey('gold').getAttribute('aria-checked'), 'true');
    }
  );

  await t.test('an unknown saved theme shows Dark in the select', () => {
    R.run("settings = { accentColor: 'gold', theme: 'light' }; syncAppearancePickers()");
    assert.equal(R.byId('fieldTheme').value, 'dark');
  });
});

// ---------------------------------------------------------------------------
// Settings Save sends closeToTray; CSV export feedback; playtime in the strip
// ---------------------------------------------------------------------------
test('Settings Save carries closeToTray and decayNotify (and nothing appearance-related)', async () => {
  const saves = [];
  const R = loadRenderer({ saveSettings: async (c) => { saves.push(c); return { ...c }; }, validateApiKey: async () => ({ ok: true }) });
  R.run('settings = { apiKeySet: true, apiKeyFormatOk: true, accentColor: "pink" }');
  R.run("regions = { oce: { label: 'OCE' }, euw: { label: 'EUW' } }");
  R.populateRegionSelect(R.byId('fieldDefaultRegion'));
  R.byId('fieldDefaultRegion').value = 'euw';
  R.byId('fieldCloseToTray').checked = true;
  R.byId('fieldLaunchOnStartup').checked = false;
  R.byId('fieldAutoUpdate').checked = true;
  R.byId('fieldDecayNotify').checked = true;
  R.byId('fieldApiKey').value = '';
  await R.saveSettings();
  assert.deepEqual({ ...saves[0] }, { defaultRegion: 'euw', launchOnStartup: false, autoUpdateCheck: true, closeToTray: true, decayNotify: true });
});

test('openSettings shows the saved closeToTray state', () => {
  const R = loadRenderer();
  R.run("settings = { closeToTray: true, accentColor: 'gold', theme: 'dark' }");
  R.openSettings();
  assert.equal(R.byId('fieldCloseToTray').checked, true);
  R.run("settings = { accentColor: 'gold', theme: 'dark' }");
  R.openSettings();
  assert.equal(R.byId('fieldCloseToTray').checked, false);
  assert.equal(R.byId('fieldDecayNotify').checked, false, 'Decay notifications are off unless turned on');
  R.run("settings = { decayNotify: true, accentColor: 'gold', theme: 'dark' }");
  R.openSettings();
  assert.equal(R.byId('fieldDecayNotify').checked, true);
});

// ---------------------------------------------------------------------------
// Stylesheet: WCAG contrast for every accent x theme, and theme coverage
// ---------------------------------------------------------------------------
function cssVars(block) {
  return Object.fromEntries([...block.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})/g)].map((m) => [m[1], m[2]]));
}
function contrast(a, b) {
  const lum = (hex) => {
    const [r, g, bl] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

test('every accent x theme keeps WCAG AA contrast for text on the panels and the dark label text', () => {
  const css = fs.readFileSync(fromRoot('src/styles.css'), 'utf8');
  const base = cssVars(/:root\s*\{([^}]*)\}/.exec(css)[1]);
  const block = (sel) => { const m = new RegExp(`:root\[${sel}\]\s*\{([^}]*)\}`).exec(css); return m ? cssVars(m[1]) : {}; };
  const accents = ['gold', 'blue', 'purple', 'green', 'red', 'pink'];
  const themes = ['dark', 'midnight', 'slate'];
  const labelText = /\.card-label\s*\{[^}]*color:\s*(#[0-9a-fA-F]{6})/.exec(css)[1];
  const primaryText = /\.btn-primary\s*\{[^}]*color:\s*(#[0-9a-fA-F]{6})/.exec(css)[1];
  const failures = [];
  for (const th of themes) {
    for (const ac of accents) {
      const v = { ...base, ...block(`data-theme="${th}"`), ...block(`data-accent="${ac}"`) };
      const checks = [
        ['label text on accent', labelText, v.gold],
        ['primary button text on accent', primaryText, v.gold],
        ['accent text on panel-2', v.gold, v['bg-panel-2']],
        ['bright accent on panel-2', v['gold-bright'], v['bg-panel-2']],
        ['dim text on panel', v['text-dim'], v['bg-panel']],
        ['dim text on panel-2', v['text-dim'], v['bg-panel-2']],
        ['text on panel-2', v.text, v['bg-panel-2']],
        ['loss on panel-2', v.loss, v['bg-panel-2']],
        ['win on panel-2', v.win, v['bg-panel-2']],
      ];
      for (const [what, fg, bg] of checks) {
        const ratio = contrast(fg, bg);
        if (ratio < 4.5) failures.push(`${th}/${ac}: ${what} ${fg} on ${bg} = ${ratio.toFixed(2)}`);
      }
    }
  }
  assert.deepEqual(failures, []);
});

test(
  'theme-coloured surfaces follow the theme (no leftover navy literals outside :root)',
  () => {
    const css = fs.readFileSync(fromRoot('src/styles.css'), 'utf8');
    const outsideRoot = css.replace(/:root[^{]*\{[^}]*\}/g, '');
    assert.ok(!/rgba\(10,\s*14,\s*20/.test(outsideRoot), 'topbar');
    assert.ok(!/#0e131e/i.test(outsideRoot), 'card gradient');
  }
);
