# League Account Manager

A desktop app (Electron) for tracking your League of Legends **main and smurf accounts**
side by side. Nothing is uploaded anywhere except requests to Riot's official API to
read your public match/rank data — everything else stays on your machine.

![Main dashboard](images/main.png)

<sub>Screenshots use made-up accounts.</sub>

## Features

### Every account at a glance
- **Rank** for Solo/Duo, Flex and Ranked 5s (tier, division, LP, wins/losses, win rate),
  plus Riot ID, profile icon, level and region
- **Last 5 games** with a green/red border for win/loss and the KDA on each
- **Today** strip with a tab each for Solo/Duo, Flex and 5s: that day's W/L, **net LP**,
  and **playtime today**
- **Last ranked game's LP** (e.g. "Last Solo/Duo game: +22 LP · 2h ago") and **goals**
  (pick a target rank and see the LP still to go)
- **Blue Essence, RP, champions owned and skins owned**. Click the Champs or Skins chip
  for a searchable picture grid of everything that account owns
- **Honor level and penalties:** each card shows the account's honor level, and a warning
  when it's **suspended, permanently banned, or chat/voice restricted**, with when it ends.
  The warning clears itself once the penalty runs out
- **Decay warnings** for Diamond+ accounts: Days Until Decay is read from the League Client
  while the account is signed in and counted down after you sign out. The card warns at 7 or
  fewer days, says **Decaying** when Riot marks the account inactive and no countdown is still
  running, and asks you to sign in when a newer Solo/Duo game means the countdown is out of date
  or when it has run out. Optionally, a desktop
  notification at 3 or fewer days (**⚙ Settings**), at most once a day per account
- **Loot:** Orange and Mythic Essence, keys and key fragments, chests, champion and skin
  shards and the current event's tokens, with how long ago they were read. Pick which ones
  show in **⚙ Settings**
- **Rank history** on each card: the last 30 days of LP gained or rank for Solo/Duo, Flex
  or Ranked 5s
- **Notes**, **custom tags** (e.g. "flex only", "fresh 30", "duo account"), **favorites**,
  drag-to-reorder, and a compact or wide layout
- A **roster** count by rank

BE/RP, Loot, collections, Days Until Decay, honor and penalties aren't in Riot's public API. They're read from the
League/Riot Client while that account is signed in on this PC, then kept on the card. A
suspended account only needs to sign in to the Riot Client for its warning to show.

<img src="images/card.png" alt="A Diamond card with a Decay warning, Rank history and Loot" width="430" />

### Stats
Switch with **Accounts | Stats** at the top. Pick a Period (7 days, 30 days, the Season
or Lifetime) and any mix of Accounts in the side panel, or just your **Only main** ones.
- **Ranked** (Solo/Duo, Flex or Ranked 5s): LP over time, net LP per day, win rate by
  weekday and a per-Account table
- **Everything else:** games, win rate and playtime by Queue, for ARAM, Arena, normals
  and the rest
- **Top mastery** across all your accounts
- Every Account keeps its own colour in the charts, however you sort or reorder them

![Stats tab, Solo/Duo](images/stats.png)

<img src="images/statsQueues.png" alt="Stats tab, playtime by Queue" width="700" />

Past games are filled in from match history in the background, a little at a time, so
Stats covers days the app wasn't open. Riot doesn't keep past rank, so rank lines start
from the oldest ranked game the app had seen end itself when you updated (it remembers the
last 40).

The **Rank** chart shows every game: games the app saw end, and games it missed (it was
closed), with their real result and match details but an estimated rank and LP. Point at
a game, or use the arrow keys, for its details.

### Game details
Click any game in **Last 5 games** for the full scoreboard: both teams' champions, levels,
summoner spells, keystone and secondary rune tree, KDA, CS per minute, damage, gold,
vision and items, plus towers, dragons and barons.

<img src="images/gameDetails.png" alt="Game details scoreboard" width="700" />

The **Gold** and **XP** tabs graph your team's lead over the game, with dragons, barons,
heralds, voidgrubs, towers and inhibitors marked. Hover, or use the arrow keys, for the
exact numbers at any minute, or open the table view.

