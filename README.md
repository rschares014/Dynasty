# Dynasty
Salary cap dynasty fantasy football league tracker and manager

# Dynasty League Manager

A React + Firebase app for live dynasty-league rosters, contracts, salary caps, waivers, trade proposals, and rookie/free-agent auction rooms. Netlify hosts the static app; Firebase Authentication and Cloud Firestore provide sign-in and real-time shared data.

## Run locally

1. Create a Firebase project and register a Web app.
2. Enable **Authentication → Email/Password** and create a Cloud Firestore database.
3. Copy `.env.example` to `.env.local` and fill in the Firebase Web app configuration.
4. Publish `firestore.rules` to the project’s Firestore database.
5. Run:

   ```sh
   npm install
   npm run dev
   ```

The first user to create a league code becomes its commissioner. The commissioner adds each team and manager email; managers create an account using that email and join with the league code.

## Deploy to Netlify

Connect this repository to Netlify. The checked-in `netlify.toml` runs `npm run build`, publishes `dist`, and routes app paths to the SPA entry point. Add all six `VITE_FIREBASE_*` values from `.env.example` to Netlify’s environment variables and deploy. Firebase web configuration is public client configuration; Firestore rules provide access control.

## Current league behavior

- The active roster limit defaults to 25; IR (3) and Taxi (3) are separate extra slots. Taxi assignments require a rookie.
- My Team shows the active roster separately from Taxi, IR, and dead cap contracts; roster slot and contract controls remain available in each player section.
- The League cap-space leaderboard can show the current season and four future seasons, using existing contracts, dead money, and the current salary cap.
- League members can view every team’s roster, current cap space, and five-year cap outlook; only the team owner or an active commissioner can make roster changes.
- The Contracts tab lists all rostered players under contract, with position sorting and filtering, annual salary, remaining years and value, and trade targets visible only to the manager and commissioner. CSV export includes all current contracts sorted by position, regardless of filters. Targets are separate from the public trade block and the free-agent watchlist.
- Auction salary is an annual cap charge. Cutting an unexpired player moves the remaining annual charges to dead money.
- Contract years can be set from 1–5 during auctions and edited by the owner before the season is locked.
- Rookie auction nominees must be rookies (DB-position players are excluded) and the current-round pick owner nominates. Each nomination starts with 20 seconds; every valid bid resets the timer to 10 seconds. After matching rights are resolved or expire, the player is automatically added to the winning roster and the draft advances through all three rounds. If nobody bids, the nominator wins at $1 for one year, subject to any other team's matching rights. The pick owner cannot bid and may match the winning salary at a 10% discount.
- Rookie nominations require a saved pick order; if it is missing, the commissioner must reopen the rookie draft to initialize it. Owners cannot bid on players for whom they hold matching rights.
- The draft room's current-season board shows three rounds of pick owners and nominated players, including traded picks. Results recorded before pick-level tracking are shown as unavailable; the board refreshes when the season advances.
- After a player's contract expires, the former team can assign up to three franchise tags from the offseason player pool before the season starts. Removing a tag frees that slot. Tagged free agents give the former team matching rights; that team cannot bid on that player.
- Advancing a season locks in-app waiver claims until the rookie draft is complete and the commissioner closes and explicitly marks the free-agent draft complete in the draft room. Resetting the draft also locks waivers. Existing leagues remain unchanged until the next advance or reset. Draft awards and franchise tagging remain available while claims are locked; Sleeper roster sync and commissioner roster overrides are separate.
- Waiver claims use the manager’s entered bid as the one-year salary/FAAB amount and are marked as waiver acquisitions; waiver players do not receive franchise-tag rights.
- A trade proposal can include players and draft picks. Expand an offer to see its assets and projected cap impact for both teams. The target manager accepts or declines; declined offers are hidden from trade history. A commissioner finalizes accepted trades after checking cap and roster limits. Proposers may delete their offers for everyone. Season advancement removes offers other than accepted trades awaiting finalization. Older offers containing picks without saved identities must be recreated before acceptance or finalization.
- Team owners can put rostered players on a league-wide trade block, visible to all owners in the Trades tab.
- Commissioners can assign current-season picks (per team or all at once) and move any pick between teams in Commissioner → Draft pick ownership. Moves update the draft board and turn order; used picks and the pick on the block are locked until the draft is reset.
- Commissioners can manually sync the current season's rookie draft order and traded picks from Sleeper before the rookie draft starts. This replaces current-season picks, including in-app trades. Future rookie picks for the next two seasons are synced separately; the next season’s projected pick slots use non-playoff teams by Max PF followed by playoff teams by Max PF.
- The player pool and draft room can sort by the league season’s ADP or PPR season-long projected points.
- Commissioners can rename teams, override any roster, undo cut-player transactions, clear rosters, edit pick ownership, schedule league dates, and advance seasons.
- Commissioners can switch commissioner mode off to use the manager-facing league view; this hides commissioner controls without changing league permissions.
- Commissioners can import contract CSVs using the `TeamName`, `PlayerName`, `Pos`, `NFLTeam`, `Salary`, `Years`, `Roster status`, and `Waiver tag` columns. The importer matches player names against Sleeper records, infers blank positions, and requires manual resolution of ambiguous or unmatched names and team names before writing. Roster rows update player contracts and are immediately removed from the available player pool; cut rows become dead contracts and remain eligible as free agents. Existing players not listed in the CSV are left unchanged.

