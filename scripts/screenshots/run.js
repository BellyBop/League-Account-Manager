'use strict';
// README screenshots from made-up Accounts: `npm run screenshots`.
//
// Seeds a throwaway userData folder in the system temp folder (seed.js), then
// starts the real app against it with Electron (launch.js). No Riot API or
// League/Riot Client call is made and your own data is never opened; only
// Data Dragon's public images are downloaded. Writes main.png, card.png,
// stats.png and statsQueues.png into images/ (or the folder given as the first
// argument). Look them over before committing.

const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..', '..');
const data = path.join(os.tmpdir(), 'lam-screenshots-data');
const out = path.resolve(process.argv[2] || path.join(root, 'images'));

execFileSync(process.execPath, [path.join(__dirname, 'seed.js'), data], { stdio: 'inherit' });

// ELECTRON_RUN_AS_NODE (set by some editors' terminals) would start Electron
// as plain Node, without a window.
const env = { ...process.env, SHOT_DATA: data, SHOT_OUT: out };
delete env.ELECTRON_RUN_AS_NODE;
const electron = require(path.join(root, 'node_modules', 'electron'));
const result = spawnSync(electron, [path.join(__dirname, 'launch.js')], { env, stdio: 'inherit', timeout: 120000 });
process.exit(result.status == null ? 1 : result.status);
