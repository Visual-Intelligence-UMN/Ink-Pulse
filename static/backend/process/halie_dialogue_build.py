import argparse
import csv
import datetime as dt
import json
import math
import os
import pickle
import re
import sqlite3
import sys

DATASET = "halie_dialogue"
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.dirname(os.path.dirname(SCRIPT_DIR))  # .../static (this file is in static/backend/process)
IMPORT_DIR = os.path.join(STATIC_DIR, "import_dataset")
RUNS_DIR = os.path.join(IMPORT_DIR, "logs", "runs")
RAW_DIR = os.path.join(IMPORT_DIR, DATASET)
OUT_DIR = os.path.join(STATIC_DIR, "dataset", DATASET)
STATES_DIR = os.path.join(IMPORT_DIR, DATASET + "_block_states")
TURNS_CSV = os.path.join(IMPORT_DIR, "halie_dialogue_event_blocks.csv")

RATINGS = ["interestingness", "sensibility", "specificity", "humanness", "fluency"]

# topic badge (two letters in the UI) for each scenario, assigned by hand after reading the scenarios
CODES = [
    ("I was very happy about a time when i saw", "helped"),
    ("Jordan produced", "money"),
    ("Taylor looked behind", "torn"),
    ("Cameron brought their family", "play"),
    ("Tracy went to a party", "party"),
    ("Kendall couldn", "cable"),
    ("Robin and Tracy", "study"),
    ("I locked my keys", "keys"),
    ("I felt caring", "bags"),
    ("I was very happy when my grandmother", "scooter"),
    ("Robin went to Las Vegas", "vegas"),
    ("Cameron and Taylor were tossing", "icecubes"),
    ("I was holding my son", "vomit"),
    ("Lee was practicing", "clown"),
    ("I'm overly excited", "flying"),
    ("I was walking through my hallway", "ankle"),
    ("When my current girlfriend", "girlfriend"),
    ("Riley is throwing", "surprise"),
    ("Today,as i was leaving", "tire"),
    ("I had just moved to Texas", "texas"),
]


def code_of(scenario):
    for prefix, code in CODES:
        if scenario.startswith(prefix):
            return code
    return scenario


