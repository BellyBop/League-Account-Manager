# League Account Manager

A desktop app for one player to track their own League of Legends accounts (mains and smurfs) side by side.

## Accounts

**Account**:
One Riot account the player tracks, shown as one card. An Account is identified by its Identity Key; no two Accounts share one.
_Avoid_: card, profile, smurf (as a generic word)

**Identity Key**:
An Account's Riot ID, ignoring letter case and spaces around it or on either side of the `#` (so `Faker #KR1` and `Faker#KR1` match), together with its Region. The same Riot ID on two Regions is two Accounts.
_Avoid_: account id (that is the internal storage id), duplicate key

**Riot ID**:
The player-facing name of an Account, written `GameName#TAG`.
_Avoid_: summoner name, username

**Region**:
The Riot server an Account plays on, such as OCE or EUW.
_Avoid_: server, shard, platform

**Account Type**:
Whether an Account is a Main or a Smurf.
_Avoid_: label, kind, category

**Login**:
The username and optional saved password used to sign in to an Account.
_Avoid_: credentials, account (for the username)

**Signed-in Account**:
The Account currently signed in to the Riot Client on this PC.
_Avoid_: active account, current account, logged-in account

**Daily Record**:
A saved summary of one Account's day: for each Queue it played, that day's wins, losses and playtime, and the Solo/Duo, Flex and Ranked 5s rank it ended the day on (from the day's last refresh or, for a day with none, from the LP Log's Captured Games), plus the rank after each ranked game the app captured that day and every ranked game Riot's match history lists for it. Rank history and stats are built from Daily Records.
_Avoid_: snapshot, history entry, log (the LP Log is a different thing)

**Saved Rank**:
The rank a refresh read for a ranked Queue and saved into that day's Daily Record. The LP Log fills in a day's rank only where there is no Saved Rank, and never replaces one.
_Avoid_: snapshot, rank reading (in UI text)

**LP Log**:
Each Account's list of its newest 40 Captured Games, with its rank before and after each one. The app writes it on this PC, so it holds only games the app saw end.
_Avoid_: lp history, match history (that is Riot's)

**Captured Game**:
A ranked game the app saw end on this PC, so the LP Log holds its real LP change.
_Avoid_: tracked game, logged game

**Missed Game**:
A ranked game in Riot's match history with no Captured Game for it, because the app was closed or the game was played elsewhere. Riot gives its result but not its LP, so its rank and LP are estimated and shown marked "est." or "~". Its result and figures are real.
_Avoid_: estimated game (only its rank and LP are estimated)

**Match Cache**:
The app's saved copy of each recent game's light details from Riot's match history (result, champion, figures), kept for 30 days. Its ranked games are copied into Daily Records so they outlast it.
_Avoid_: match history (that is Riot's own)

**Rank Progression**:
One Account's rank in one ranked Queue, game by game: its Captured Games, Missed Games and each day's rank (a Saved Rank, or one the LP Log filled in) in the order they happened. The Rank charts draw it, a dot per game; a day's rank is shown as "Known rank".
_Avoid_: rank history (that is the card section and its day-by-day data), LP graph

**Game Panel**:
The details of the one game picked on a Rank Progression chart: result, champions, LP change, rank and match figures.
_Avoid_: tooltip, popup (the game details popup is a different thing)

**Queue**:
The kind of game an Account played, such as Solo/Duo, Flex, ARAM or Arena. Only Solo/Duo, Flex and Ranked 5s are ranked Queues.
_Avoid_: game mode, mode

**Loot**:
The crafting items an Account holds in the League Client: essences, keys and key fragments, chests, champion and skin shards, and event tokens. Blue Essence and RP are not Loot.
_Avoid_: inventory (that is the whole collection), hextech, crafting

**Decay**:
The automatic loss of Solo/Duo rank that a Diamond-or-higher Account suffers when it goes too long without playing ranked Solo/Duo.
_Avoid_: inactivity (except for Riot's own "inactive" flag), rank loss

**Days Until Decay**:
How many days a Diamond-or-higher Account can go without a ranked Solo/Duo game before Decay begins, as the League Client last reported it.
_Avoid_: decay bank, grace period

## Riot systems

**Riot API**:
Riot's public web API, which serves rank and match history for any Account.
_Avoid_: Riot client (for the web API), Riot server

**Riot Client**:
Riot's launcher on this PC, which handles signing in and out.
_Avoid_: launcher, Riot API

**League Client**:
The League of Legends game client on this PC. It is the only source of collections, honor and penalties.
_Avoid_: LCU (outside code), game client