## Sleeper notes

Enter the league ID and each team’s Sleeper username, display name, or user ID in Commissioner settings. Use **Sync current rookie draft** before the local draft starts to import the current season's set linear or snake order and traded picks. Exactly one Sleeper draft for that season must exist, with at least three rounds and a slot assigned to every team. Syncing replaces current-season picks, including in-app trades; it cannot change an in-progress draft. The app checks Sleeper rosters, league scoring settings, and traded picks once per day at midnight while a commissioner is signed in and the app is open in a visible browser tab. Team wins, losses, ties, points for, points against, and Max PF are imported from Sleeper’s roster settings and shown on the league overview; Max PF also updates the rookie-order fallback. Completed roster moves, player trades, waiver bids, and ownership of rookie picks for the next two seasons are synced automatically, including while a local rookie draft is in progress. The next season’s pick slots are projected using non-playoff teams by Max PF followed by playoff teams by Max PF; later-season picks do not have a projected slot yet. Existing player contracts are preserved when players move between teams, while dropped players’ remaining contracts become dead money. Newly imported players receive at least a $1 contract; completed waiver additions use the Sleeper FAAB bid as their salary (with a $1 minimum). Use **Sync future rookie picks** for an initial/manual sync; matching Sleeper usernames, display names, or user IDs are required for every team. Refreshing the player pool loads the selected league season’s ADP and sums weekly regular-season PPR projections into season totals. The pool refreshes for the next league season when the commissioner advances it, and older pool data is automatically refreshed once when a commissioner opens the app. Sleeper search rank is used as the ADP fallback when season ADP is unavailable; future-season projections may not be published yet, so refresh the pool again when Sleeper makes them available. Drafting a player from the pool removes that player from the available pool. Sleeper data is read-only: the app does not send changes back to Sleeper.
The commissioner CSV importer reads files locally in the browser and fetches Sleeper’s public NFL player records to match names. It does not upload the CSV. Defensive backs (`DB`) are supported in roster and contract records, but the available player pool only displays QB, RB, WR, TE, DEF, and K.

## Data/security setup

League data is scoped under `leagues/{leagueCode}`. Each manager has a membership document keyed by normalized email. Publish the included Firestore rules before inviting managers and after updating the app. The rules restrict team edits to that team’s owner and league-wide configuration to the commissioner. Auction bidding, waiver claims, trade finalization, and pick-owner changes use Firestore transactions to avoid applying changes against stale data.

This starter does not include Firebase Cloud Functions or a backend scheduler. Auction timers require a league member to have the app open; automatic awards require the winner or commissioner to have it open, and resume when either reconnects. Automatic Sleeper checks pause when the commissioner closes the app; scheduled league dates are saved and displayed, but a commissioner must manually lock/open the season and draft rooms. Client-side checks and Firestore rules alone cannot enforce every multi-document cap/roster invariant against a modified client; for strict production enforcement, route auction, waiver, trade, season-advance, and roster mutations through trusted server-side functions and enforce deadlines there.
