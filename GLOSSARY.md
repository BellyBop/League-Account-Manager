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
