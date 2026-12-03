import csv
import datetime as dt
import json
import math
import os
import re

DATASET = "halie_metaphor"
SEEDS = {
    "progress": "Progress is a dance.",
    "idea": "Ideas are plants.",
    "life": "Life is a game.",
    "theory": "Theories are buildings.",
}
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.dirname(os.path.dirname(SCRIPT_DIR))  # .../static (this file is in static/backend/process)
RAW = os.path.join(STATIC_DIR, "import_dataset", DATASET)
CSV_IN = os.path.join(STATIC_DIR, "import_dataset", "halie_metaphor_event_blocks.csv")
OUT = os.path.join(STATIC_DIR, "dataset", DATASET)
STATES = os.path.join(STATIC_DIR, "import_dataset", DATASET + "_block_states")


# ---------------------------------------------------------------- helpers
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
    with open(path, "r", encoding="utf-8-sig", newline="") as f:
        rows = list(csv.reader(f))
    head = [h.strip() for h in rows[0]]  # e.g. the "overall " header has a trailing space
    return [{h: (r[i].strip() if i < len(r) else "") for i, h in enumerate(head)} for r in rows[1:] if r]


def read_events(path):
    out = []
    with open(path, "r", encoding="utf-8") as f:
        text = f.read().replace("\0", "")
    for line in text.split("\n"):
        if not line.strip():
            continue
        try:
            e = json.loads(line)
        except ValueError:
            continue
        d = e.get("textDelta")
        if isinstance(d, str) and d:
            try:
                d = json.loads(d)
            except ValueError:
                d = None
        ops = d.get("ops", []) if isinstance(d, dict) else []
        out.append({"name": e.get("eventName"), "source": e.get("eventSource"), "ts": e.get("eventTimestamp"), "ops": ops})
    out.sort(key=lambda e: e["ts"])  # stable, like the JS sort
    return out


# ---------------------------------------------------------------- per session
def process_session(evs, init):
    t0 = evs[0]["ts"]
    st = {"doc": "", "prefix": init, "task": 0, "offset": len(init), "glen": len(init), "cur": None}
    actions, blocks, finals = [], [], []

    def close():
        cur = st["cur"]
        if cur:
            cur["stateAfter"] = st["prefix"] + st["doc"]
            cur["lenAfter"] = st["glen"]
            blocks.append(cur)
            st["cur"] = None

    def open_block(source):
        n = len(actions)
        st["cur"] = {"source": source, "task": st["task"], "first": n, "last": n, "changed": 0,
                     "stateAfter": "", "lenBefore": st["glen"], "lenAfter": 0}

    def push(a, ev):
        a.update({"event_time": fmt(ev["ts"]), "progress": 0, "_len": st["glen"]})
        actions.append(a)
        if st["cur"]:
            st["cur"]["last"] = len(actions) - 1

    for ev in evs:
        if ev["name"] == "suggestion-open":
            close()
            push({"name": "suggestion-open", "text": "", "eventSource": "api",
                  "pos": st["offset"] + len(st["doc"]), "_t": ev["ts"]}, ev)
            continue
        ops = ev["ops"]
        if not ops:
            continue
        doc = st["doc"]
        del_total = sum(o.get("delete") or 0 for o in ops)
        ins_total = sum(len(o.get("insert") or "") for o in ops)
        # full clear by the API => task boundary
        if (ev["source"] == "api" and ev["name"] == "text-delete" and ins_total == 0
                and del_total >= max(1, len(re.sub(r"\n$", "", doc))) and doc.replace("\n", "").strip()):
            close()
            finals.append(doc)
            sep = "" if doc.endswith("\n") else "\n"
            st["prefix"] += doc + sep
            # the separator belongs to the block that just ended, so progress stays continuous
            if sep and blocks:
                blocks[-1]["lenAfter"] += len(sep)
            st["offset"] += len(doc) + len(sep)
            st["glen"] = st["offset"]
            if sep:
                actions.append({"name": "text-insert", "text": sep, "eventSource": "user", "event_time": fmt(ev["ts"]),
                                "pos": st["offset"] - 1, "progress": 0, "_t": ev["ts"], "_len": st["glen"]})
            st["doc"] = ""
            st["task"] += 1
            continue
        is_api = ev["source"] == "api"
        src = "api" if is_api else "user"
        if is_api and ev["name"] == "text-insert":
            close()
            open_block("api")
        elif not is_api:
            if not st["cur"] or st["cur"]["source"] != "user":
                close()
                open_block("user")
        elif not st["cur"]:
            open_block("api")  # api delete without an insert (rare)
        idx = 0
        for op in ops:
            if op.get("retain"):
                idx += op["retain"]
            elif op.get("insert"):
                ins = op["insert"]
                st["doc"] = st["doc"][:idx] + ins + st["doc"][idx:]
                st["glen"] += len(ins)
                if st["cur"]:
                    st["cur"]["changed"] += len(ins)
                push({"name": "text-insert", "text": ins, "eventSource": src, "pos": st["offset"] + idx,
                      "count": len(ins), "_t": ev["ts"]}, ev)
                idx += len(ins)
            elif op.get("delete"):
                gone = st["doc"][idx:idx + op["delete"]]
                st["doc"] = st["doc"][:idx] + st["doc"][idx + op["delete"]:]
                st["glen"] -= len(gone)
                if st["cur"]:
                    st["cur"]["changed"] += len(gone)
                push({"name": "text-delete", "text": gone, "eventSource": src, "pos": st["offset"] + idx,
                      "count": len(gone), "_t": ev["ts"]}, ev)
        if is_api:
            close()
    close()
    if st["doc"].replace("\n", "").strip():
        finals.append(st["doc"])  # unfinished tail task
    max_len = max([1, st["glen"]] + [a["_len"] for a in actions])
    return {"t0": t0, "actions": actions, "blocks": blocks, "finals": finals, "maxLen": max_len, "endTs": evs[-1]["ts"]}


