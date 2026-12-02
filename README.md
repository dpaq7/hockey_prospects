# FHL Prospect Report

A phone- and laptop-friendly prospect tool for the FHL keeper league, in five tabs:

- **League:** the #1 target in the league, top 10 targets, top 10 under- and over-valued prospects (Tartan Army's bargains flagged as trade bait), and the biggest risers and fallers.
- **Teams:** every team's top 3 targets plus top 3 under- and top 3 over-valued prospects.
- **My team:** a whole-team view with hot prospect alerts, contracts coming up, and an "Analyze with Claude" read.
- **Players:** every prospect in one searchable list, filtered by tag (under-valued, over-valued, hot, contract up, playing in NHL, No FHL), team, position, age, NHL PE and contract year, with several sort orders.
- **Trade:** a mock trade between your team and any other. Tap players on either side to build the deal; the trade table shows their stats side by side and a bar shows who the deal favours by trade value (0 to 100, from each player's target-score rank). Your trade is saved in this browser.

Every prospect gets a value score from −5 (over-valued) to +5 (under-valued), an NHL PE (projected FHL points per 82 NHL games at this season's league-adjusted pace), an ETA estimate, and, after a Claude refresh, an NHL comparable. Defensemen are left out entirely (Dan's call); the report covers forwards, and goalies appear in the My team, Players and Trade tabs.

## How it works

- `index.html`, `app.js`, `style.css`: the site. It ranks every prospect in the browser from the JSON in `data/`.
- `data/players.json`: prospect lists by fantasy team (from the weekly Superpack). Update this when rosters change.
- `data/stats.json`: this season's and last season's stats in every league. Written by the daily GitHub Action.
- `data/notes.json`: the hand-written takes from the last weekly report. Shown until Claude re-assesses.
- `data/ids.json`: NHL player ids, matched automatically by the stats job.
- `data/history.json`: roughly weekly snapshots kept by the stats job, used for the past-month movers.
- `scripts/update_stats.py` + `.github/workflows/stats.yml`: daily stats refresh from the NHL's public API (the API blocks browser calls, so this runs server-side). Run it any time from **Actions > Update prospect stats > Run workflow**.

## The Refresh button

1. Reloads the latest `data/stats.json` and re-ranks everything.
2. If an Anthropic API key is saved in this browser, asks Claude (one request per team) to re-pick the top 3 and the value picks and write fresh takes. If no key is saved, it asks for one.

The key is stored only in the viewer's browser (localStorage) and sent only to `api.anthropic.com`. It is never committed. Anyone else who opens the site needs their own key to use the AI step; everyone can see the stats and saved takes without one.

Claude requests use `claude-opus-5-5` with structured JSON output and server-side fallbacks (`fallbacks: "default"`), so a declined request is retried on Anthropic's recommended fallback model.

## Turning on GitHub Pages

Settings > Pages > Build and deployment: **Deploy from a branch**, branch `main`, folder `/ (root)`. The site will then be at https://dpaq7.github.io/hockey_prospects/.

If the stats job ever fails at the "Commit" step with a permission error, set Settings > Actions > General > Workflow permissions to **Read and write permissions**.
