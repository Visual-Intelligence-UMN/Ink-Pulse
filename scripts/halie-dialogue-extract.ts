/**
 * Convert the raw HALIE dialogue traces (static/import_dataset/logs/runs/<run>/interaction_traces.sqlite,
 * pickled HELM InteractionTrace objects) into the same layout as the other datasets:
 *
 *   static/import_dataset/halie_dialogue/<session_id>.jsonl   one CoAuthor-style event per line
 *
 * Only the 189 sessions listed in halie_dialogue_event_blocks.csv are written (the others in the
 * release are unfinished or filtered). Events:
 *   system-initialize (api)  the scenario the user role-plays
 *   text-insert (user)       the user's message (the release only records the sent message, not keystrokes)
 *   text-insert (api)        the chatbot's reply
 * Timestamps are the round times stored in the traces.
 *
 * Usage: npx tsx scripts/halie-dialogue-extract.ts
 */
import fs from "fs";
import path from "path";
import { DatabaseSync } from "node:sqlite";
import { unpickle } from "./lib/unpickle";

const ROOT = path.join("static", "import_dataset");
const RUNS = path.join(ROOT, "logs", "runs");
const OUT = path.join(ROOT, "halie_dialogue");

const csv = fs.readFileSync(path.join(ROOT, "halie_dialogue_event_blocks.csv"), "utf8");
const wanted = new Set([...csv.matchAll(/^turn-\d+,([0-9a-f-]{36}),/gm)].map((m) => m[1]));

const clean = (s: string) => s.replace(/\s*\n\s*/g, " ").replace(/\s+/g, " ").trim();
function when(dt: any): number {
  const b: Buffer = dt.args[0];
  const year = b[0] * 256 + b[1];
  const us = (b[7] << 16) | (b[8] << 8) | b[9];
  return Date.UTC(year, b[2] - 1, b[3], b[4], b[5], b[6]) + Math.floor(us / 1000);
}
const base = {
  cursorRange: "", currentCursor: 0, currentSuggestions: [], currentSuggestionIndex: 0, currentHoverIndex: "",
  currentN: "", currentMaxToken: "", currentTemperature: "", currentTopP: "", currentPresencePenalty: "", currentFrequencyPenalty: "",
};

fs.mkdirSync(OUT, { recursive: true });
const seen = new Set<string>();
let written = 0, rounds = 0, skippedRounds = 0;
for (const run of fs.readdirSync(RUNS)) {
  const p = path.join(RUNS, run, "interaction_traces.sqlite");
  if (!fs.existsSync(p)) continue;
  const db = new DatabaseSync(p, { readOnly: true });
  for (const row of db.prepare("select key,value from interaction_traces").all() as any[]) {
    if (!wanted.has(row.key) || seen.has(row.key)) continue;
    const t = unpickle(row.value);
    const trace: any[] = t.trace;
    const scenario = clean(trace[0].request_state.instance.input);
    let doc = scenario + "\n";
    const lines: string[] = [];
    let ts = when(trace[0].time);
    const ev = (name: string, source: string, time: number, delta: unknown) =>
      lines.push(JSON.stringify({ eventName: name, eventSource: source, eventTimestamp: time, textDelta: delta, currentDoc: doc, ...base }));
    ev("system-initialize", "api", ts, "");
    for (const r of trace.slice(1)) {
      const user = r.user_input && typeof r.user_input.input === "string" ? clean(r.user_input.input) : "";
      const reply = r.request_state?.result?.completions?.[0]?.text;
      const rt = when(r.time);
      if (!user) { skippedRounds++; continue; }
      rounds++;
      const u = user + "\n";
      ev("text-insert", "user", rt, { ops: [{ retain: doc.length }, { insert: u }] });
      doc += u;
      ts = rt;
      if (typeof reply === "string" && clean(reply)) {
        const a = clean(reply) + "\n";
        const lat = Math.max(1, Math.round((r.request_state.result.request_time ?? 0.1) * 1000));
        ev("text-insert", "api", rt + lat, { ops: [{ retain: doc.length }, { insert: a }] });
        doc += a;
      }
    }
    fs.writeFileSync(path.join(OUT, row.key + ".jsonl"), lines.join("\n") + "\n");
    seen.add(row.key);
    written++;
  }
  db.close();
}
console.log(JSON.stringify({ wanted: wanted.size, written, userRounds: rounds, skippedRounds }));