<img src="images/goldGraph.png" alt="Gold lead graph" width="700" />

### Live game
For the account signed in on this PC, a panel under **Currently signed in** shows:
- **In game:** all ten players with their champion, spells, runes, rank and win rate, for
  the queue you're playing (Solo/Duo, Flex or 5s)
- **Champ select:** your team's picks, roles and ranks, plus the enemy team's locked-in
  champions. Players Riot hides in ranked champ select are never looked up or shown

![Live game panel](images/liveGame.png)

### Find a champion or skin
Search every account's collection at once to see which accounts own a champion or skin.

<img src="images/find.png" alt="Find a champion or skin" width="560" />

### And more
- **Currently signed in** bar showing who's signed in to the League Client on this PC, with
  an automatic refresh the moment their game ends and a **Sign out** button
- **Search** by Account Type, Riot ID, region, email, login or notes. **Filter** by account type,
  tags (any/all) and a rank range per queue, and **sort** by any queue's rank
- **One-click sign-in:** copy the login (and optionally a saved, encrypted password) and
  launch the Riot Client
- **Backups:** manual, automatic daily, and optionally to a cloud-synced folder
- **System tray** icon with the signed-in account and today's results. Optionally keep
  running in the tray when the window is closed
- **Export to CSV** for Excel/Sheets (never includes passwords)
- **Accent colour and theme** options, and **Ctrl + / Ctrl −** zoom

## Install

