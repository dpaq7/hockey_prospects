# FHL Prospect Report

A phone- and laptop-friendly prospect tool for the FHL keeper league, in five tabs:

- **League:** this week's moves (the Tartan Army forward to sell high and the forward on another team to buy low, reset every Monday morning), the #1 target in the league, top 10 targets, top 10 under- and over-valued prospects (Tartan Army's bargains flagged as trade bait), and the biggest risers and fallers.
- **Teams:** every other team seen from Tartan Army's side: their top 3 to target, who is under-priced (ask about) and over-priced (don't pay full value), and which of your forwards they'd likely want back, each with a one-tap mock trade.
- **My team:** Tartan Army's whole list with hot prospect alerts, contracts coming up, and an "Analyze with Claude" read. The team picker turns the tab into a scouting page for any other team, still written for Tartan Army: who to target, what they'd want back, buy windows (cold weeks), whose price is rising, and a Claude read that says who to go after and what to offer. The app always speaks to the Tartan Army manager, whichever team is on screen.
- **Players:** every prospect in one searchable list, filtered by tag (under-valued, over-valued, hot, contract up, playing in NHL, No FHL), team, position, age, NHL PE and contract year, with several sort orders.
- **Trade:** a mock trade between your team and any other. Tap players on either side to build the deal; the trade table shows their stats side by side and a bar shows who the deal favours by trade value (0 to 100, from each player's target-score rank). Your trade is saved in this browser.

Every prospect gets a value score from −5 (over-valued) to +5 (under-valued), an NHL PE (projected FHL points per 82 NHL games at this season's league-adjusted pace), an ETA estimate, and, after a Claude refresh, an NHL comparable. Defensemen are left out entirely (Dan's call); the report covers forwards, and goalies appear in the My team, Players and Trade tabs.

## How it works

- `index.html`, `app.js`, `style.css`: the site. It ranks every prospect in the browser from the JSON in `data/`.
- `data/players.json`: prospect lists by fantasy team (from the weekly Superpack). Update this when rosters change.
- `data/stats.json`: this season's and last season's stats in every league. Written by the daily GitHub Action.
- `data/notes.json`: the hand-written takes from the last weekly report. Shown until Claude re-assesses.
- `data/ids.json`: NHL player ids, matched automatically by the stats job.
- `data/history.json`: one snapshot per week (the first run of each week, normally Monday 5 AM Eastern) plus the latest day, kept by the stats job. Used for this week's moves and the past-month movers.
- `scripts/update_stats.py` + `.github/workflows/stats.yml`: daily stats refresh from the NHL's public API (the API blocks browser calls, so this runs server-side). Run it any time from **Actions > Update prospect stats > Run workflow**.

## This week's moves

Each forward's scoring over the last week (the newest weekly snapshot against the one before it, 2+ games) is put on the same league-adjusted scale as NHL PE and compared with the pace the model expected coming in. The sell-high is your biggest over-performer. The buy-low is the biggest under-performer among the top half of forwards on other teams, weighted toward better prospects. The picks hold until the next Monday run.

## The Refresh button

1. Reloads the latest `data/stats.json` and re-ranks everything.
2. If an Anthropic API key is saved in this browser, asks Claude (one request per team) to re-pick the top 3 and the value picks and write fresh takes. If no key is saved, it asks for one.

The key is stored only in the viewer's browser (localStorage) and sent only to `api.anthropic.com`. It is never committed. Anyone else who opens the site needs their own key to use the AI step; everyone can see the stats and saved takes without one.

Claude requests use `claude-opus-5-5` with structured JSON output and server-side fallbacks (`fallbacks: "default"`), so a declined request is retried on Anthropic's recommended fallback model.

## Turning on GitHub Pages

Settings > Pages > Build and deployment: **Deploy from a branch**, branch `main`, folder `/ (root)`. The site will then be at https://dpaq7.github.io/hockey_prospects/.

If the stats job ever fails at the "Commit" step with a permission error, set Settings > Actions > General > Workflow permissions to **Read and write permissions**.