def main():
    meta = read_csv(CSV_IN)
    by_sid = {}
    for r in meta:
        by_sid.setdefault(r["session_id"], []).append(r)
    for rows in by_sid.values():
        rows.sort(key=lambda r: float(r["order_id"]))

    old_session = {}
    old_path = os.path.join(OUT, "session.csv")
    if os.path.exists(old_path):
        for r in read_csv(old_path):
            old_session[r["session_id"]] = r

    for d in (os.path.join(OUT, "json"), os.path.join(OUT, "segment_results"), STATES):
        os.makedirs(d, exist_ok=True)
    session_rows = []
    stats = {"sessions": 0, "taskMismatch": 0, "finalMismatch": 0, "finalTotal": 0, "unfinished": 0}

    for fname in sorted(f for f in os.listdir(RAW) if f.endswith(".jsonl")):
        sid = fname[:-len(".jsonl")]
        rows = by_sid.get(sid)
        if not rows:
            continue
        evs = read_events(os.path.join(RAW, fname))
        if not evs:
            continue
        seed = SEEDS.get(rows[0]["prompt"])
        init = seed + "\n" if seed else ""
        s = process_session(evs, init)
        stats["sessions"] += 1
        if len(s["finals"]) != len(rows):
            stats["taskMismatch"] += 1
            if len(s["finals"]) < len(rows):
                stats["unfinished"] += 1
        for i, f in enumerate(s["finals"]):
            if i >= len(rows):
                continue
            stats["finalTotal"] += 1
            if f.replace("\n", "").strip() != rows[i]["final_sentence"].strip():
                stats["finalMismatch"] += 1

        old = old_session.get(sid, {})
        judge = num(old.get("judge_score")) or None
        max_len = s["maxLen"]
        t0 = s["t0"]
        acts = s["actions"]

        def to_sec(a):
            # whole seconds from init_time: the app's replay frames use the same resolution
            return a["_t"] // 1000 - t0 // 1000

        segs = []
        for b in s["blocks"]:
            r = rows[b["task"]] if b["task"] < len(rows) else {}
            a0, a1 = acts[b["first"]], acts[b["last"]]
            segs.append({
                "sentence": rnd(len(b["stateAfter"]) / 3000, 4), "source": b["source"],
                "start_progress": rnd(b["lenBefore"] / max_len, 4),
                "end_progress": rnd(b["lenAfter"] / max_len, 4),
                "start_time": to_sec(a0), "end_time": to_sec(a1), "last_event_time": to_sec(a1),
                "residual_vector_norm": 0, "score": judge,
                "task": b["task"], "acceptance": num(r.get("acceptance")), "num_queries": num(r.get("num_queries")),
                "apt": num(r.get("apt")), "specific": num(r.get("specific")), "imageable": num(r.get("imageable")),
                "final_sentence": r.get("final_sentence", ""), "model_completion": r.get("model_completion", ""),
                "model": r.get("model", ""),
            })
        # keep start/end times strictly increasing (the app matches segments by them)
        for key in ("start_time", "end_time", "last_event_time"):
            prev = -1
            for sg in segs:
                if sg[key] <= prev:
                    sg[key] = rnd(prev + 0.1, 1)
                prev = sg[key]
        for a in acts:
            a["progress"] = rnd(a["_len"] / max_len, 4)
        json_actions = [{k: v for k, v in a.items() if k not in ("_t", "_len")} for a in acts]

        with open(os.path.join(OUT, "json", sid + ".json"), "w", encoding="utf-8") as f:
            json.dump({"init_text": init, "init_time": fmt(t0), "text": max_len, "actions": json_actions,
                       "end_time": fmt(s["endTs"])}, f, indent=2, ensure_ascii=False)
        with open(os.path.join(OUT, "segment_results", sid + ".json"), "w", encoding="utf-8") as f:
            json.dump(segs, f, indent=2, ensure_ascii=False)
        with open(os.path.join(STATES, sid + ".json"), "w", encoding="utf-8") as f:
            json.dump({"init": init, "states": [b["stateAfter"] for b in s["blocks"]],
                       "changed": [b["changed"] for b in s["blocks"]]}, f, ensure_ascii=False)

        ai_chars = sum(a.get("count", 0) for a in acts if a["name"] == "text-insert" and a["eventSource"] == "api")
        total = sum(a.get("count", 0) for a in acts if a["name"] == "text-insert" and a["text"] != "\n")
        overall = [x for x in (num(r.get("overall")) for r in rows) if x is not None]
        session_rows.append({
            "session_id": sid, "judge_score": old.get("judge_score", ""), "length": max_len,
            "AI_ratio": ai_chars / total if total else 0, "sum_semantic_score": 0,
            "prompt_code": rows[0]["prompt"],
            "overall": sum(overall) / len(overall) if overall else "",
            "satisfaction": old.get("satisfaction", ""),
        })

    cols = ["session_id", "judge_score", "length", "AI_ratio", "sum_semantic_score", "prompt_code", "overall", "satisfaction"]
    with open(os.path.join(OUT, "session.csv"), "w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=cols)
        w.writeheader()
        w.writerows(session_rows)
    print(json.dumps(stats))


if __name__ == "__main__":
    main()