Grab the latest installer from
**[Releases](https://github.com/BellyBop/League-Account-Manager/releases/latest)**
(`LeagueAccountManager-Setup-x.x.x.exe`), run it, and launch the app — no Node or
npm required. Windows may show an "unrecognized app" SmartScreen prompt since the
installer isn't code-signed; click **More info → Run anyway**.

From here on the app updates itself: it checks GitHub Releases on launch and every
few hours, downloads a newer version in the background, and shows a "restart to
apply" banner when it's ready (installing on quit either way). Turn off
**⚙ Settings → Automatically check for updates** to only check when you click the
**Check for updates** link there.

### Running from source instead

```bash
npm install
npm start
npm test   # runs the test suite
```

Close the installed app first, including from the system tray: both use the same data
folder, and only one copy can run at a time.

### Building the installer yourself

```bash
npm install
npm run dist
```

Produces `dist/LeagueAccountManager-Setup-x.x.x.exe` via `electron-builder`
(unsigned — see the SmartScreen note above). A release also needs the generated
`dist/latest.yml` uploaded alongside the `.exe` for the in-app updater to see it.

`npm run screenshots` retakes `images/main.png`, `card.png`, `stats.png` and
`statsQueues.png` from made-up accounts. It runs the app against a throwaway data
folder with every Riot API and League Client call switched off, so your own accounts
and API key are never used.

### Add your Riot API key (required)

1. Sign in at <https://developer.riotgames.com/>
2. Copy the **Development API Key** (starts with `RGAPI-`)
3. In the app, open **⚙ Settings**, paste it, and Save

> Development keys expire every 24 hours — the app warns you (in-app and via desktop
> notification) shortly before yours does. For longer-lived access, apply for a
> "Personal" key on the same portal.

<img src="images/settings.png" alt="Settings" width="360" />

## Adding accounts

Click **+ Add account** and fill in the type (Main/Smurf), Riot ID (`GameName#TAG`) and
region, and optionally tags, email, login username, a password, a goal rank and notes. The card fills in rank and match
data automatically; use **↻** to refresh.

<img src="images/addAccount.png" alt="Add account" width="360" />

## Good to know

- **Sign-in:** the **🔑** button copies that account's login username and launches the
  Riot Client — Riot has no public login API, so pasting your password is still manual.
  Optionally save a password per account (Edit → Password) and a **🔒** button appears
  to copy it too — it's encrypted at rest via the OS (Windows DPAPI/macOS Keychain/Linux
  libsecret, never a key stored in this app), decrypted straight to the clipboard from
  the main process, and never auto-typed or submitted into the client for you. The
  clipboard clears itself ~30s later, and saved passwords are excluded from backups
  (they're tied to this machine's OS account, so they wouldn't decrypt elsewhere anyway).
- **Sign out:** the active-account bar gets a **Sign out** button whenever someone's
  signed in on this PC. It's a real logout via the Riot Client's own local API (not a
  process kill) — the client reacts on its own and drops to its login screen, no
  relaunch needed, so you can switch straight to a different account. Riot Client
  refuses to sign out while League is still open, so this closes League first
  (gracefully, via its own shutdown command) — if you're in champion select or a
  match when you click it, that disconnects you and may count as leaving.
- **Backups:** **⚙ Settings → Backup accounts** exports your Account Types/notes/emails/logins
  and their Daily Records (the saved games, playtime and end-of-day rank behind rank
  history and the Stats tab; the current rank is refetched from Riot) to a JSON file. Automatic daily backups
  also go to `<userData>/auto-backups` (last 7 kept). These are all local-disk only —
  if the machine (or just its user profile) is lost, so are they.
- **Cloud backup (optional):** **⚙ Settings → Cloud backup** points the app at any
  folder — typically a OneDrive/Google Drive/Dropbox folder already syncing on this PC
  — and writes the same backup data there on a timer (last 5 kept), so it ends up
  off-machine without the app needing to sign into anything itself. Saved passwords can
  optionally ride along too, but never in plaintext and never under the OS-tied
  encryption above (see previous bullet) — they're instead encrypted with a passphrase
  you set, which is the only thing that can decrypt them back out and which the app
  never stores anywhere but a local, machine-tied cache used purely so scheduled
  backups don't need someone typing it in every few hours. Forgetting that passphrase
  means the passwords in every backup made with it are unrecoverable, same as forgetting
  a master password anywhere else — write it down somewhere real.
- **Keyboard shortcuts:** `Ctrl+F` search, `Ctrl+N` add account, `Ctrl+R` refresh all,
  `Ctrl+=`/`Ctrl+-`/`Ctrl+0` (or `Ctrl`+scroll) to zoom in/out/reset — remembered
  between launches.
- **Net LP today** only counts games the app was open for start-to-finish, so it can
  undercount on a day the app wasn't running the whole time — the W/L count above it is
  always complete since it's rebuilt from real match history instead.

## Project layout

- `main.js` — Electron entry point: window setup, IPC registration, background timers
- `ipc/` — one file per IPC domain (settings, accounts, Riot data, mastery, backup,
  cloud backup, League Client, live game, tray, updates, stats), each exposing a
  `registerXIpc()`
- `lib/` — domain logic: storage, rank math, match history, goals, notifications,
  mastery, backups, tags, CSV export, tray, auto-update, the live game view, Loot
  (`loot.js`: the stored shape, its restore sanitiser and the `lootVisible` default),
  Decay (`decay.js`: the countdown, stale check and notification rule), and the local
  League Client (LCU) / Riot Client integration (collections, Loot, Decay, honor,
  penalties). For Stats: `dailyRecords.js` (Daily Records: the `dailyRecords.json`
  layout, writing a day, pruning, the backup merge), `historyFill.js` (the
  background fill of past days from match history), `queues.js` (Queue display
  names) and `accountColors.js` (each Account's stored colour slot, so its colour
  never depends on its place in the list)
  - `lib/riotApi/` — all outbound Riot API calls; the API key never leaves the main
    process: `http.js` (`riotGet` and response parsing, the only way out to the API,
    and the key check), `dataDragon.js` (static data and icon URLs), `accountData.js`
    (everything a card shows for one account), `matches.js` (match details and
    paging, game details and timelines), `liveGameLookups.js` (active game and
    per-player ranks for the live game panel) and `mastery.js` (the champion mastery
    widget), behind `index.js`
  - `lib/leagueClient/` — the local League Client (LCU): `connection.js` (lockfile and
    the LCU HTTP helpers every other part goes through), `inventory.js` (wallet and
    collection), `loot.js` (Loot, read in the same pass as the wallet), `standing.js` (honor and penalties), `decay.js` (Days Until Decay), `gameflow.js` (game flow and
    per-game LP capture), `signedInPoll.js` (the regular poll of the Signed-in Account) and `liveGameContext.js`
    (read-only champ select for the live game panel), behind `index.js`
- `preload.js` — the sandboxed bridge between the UI and the main process
- `scripts/screenshots/` — `npm run screenshots`: `seed.js` (the made-up accounts),
  `launch.js` (the app with Riot and the League Client stubbed out, and the captures)
  and `run.js` (runs both)
- `src/` — the UI (`index.html`, `styles.css`), as native ES modules with no bundler
  - `src/renderer.js` — the entry module (`<script type="module">`): init and event
    wiring
  - `src/renderer/*.js` — one module per feature. No feature module imports the entry;
    the few functions features call back into (open the account modal, redraw or
    refresh the Signed-in Account widget) are handed over by the entry in
    `entryActions` in `shared.js`
    - `shared.js` — shared state (the Accounts, settings, Regions, the sort, the
      Signed-in Account status, the API key state), each changed through its setter,
      plus leaf helpers and the readable error messages
    - `accountList.js` — draws the Account list in filter and sort order, and the
      roster distribution
    - `cards.js` — one card per Account, drag-to-reorder, notes drafts
    - `loot.js` — the Loot row on each card and its checklist in Settings
    - `decay.js` — the Decay warning on Diamond+ cards
    - `accountActions.js` — refresh, sign in, copy password, delete with Undo
    - `accountModal.js` — the add/edit account modal and its tag editor
    - `modals.js` — what every modal shares: close routing and focus handling
    - `signedInAccount.js` — the Signed-in Account widget: the League Client poll,
      mirroring its data onto the matching card, the tray status, sign out
    - `refreshSchedule.js` — the post-game refresh of one card and the midnight
      refresh of every card
    - `today.js` — the Today strip on each card
    - `filters.js` — search, type, rank and tag filters
    - `find.js` — find a champion or skin across Accounts
    - `collection.js` — the champion catalog and the owned-collection modal
    - `mastery.js` — the mastery widget
    - `dailyData.js` — the Daily Records in the UI: loading them, day keys, rank
      series and Queue totals
    - `charts.js` — the SVG charts (line chart, net bars, sparklines, mini bars), the
      rank ladder they plot on (rank points, rank text, axis labels) and Account
      colours (from each Account's colour slot)
    - `rankHistory.js` — the Rank history section on each card
    - `statsData.js` — Stats figures: Periods, Seasons, "Only main", Queue grouping,
      daily net LP
    - `stats.js` — the Stats tab: the Accounts | Stats switch, side panel, ranked and
      unranked views
    - `gameDetails.js` — the game details popup and its tabs
    - `liveGame.js` — the live game panel
    - `settings.js` — the Settings modal, Appearance, compact view and zoom
    - `backup.js` — backup export and restore, cloud backup, the backup passphrase,
      CSV export
    - `updateBanner.js` — the auto-update banner and "check for updates"
- `test/` — `node:test` suite (`npm test`); no network, and never touches your real data
  - `test/*.test.js` — main-process tests (IPC handlers against a temp data folder, `lib/`)
  - `test/renderer/` — UI tests, which load the renderer modules into a `vm` with a fake
    DOM: a `<module>.test.js` for most renderer modules, `misc.test.js` for the entry and the
    shared helpers, `accountIdentity` and `accountType` for those rules across modules,
    `fakeDom` and `moduleGraph` for the test helpers themselves (`moduleGraph` also
    checks that no feature module imports the entry)
  - `test/helpers/` — shared test helpers: the Electron stub, the fake DOM and the
    renderer loader

Your data lives in Electron's per-user app data folder (`%APPDATA%/league-acc-manager/`
on Windows) as `settings.json`, `accounts.json`, `mastery.json`, `matchCache.json` and `dailyRecords.json` —
never inside the project folder itself.