# ---------------------------------------------------------------- helpers
def clean(s):
    s = re.sub(r"\s*\n\s*", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def ulen(s):
    """Length in UTF-16 code units, which is what the JavaScript builders (and Quill) count."""
    return len(s.encode("utf-16-le", "surrogatepass")) // 2


def jnum(x):
    return int(x) if float(x).is_integer() else x


def rnd(x, n):
    """Round half up like JavaScript's Math.round (Python's round() is banker's rounding)."""
    f = 10 ** n
    return jnum(math.floor(x * f + 0.5) / f)


def num(v):
    if v is None or v == "":
        return None
    try:
        x = float(v)
    except ValueError:
        return None
    return None if math.isnan(x) else jnum(x)


def fmt(ms):
    return dt.datetime.fromtimestamp(int(ms // 1000), dt.timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


def read_csv(path):
    with open(path, "r", encoding="utf-8", newline="") as f:
        rows = list(csv.reader(f))
    head = [h.strip() for h in rows[0]]
    return [{h: (r[i].strip() if i < len(r) else "") for i, h in enumerate(head)} for r in rows[1:] if r]


# ---------------------------------------------------------------- step 1: extract
class _Obj:
    """Stand-in for the HELM classes (benchmark.adapter.InteractionTrace, ...), which are not installed."""

    def __setstate__(self, state):
        if isinstance(state, tuple) and len(state) == 2:
            for part in state:
                if isinstance(part, dict):
                    self.__dict__.update(part)
        elif isinstance(state, dict):
            self.__dict__.update(state)


class _Unpickler(pickle.Unpickler):
    def find_class(self, module, name):
        if module in ("datetime", "builtins", "collections", "copyreg", "_codecs"):
            return super().find_class(module, name)
        return type(name, (_Obj,), {})


def ts_ms(d):
    return int(d.replace(tzinfo=dt.timezone.utc).timestamp() * 1000 + 0.5)


BASE_EVENT = {
    "cursorRange": "", "currentCursor": 0, "currentSuggestions": [], "currentSuggestionIndex": 0,
    "currentHoverIndex": "", "currentN": "", "currentMaxToken": "", "currentTemperature": "",
    "currentTopP": "", "currentPresencePenalty": "", "currentFrequencyPenalty": "",
}


def extract(wanted):
    if not os.path.isdir(RUNS_DIR):
        print(f"{RUNS_DIR} not found; skipping extraction")
        return
    os.makedirs(RAW_DIR, exist_ok=True)
    seen = set()
    rounds = 0
    for run in sorted(os.listdir(RUNS_DIR)):
        db_path = os.path.join(RUNS_DIR, run, "interaction_traces.sqlite")
        if not os.path.exists(db_path):
            continue
        con = sqlite3.connect(db_path)
        for key, value in con.execute("select key, value from interaction_traces"):
            if key not in wanted or key in seen:
                continue
            trace = _Unpickler(__import__("io").BytesIO(value)).load()
            rs = trace.trace
            doc = clean(rs[0].request_state.instance.input) + "\n"
            lines = []

            def ev(name, source, t, delta):
                e = {"eventName": name, "eventSource": source, "eventTimestamp": t, "textDelta": delta, "currentDoc": doc}
                e.update(BASE_EVENT)
                lines.append(json.dumps(e, ensure_ascii=False))

            ev("system-initialize", "api", ts_ms(rs[0].time), "")
            for r in rs[1:]:
                ui = getattr(r, "user_input", None)
                user = clean(ui.input) if ui is not None and isinstance(getattr(ui, "input", None), str) else ""
                if not user:
                    continue
                rounds += 1
                rt = ts_ms(r.time)
                u = user + "\n"
                ev("text-insert", "user", rt, {"ops": [{"retain": ulen(doc)}, {"insert": u}]})
                doc += u
                result = r.request_state.result
                comps = getattr(result, "completions", None) or []
                reply = comps[0].text if comps and isinstance(getattr(comps[0], "text", None), str) else ""
                if clean(reply):
                    a = clean(reply) + "\n"
                    lat = max(1, round((getattr(result, "request_time", 0.1) or 0.1) * 1000))
                    ev("text-insert", "api", rt + lat, {"ops": [{"retain": ulen(doc)}, {"insert": a}]})
                    doc += a
            with open(os.path.join(RAW_DIR, key + ".jsonl"), "w", encoding="utf-8") as f:
                f.write("\n".join(lines) + "\n")
            seen.add(key)
        con.close()
    print(f"extracted {len(seen)} sessions, {rounds} user messages -> {RAW_DIR}")


# ---------------------------------------------------------------- step 2: build
def build(window):
    turns = read_csv(TURNS_CSV)
    by_sid = {}
    for r in turns:
        by_sid.setdefault(r["session_id"], []).append(r)
    sv_turn, reuse = {}, {}
    for r in turns:
        sv_turn[r["session_id"] + "|" + r["turn_id"]] = r
        q = num(r.get("dialogue_quality"))
        if q is not None:
            reuse[r["session_id"]] = q

    for d in (os.path.join(OUT_DIR, "json"), os.path.join(OUT_DIR, "segment_results"), STATES_DIR):
        os.makedirs(d, exist_ok=True)
    session_rows = []

    for sid, rows in by_sid.items():
        rows.sort(key=lambda r: int(r["turn_id"]))
        jf = os.path.join(RAW_DIR, sid + ".jsonl")
        if not os.path.exists(jf):
            print("no events for", sid, "(run without --skip-extract)", file=sys.stderr)
            continue
        with open(jf, "r", encoding="utf-8") as f:
            evs = [json.loads(l) for l in f.read().strip().split("\n")]
        t0 = evs[0]["eventTimestamp"]
        init = evs[0].get("currentDoc") or clean(rows[0]["prompt"]) + "\n"
        utts, turn_no = [], 0
        for e in evs:
            if e["eventName"] != "text-insert":
                continue
            ops = (e.get("textDelta") or {}).get("ops", [])
            text = clean("".join(o.get("insert", "") for o in ops))
            if not text:
                continue
            if e["eventSource"] == "user":
                turn_no += 1
            utts.append({"source": "api" if e["eventSource"] == "api" else "user", "turn": turn_no,
                         "text": text, "ts": e["eventTimestamp"]})
        if not utts:
            continue
        max_len = ulen(init) + sum(ulen(u["text"]) + 1 for u in utts)

        prev_ts = t0
        actions, segs, states, changed, block_text = [], [], [], [], []
        doc_len = ulen(init)
        ai_chars = total_chars = 0
        judge = reuse[sid] if sid in reuse else None
        judge = jnum(judge) if judge is not None else None

        for u in utts:
            add = u["text"] + "\n"
            # whole seconds from init_time: the app's replay frames use the same resolution
            end = u["ts"] // 1000 - t0 // 1000
            start = prev_ts // 1000 - t0 // 1000 if u["source"] == "user" else end
            prev_ts = u["ts"]
            len_before = doc_len
            doc_len += ulen(add)
            actions.append({
                "name": "text-insert", "text": add, "eventSource": u["source"], "event_time": fmt(u["ts"]),
                "pos": len_before, "count": ulen(add), "progress": rnd(doc_len / max_len, 4),
            })
            if u["source"] == "api":
                ai_chars += ulen(u["text"])
            total_chars += ulen(u["text"])
            block_text.append(add)
            keep = block_text[-2 * window:] if window else block_text
            states.append(init + "".join(keep))
            changed.append(ulen(add))
            s = sv_turn.get(sid + "|" + str(u["turn"])) if u["source"] == "api" else None
            segs.append({
                "sentence": rnd(doc_len / 3000, 4), "source": u["source"],
                "start_progress": rnd(len_before / max_len, 4), "end_progress": rnd(doc_len / max_len, 4),
                "start_time": rnd(start, 1), "end_time": rnd(end, 1), "last_event_time": rnd(end, 1),
                "residual_vector_norm": 0, "score": judge,
                "turn": u["turn"],
                "interestingness": num(s["interestingness"]) if s else None,
                "sensibility": num(s["sensibility"]) if s else None,
                "specificity": num(s["specificity"]) if s else None,
                "humanness": num(s["humanness"]) if s else None,
                "fluency": num(s["fluency"]) if s else None,
                "model": rows[0]["model"],
            })
        # strict uniqueness of the rounded times (the app matches segments by start/end time)
        for key in ("start_time", "end_time", "last_event_time"):
            prev = -1
            for sg in segs:
                if sg[key] <= prev:
                    sg[key] = rnd(prev + 0.1, 1)
                prev = sg[key]

        with open(os.path.join(OUT_DIR, "json", sid + ".json"), "w", encoding="utf-8") as f:
            json.dump({"init_text": init, "init_time": fmt(t0), "text": max_len, "actions": actions,
                       "end_time": fmt(utts[-1]["ts"])}, f, indent=2, ensure_ascii=False)
        with open(os.path.join(OUT_DIR, "segment_results", sid + ".json"), "w", encoding="utf-8") as f:
            json.dump(segs, f, indent=2, ensure_ascii=False)
        with open(os.path.join(STATES_DIR, sid + ".json"), "w", encoding="utf-8") as f:
            json.dump({"init": init, "states": states, "changed": changed}, f, ensure_ascii=False)

        row = {
            "session_id": sid, "judge_score": "" if judge is None else judge, "length": max_len,
            "AI_ratio": ai_chars / total_chars if total_chars else 0, "sum_semantic_score": 0,
            "prompt_code": code_of(clean(rows[0]["prompt"])),
        }
        # session-level comparison features: share of turns rated yes for each turn-level rating
        for k in RATINGS:
            vals = [num(r.get(k)) for r in rows]
            vals = [v for v in vals if v is not None]
            row["avg_" + k] = sum(vals) / len(vals) if vals else ""
        row["num_turns"] = len(rows)
        session_rows.append(row)

    cols = ["session_id", "judge_score", "length", "AI_ratio", "sum_semantic_score", "prompt_code"]         + ["avg_" + k for k in RATINGS] + ["num_turns"]
    with open(os.path.join(OUT_DIR, "session.csv"), "w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=cols)
        w.writeheader()
        w.writerows(session_rows)
    print(f"built {len(session_rows)} sessions -> {OUT_DIR}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--window", type=int, default=0, help="embed the scenario + the last N turns (default: whole transcript)")
    ap.add_argument("--skip-extract", action="store_true")
    args = ap.parse_args()
    if not args.skip_extract:
        wanted = {r["session_id"] for r in read_csv(TURNS_CSV)}
        extract(wanted)
    build(args.window)


if __name__ == "__main__":
    main()
