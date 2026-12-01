#!/usr/bin/env python3
"""Refresh data/stats.json from the NHL's public stats API.

Runs in GitHub Actions (see .github/workflows/stats.yml). Browsers can't call
the NHL API directly (no CORS), so the site reads the JSON this writes.

- Finds NHL player ids for prospects we haven't matched yet (cached in data/ids.json).
- Pulls each player's season totals across every league from /player/{id}/landing.
- Writes this season's lines and last season's lines per player.
  NHL lines also carry FHL points: G + A + 1 per PP, SH and game-winning goal
  (goalies: 2 per win, 3 per shutout, 1 per OT loss).
No third-party packages needed.
"""
import json, re, sys, time, unicodedata, urllib.parse, urllib.request
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
UA = {"User-Agent": "fhl-prospects-stats/1.0"}
RETRY_MISS_DAYS = 7


def get(url, tries=3):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=20) as r:
                return json.load(r)
        except Exception as e:  # network blips, 429s
            if i == tries - 1:
                print(f"  fail {url}: {e}", file=sys.stderr)
                return None
            time.sleep(1.5 * (i + 1))


def norm(s):
    return re.sub("[^a-z]", "", unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode().lower())


def season_ids(season):
    cur = int(season)
    prev = int(str(int(season[:4]) - 1) + season[:4])
    return cur, prev


def find_id(p):
    last, first = [x.strip() for x in p["n"].split(",", 1)]
    q = urllib.parse.quote(f"{first} {last}")
    res = get(f"https://search.d3.nhle.com/api/v1/search/player?culture=en-us&limit=20&q={q}") or []
    want = p["k"]
    born_lo = date.today().year - p["age"] - 2
    for r in res:
        nm = r.get("name") or ""
        parts = nm.split(" ", 1)
        if len(parts) < 2 or norm(parts[1]) + "|" + norm(parts[0]) != want:
            continue
        pid = int(r["playerId"])
        land = get(f"https://api-web.nhle.com/v1/player/{pid}/landing")
        if not land:
            continue
        b = land.get("birthDate") or ""
        if b and int(b[:4]) < born_lo:
            continue  # same name, older player
        return {"id": pid, "b": b}, land
    return None, None


def lines_for(land, season):
    out = []
    for s in land.get("seasonTotals") or []:
        if s.get("season") != season or s.get("gameTypeId") != 2:
            continue
        gp = s.get("gamesPlayed") or 0
        if not gp:
            continue
        lg = s.get("leagueAbbrev") or "?"
        tm = (s.get("teamName") or {}).get("default") or (s.get("teamCommonName") or {}).get("default") or ""
        o = {"lg": lg, "tm": tm, "gp": gp}
        if "wins" in s or "savePctg" in s:
            o.update(w=s.get("wins") or 0, sv=s.get("savePctg"))
            if lg == "NHL":
                o["fp"] = 2 * (s.get("wins") or 0) + 3 * (s.get("shutouts") or 0) + (s.get("otLosses") or 0)
        else:
            g, a = s.get("goals") or 0, s.get("assists") or 0
            o.update(g=g, a=a, p=s.get("points", g + a))
            if lg == "NHL":
                o["fp"] = g + a + (s.get("powerPlayGoals") or 0) + (s.get("shorthandedGoals") or 0) + (s.get("gameWinningGoals") or 0)
        out.append(o)
    return out


def save_history(out):
    """Keep roughly weekly snapshots of this season's lines (last 70 days) so the
    site can show who moved most over the past month."""
    hp = DATA / "history.json"
    hist = json.loads(hp.read_text()) if hp.exists() else {"dates": {}}
    dates = hist.setdefault("dates", {})
    today = out["asof"]
    snap = {k: v["cur"] for k, v in out["players"].items() if v.get("cur")}
    kept = sorted(d for d in dates if d != today)
    # Keep about one snapshot per week: if the one before the newest is under a week
    # old, the newest is an in-between day and gets replaced by today's.
    if len(kept) >= 2 and (date.fromisoformat(today) - date.fromisoformat(kept[-2])).days < 7:
        del dates[kept[-1]]
    dates[today] = snap
    cutoff = (date.fromisoformat(today) - timedelta(days=70)).isoformat()
    for d in [d for d in dates if d < cutoff]:
        del dates[d]
    hp.write_text(json.dumps(hist, ensure_ascii=False, separators=(",", ":")) + "\n")


def main():
    roster = json.loads((DATA / "players.json").read_text())
    ids_path = DATA / "ids.json"
    ids = json.loads(ids_path.read_text()) if ids_path.exists() else {}
    old = json.loads((DATA / "stats.json").read_text()) if (DATA / "stats.json").exists() else {"players": {}}
    cur_s, prev_s = season_ids(roster.get("season", "20262027"))
    now = datetime.now(timezone.utc)
    stats, n_new, n_ok = {}, 0, 0

    for p in roster["players"]:
        if "D" in p["pos"] and "G" not in p["pos"]:
            continue  # defensemen are left out of the report
        k = p["k"]
        entry = ids.get(k)
        land = None
        if not entry or (entry.get("miss") and now - datetime.fromisoformat(entry["miss"]) > timedelta(days=RETRY_MISS_DAYS)):
            found, land = find_id(p)
            if found:
                ids[k] = found
                n_new += 1
                print(f"  matched {p['n']} -> {found['id']}")
            else:
                ids[k] = {"miss": now.isoformat(timespec="seconds")}
            time.sleep(0.2)
        entry = ids.get(k) or {}
        if not entry.get("id"):
            if k in old["players"]:
                stats[k] = old["players"][k]  # keep whatever we had
            continue
        land = land or get(f"https://api-web.nhle.com/v1/player/{entry['id']}/landing")
        time.sleep(0.15)
        if not land:
            if k in old["players"]:
                stats[k] = old["players"][k]
            continue
        cur, prv = lines_for(land, cur_s), lines_for(land, prev_s)
        if cur or prv:
            stats[k] = {"cur": cur, "prv": prv}
        n_ok += 1

    ids_path.write_text(json.dumps(ids, ensure_ascii=False, indent=1) + "\n")
    out = {"asof": date.today().isoformat(), "source": "api-web.nhle.com", "players": stats}
    (DATA / "stats.json").write_text(json.dumps(out, ensure_ascii=False, indent=1) + "\n")
    save_history(out)
    print(f"done: {n_ok} players fetched, {n_new} new ids, {len(stats)} with stats")


if __name__ == "__main__":
    main()
