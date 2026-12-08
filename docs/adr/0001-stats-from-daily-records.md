# Stats and rank history are built from Daily Records, and rank is tracked only from ship day

Rank history, the per-card history section and the Stats tab all read from Daily Records: one saved summary per Account per day, holding wins, losses and playtime for every Queue, plus the end-of-day rank for each ranked Queue. They do not read the per-game LP log, even though that holds real per-game LP. The LP log only contains games this app watched end on this PC, so any game played elsewhere, or with the app closed, would leave a gap. A daily rank reading diffed on the normalised tier+division+LP scale covers those games too.

Wins, losses and playtime are filled backwards from match history as far as Riot's API allows. Rank cannot be: Riot keeps no record of an Account's past rank. So rank and LP lines start on the day this shipped, and the UI says so. Daily Records are therefore the only copy of that rank history, which is why they are included in backups.

## Considered Options

- **Per-game LP log as the source.** Exact per game, but incomplete for any game the app didn't see. Rejected for graphs; it still drives the Today strip's LP.
- **Fill only gaps after the first Daily Record.** Cheaper on API calls, but Lifetime and Season periods would show almost nothing for months. Rejected: a slow background fill is acceptable.
