# Stats and rank history are built from Daily Records, and rank is tracked only from ship day

Rank history, the per-card history section and the Stats tab all read from Daily Records: one saved summary per Account per day, holding wins, losses and playtime for every Queue, plus the end-of-day rank for each ranked Queue. They do not read the per-game LP log, even though that holds real per-game LP. The LP log only contains games this app watched end on this PC, so any game played elsewhere, or with the app closed, would leave a gap. A daily rank reading diffed on the normalised tier+division+LP scale covers those games too.

Wins, losses and playtime are filled backwards from match history as far as Riot's API allows. Rank cannot be: Riot keeps no record of an Account's past rank. So rank and LP lines start on the day this shipped, and the UI says so. Daily Records are therefore the only copy of that rank history, which is why they are included in backups.

**Amended (2026-12-10): the LP log fills days with no rank.** A day keeps the rank from its last refresh, so the games of the first day a rank was saved were already inside the starting reading and never showed as LP gained. Now, on start-up and after each refresh, the LP log fills in rank where a day and ranked Queue have none. A day's last captured game gives that day's rank. The first captured game's "before" rank goes on the day before. A rank saved by a refresh is never replaced. What the log gives is saved into the Daily Records, because the log keeps only its newest 40 games. Rank lines can therefore start before ship day, as far back as the log goes, and "Rank tracked since" says so. The graphs still read only Daily Records. The log is a fallback for missing days, never a replacement.

## Considered Options

- **Per-game LP log as the source.** Exact per game, but incomplete for any game the app didn't see. Rejected as the graphs' source; it still drives the Today strip's LP, and since the amendment it fills in Daily Record rank for days with none.
- **Fill only gaps after the first Daily Record.** Cheaper on API calls, but Lifetime and Season periods would show almost nothing for months. Rejected: a slow background fill is acceptable.
