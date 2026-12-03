import argparse
import csv
import json
import math
import os
import sys
import time

from openai import AzureOpenAI

# The SDK builds .../openai/deployments/<model>/embeddings?api-version=... itself. Do not pass the
# ".../chat/completions" URL, which is the chat endpoint and does not serve embeddings.
AZURE_ENDPOINT = "https://webarena-agent.openai.azure.com"
API_VERSION = "2024-02-01"
EMBEDDING_DEPLOYMENT = "text-embedding-3-small"
MIN_CHANGED_CHARS = 5
BATCH_SIZE = 16

script_dir = os.path.dirname(os.path.abspath(__file__))
static_dir = os.path.abspath(os.path.join(script_dir, "..", ".."))  # .../static (this file is in static/backend/process)


def make_client():
    key = os.getenv("AZURE_OPENAI_API_KEY")
    if not key:
        sys.exit("Please set AZURE_OPENAI_API_KEY")
    return AzureOpenAI(
        api_key=key,
        azure_endpoint=AZURE_ENDPOINT,
        api_version=API_VERSION,
        timeout=300.0,
    )


def embed_batch(client, texts, retries=5):
    for attempt in range(retries):
        try:
            resp = client.embeddings.create(
                model=EMBEDDING_DEPLOYMENT,
                input=[t if t.strip() else " " for t in texts],
            )
            return [d.embedding for d in sorted(resp.data, key=lambda d: d.index)]
        except Exception as e:  # rate limit, timeout, ...
            wait = 2 ** attempt
            print(f"  embedding request failed ({e}); retry in {wait}s", file=sys.stderr)
            time.sleep(wait)
    raise RuntimeError("embedding request kept failing")


def embed_all(client, texts, cache):
    need = [t for t in dict.fromkeys(texts) if t not in cache]
    for i in range(0, len(need), BATCH_SIZE):
        batch = need[i:i + BATCH_SIZE]
        for t, e in zip(batch, embed_batch(client, batch)):
            cache[t] = e
    return [cache[t] for t in texts]


def euclid(a, b):
    return math.sqrt(sum((x - y) ** 2 for x, y in zip(a, b)))


def semantic_changes(embs, changed):
    # embs[0] is the initial text (the baseline), embs[i + 1] the text after block i
    sem = [0.0] * len(changed)
    for i in range(len(changed)):
        if changed[i] <= MIN_CHANGED_CHARS:
            continue
        sem[i] = euclid(embs[i + 1], embs[i])
    # the baseline (initial text) has zero change and is part of the min-max range, so the
    # smallest real change keeps a visible bar instead of being scaled to 0
    lo, hi = 0.0, max(sem)
    return [(v - lo) / (hi - lo) if hi > lo else 0.0 for v in sem]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("dataset", choices=["halie_metaphor", "halie_summarization", "halie_dialogue"])
    args = ap.parse_args()

    states_dir = os.path.join(static_dir, "import_dataset", args.dataset + "_block_states")
    seg_dir = os.path.join(static_dir, "dataset", args.dataset, "segment_results")
    session_csv = os.path.join(static_dir, "dataset", args.dataset, "session.csv")
    cache_path = os.path.join(states_dir, "_embedding_cache.json")

    if not os.path.isdir(states_dir):
        sys.exit(f"{states_dir} not found. Run: npx tsx scripts/halie-build.ts {args.dataset} --no-embed")

    cache = {}
    if os.path.exists(cache_path):
        with open(cache_path, "r", encoding="utf-8") as f:
            cache = json.load(f)

    client = make_client()
    sums = {}
    files = sorted(f for f in os.listdir(states_dir) if f.endswith(".json") and not f.startswith("_"))
    try:
        for n, fname in enumerate(files, 1):
            sid = fname[:-5]
            with open(os.path.join(states_dir, fname), "r", encoding="utf-8") as f:
                data = json.load(f)
            seg_path = os.path.join(seg_dir, fname)
            with open(seg_path, "r", encoding="utf-8") as f:
                segs = json.load(f)
            if len(segs) != len(data["states"]):
                print(f"skip {sid}: {len(segs)} segments vs {len(data['states'])} states", file=sys.stderr)
                continue

            embs = embed_all(client, [data.get("init", "")] + data["states"], cache)
            sem = semantic_changes(embs, data["changed"])
            for seg, v in zip(segs, sem):
                seg["residual_vector_norm"] = v
            with open(seg_path, "w", encoding="utf-8") as f:
                json.dump(segs, f, indent=2)
            sums[sid] = sum(sem)
            print(f"[{n}/{len(files)}] {sid}: {len(segs)} blocks")
    finally:
        with open(cache_path, "w", encoding="utf-8") as f:
            json.dump(cache, f)

    # update sum_semantic_score in session.csv
    with open(session_csv, "r", encoding="utf-8", newline="") as f:
        reader = csv.DictReader(f)
        fields = reader.fieldnames
        rows = list(reader)
    for r in rows:
        if r["session_id"] in sums:
            r["sum_semantic_score"] = sums[r["session_id"]]
    with open(session_csv, "w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=fields)
        w.writeheader()
        w.writerows(rows)
    print("done")


if __name__ == "__main__":
    main()
