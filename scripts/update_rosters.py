"""Rebuild data/players.json from the commissioner's weekly FHL Superpack workbook.

    python3 scripts/update_rosters.py "FHL Superpack 26-27 Week 12 Dec 14 .xlsx"

Reads the "Prospect Eligible" list on every team sheet plus the Standings sheet
(rank and GM). Draft info ("dr") is not in the workbook, so it is carried over
from the current players.json by player key; brand-new players get null. A
player whose name was re-spelled keeps their draft info (same team, last name
and age, similar first name) and is listed as RENAMED.
Prints what changed so the update can be checked. Needs openpyxl.
"""
import difflib
import json
import re
import sys
import unicodedata
from pathlib import Path

import openpyxl

DATA = Path(__file__).resolve().parent.parent / "data" / "players.json"
CODES = "BAS BER BOM CHI CON CRE EAG FLA GK HIT LAD MC NOR NYL PIS SLA SS TA WAS WER".split()
O = 16  # column index of the name in the Prospect Eligible block


def key(name):
    last, first = name.split(",", 1)
    norm = lambda s: re.sub(r"[^a-z]", "", unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode().lower())
    return f"{norm(last)}|{norm(first)}"


def squash(s):
    return re.sub(r"[^a-z]", "", str(s).lower().replace("the ", ""))


def week_label(path):
    m = re.search(r"Week\s*(\d+)\s+([A-Za-z]{3})\s*(\d+)", Path(path).name.replace("_", " "))
    return f"Week {m.group(1)} ({m.group(2)} {m.group(3)} Superpack)" if m else Path(path).stem


def main(path):
    old = json.loads(DATA.read_text())
    old_by_k = {p["k"]: p for p in old["players"]}
    old_team = {t["code"]: t for t in old["teams"]}
    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)

    standings = {}
    for r in wb["Standings"].iter_rows(min_row=2, max_row=30, max_col=3, values_only=True):
        if isinstance(r[0], (int, float)) and isinstance(r[1], str):
            standings[squash(r[1])] = (int(r[0]), r[2].strip())

    players, teams = [], []
    for code in CODES:
        rows = list(wb[code].iter_rows(min_row=1, max_row=130, max_col=30, values_only=True))
        name = (old_team.get(code) or {}).get("name") or rows[1][3]
        rank, gm = standings[squash(name)]
        t = {"code": code, "name": name, "rank": rank, "gm": gm}
        if (old_team.get(code) or {}).get("mine"):
            t["mine"] = True
        teams.append(t)
        for r in rows[5:]:
            n = r[O]
            if not (isinstance(n, str) and "," in n and isinstance(r[O - 1], (int, float))):
                continue
            k = key(n)
            pos = "".join(p.strip() for p in r[O + 3:O + 8] if isinstance(p, str) and p.strip() and p.strip() in "LCRDG")
            flag = r[O + 10] if isinstance(r[O + 10], str) else ""
            players.append({
                "k": k, "n": n.strip(), "t": code,
                "nhl": r[O + 1].strip() if isinstance(r[O + 1], str) else "",
                "age": r[O + 2], "pos": pos, "sal": r[O + 8],
                "exp": str(r[O + 9]) if r[O + 9] is not None else "",
                "nofhl": "NO FHL" in flag.upper(),
                "dr": (old_by_k.get(k) or {}).get("dr"),
            })
    teams.sort(key=lambda t: t["rank"])

    new_by_k = {p["k"]: p for p in players}
    assert len(new_by_k) == len(players), "duplicate player keys"
    renamed = {}
    for k in new_by_k.keys() - old_by_k.keys():
        p = new_by_k[k]
        for ok in old_by_k.keys() - new_by_k.keys():
            o = old_by_k[ok]
            if (o["t"], o["age"], ok.split("|")[0]) == (p["t"], p["age"], k.split("|")[0]) and \
                    difflib.SequenceMatcher(None, ok, k).ratio() > 0.85:
                p["dr"], renamed[k] = o["dr"], ok
    print(f"{len(players)} prospects on {len(teams)} teams (was {len(old['players'])})")
    for k, ok in sorted(renamed.items()):
        print(f"  RENAMED  {old_by_k[ok]['n']} -> {new_by_k[k]['n']}")
    for k in sorted(new_by_k.keys() - old_by_k.keys() - renamed.keys()):
        p = new_by_k[k]
        print(f"  ADDED    {p['n']} -> {p['t']} ({p['pos']}, {p['age']}, {p['sal']} thru {p['exp']})")
    for k in sorted(old_by_k.keys() - new_by_k.keys() - set(renamed.values())):
        print(f"  REMOVED  {old_by_k[k]['n']} (was {old_by_k[k]['t']})")
    for k in sorted(new_by_k.keys() & old_by_k.keys()):
        a, b = old_by_k[k], new_by_k[k]
        diffs = [f"{f}: {a[f]} -> {b[f]}" for f in ("t", "nhl", "age", "pos", "sal", "exp", "nofhl") if a[f] != b[f]]
        if diffs:
            print(f"  CHANGED  {b['n']}  " + "; ".join(diffs))
    for t in teams:
        o = old_team.get(t["code"])
        if o and o["rank"] != t["rank"]:
            print(f"  RANK     {t['name']}: {o['rank']} -> {t['rank']}")

    out = {"week": week_label(path), "season": old.get("season", "20262027"), "teams": teams, "players": players}
    DATA.write_text(json.dumps(out, ensure_ascii=False, indent=1) + "\n")


if __name__ == "__main__":
    main(sys.argv[1])
