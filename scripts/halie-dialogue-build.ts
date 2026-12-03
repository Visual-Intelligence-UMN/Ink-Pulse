/**
 * Preprocess the HALIE social-dialogue data into InkPulse's json / segment_results / session.csv layout.
 *
 * Input (static/import_dataset):
 *   halie_dialogue/<session_id>.jsonl   events, made from the raw traces by scripts/halie-dialogue-extract.ts
 *   halie_dialogue_event_blocks.csv     one row per turn (scenario, model, ...)
 *     (also holds the turn-level ratings and the dialogue-level dialogue_quality "reuse" rating)
 *
 * The released dialogue logs are turn level (no keystrokes), so each utterance is one insertion:
 *   - the session document is the conversation transcript, one paragraph per utterance
 *   - init_text is the scenario the user role-plays (like the CoAuthor prompt / metaphor seed)
 *   - every user message is a "user" block and every chatbot reply is an "api" block
 * Semantic change (computed by backend/halie_semantic_change.py) is the embedding distance between
 * the transcript after a block and before it, the same definition as the metaphor dataset.
 * Use --window N to keep only the scenario plus the last N turns in the embedded text.
 *
 * Usage: npx tsx scripts/halie-dialogue-build.ts [--window N]
 */
import fs from "fs";
import path from "path";

const dataset = "halie_dialogue";
const wi = process.argv.indexOf("--window");
const WINDOW = wi > 0 ? Number(process.argv[wi + 1]) : Infinity;
const ROOT = "static";
const OUT = path.join(ROOT, "dataset", dataset);
const STATES = path.join(ROOT, "import_dataset", dataset + "_block_states");
const RAW = path.join(ROOT, "import_dataset", dataset); // <session_id>.jsonl from halie-dialogue-extract.ts

// topic badge (two letters in the UI) for each scenario, assigned by hand after reading the scenarios
const CODES: [string, string][] = [
  ["I was very happy about a time when i saw","helped"],
  ["Jordan produced","money"],
  ["Taylor looked behind","torn"],
  ["Cameron brought their family","play"],
  ["Tracy went to a party","party"],
  ["Kendall couldn","cable"],
  ["Robin and Tracy","study"],
  ["I locked my keys","keys"],
  ["I felt caring","bags"],
  ["I was very happy when my grandmother","scooter"],
  ["Robin went to Las Vegas","vegas"],
  ["Cameron and Taylor were tossing","icecubes"],
  ["I was holding my son","vomit"],
  ["Lee was practicing","clown"],
  ["I'm overly excited","flying"],
  ["I was walking through my hallway","ankle"],
  ["When my current girlfriend","girlfriend"],
  ["Riley is throwing","surprise"],
  ["Today,as i was leaving","tire"],
  ["I had just moved to Texas","texas"],
];
const codeOf = (sc: string) => CODES.find(([p]) => sc.startsWith(p))?.[1] ?? sc;

function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [], cur = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cur); cur = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cur); cur = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else cur += c;
  }
  if (cur !== "" || row.length) { row.push(cur); rows.push(row); }
  const head = rows[0].map((h) => h.trim());
  return rows.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? "").trim()])));
}
function csvEsc(v: unknown) {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const clean = (s: string) => s.replace(/\s*\n\s*/g, " ").replace(/\s+/g, " ").trim();
const num = (v?: string) => (v === undefined || v === "" || isNaN(Number(v)) ? null : Number(v));
const r1 = (x: number) => Math.round(x * 10) / 10;
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;

type Utt = { source: "user" | "api"; turn: number; text: string; ts: number };

function main() {
  const turns = parseCsv(fs.readFileSync(path.join(ROOT, "import_dataset", "halie_dialogue_event_blocks.csv"), "utf8"));
  const bySid = new Map<string, Record<string, string>[]>();
  for (const r of turns) (bySid.get(r.session_id) ?? bySid.set(r.session_id, []).get(r.session_id)!).push(r);
  const svTurn = new Map<string, Record<string, string>>();
  const reuse = new Map<string, number>();
  for (const r of turns) {
    svTurn.set(r.session_id + "|" + r.turn_id, r);
    const q = num(r.dialogue_quality);
    if (q !== null) reuse.set(r.session_id, q);
  }

  fs.mkdirSync(path.join(OUT, "json"), { recursive: true });
  fs.mkdirSync(path.join(OUT, "segment_results"), { recursive: true });
  fs.mkdirSync(STATES, { recursive: true });
  const sessionRows: any[] = [];

  for (const [sid, rows] of bySid) {
    rows.sort((a, b) => Number(a.turn_id) - Number(b.turn_id));
    // events written by scripts/halie-dialogue-extract.ts (one CoAuthor-style event per line)
    const jf = path.join(RAW, sid + ".jsonl");
    if (!fs.existsSync(jf)) { console.warn("no events for", sid, "(run scripts/halie-dialogue-extract.ts)"); continue; }
    const evs: any[] = fs.readFileSync(jf, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const t0: number = evs[0].eventTimestamp;
    const init: string = evs[0].currentDoc || clean(rows[0].prompt) + "\n";
    const utts: Utt[] = [];
    let turnNo = 0;
    for (const e of evs) {
      if (e.eventName !== "text-insert") continue;
      const text = clean((e.textDelta?.ops ?? []).map((o: any) => o.insert ?? "").join(""));
      if (!text) continue;
      if (e.eventSource === "user") turnNo++;
      utts.push({ source: e.eventSource === "api" ? "api" : "user", turn: turnNo, text, ts: e.eventTimestamp });
    }
    if (!utts.length) continue;
    const maxLen = init.length + utts.reduce((t, u) => t + u.text.length + 1, 0);

    // a user block runs from the previous message to the moment the user sent theirs; a reply is instant.
    // Times are kept strictly increasing because the app matches segments by start/end time.
    let prevTs = t0;
    const actions: any[] = [];
    const segs: any[] = [];
    const states: string[] = [];
    const changed: number[] = [];
    let doc = init;
    let aiChars = 0, totalChars = 0;
    const blockText: string[] = [];
    const sv = (turn: number) => svTurn.get(sid + "|" + turn);
    const judge = reuse.has(sid) ? reuse.get(sid)! : null;

    for (const u of utts) {
      const add = u.text + "\n";
      const end = (u.ts - t0) / 1000;
      const start = u.source === "user" ? (prevTs - t0) / 1000 : end;
      prevTs = u.ts;
      const lenBefore = doc.length;
      doc += add;
      actions.push({
        name: "text-insert", text: add, eventSource: u.source, event_time: fmt(u.ts),
        pos: lenBefore, count: add.length, progress: r4(doc.length / maxLen),
      });
      if (u.source === "api") aiChars += u.text.length;
      totalChars += u.text.length;
      blockText.push(add);
      // embedded state: the scenario plus either the whole transcript or the last WINDOW turns
      const keep = Number.isFinite(WINDOW) ? blockText.slice(-2 * WINDOW) : blockText;
      states.push(init + keep.join(""));
      changed.push(add.length);
      const s = u.source === "api" ? sv(u.turn) : undefined;
      segs.push({
        sentence: r4(doc.length / 3000), source: u.source,
        start_progress: r4(lenBefore / maxLen), end_progress: r4(doc.length / maxLen),
        start_time: r1(start), end_time: r1(end), last_event_time: r1(end),
        residual_vector_norm: 0, score: judge,
        turn: u.turn,
        interestingness: s ? num(s.interestingness) : null,
        sensibility: s ? num(s.sensibility) : null,
        specificity: s ? num(s.specificity) : null,
        humanness: s ? num(s.humanness) : null,
        fluency: s ? num(s.fluency) : null,
        model: rows[0].model,
      });
    }
    // strict uniqueness of rounded start/end times
    for (const key of ["start_time", "end_time", "last_event_time"]) {
      let prev = -1;
      for (const sg of segs) { if (sg[key] <= prev) sg[key] = r1(prev + 0.1); prev = sg[key]; }
    }
    fs.writeFileSync(path.join(OUT, "json", sid + ".json"), JSON.stringify({
      init_text: init, init_time: fmt(t0), text: maxLen, actions, end_time: fmt(utts[utts.length - 1].ts),
    }, null, 2));
    fs.writeFileSync(path.join(OUT, "segment_results", sid + ".json"), JSON.stringify(segs, null, 2));
    fs.writeFileSync(path.join(STATES, sid + ".json"), JSON.stringify({ init, states, changed }));

    sessionRows.push({
      session_id: sid, judge_score: judge ?? "", length: maxLen,
      AI_ratio: totalChars ? aiChars / totalChars : 0, sum_semantic_score: 0,
      prompt_code: codeOf(clean(rows[0].prompt)),
    });
  }
  const cols = ["session_id", "judge_score", "length", "AI_ratio", "sum_semantic_score", "prompt_code"];
  fs.writeFileSync(path.join(OUT, "session.csv"), cols.join(",") + "\n" + sessionRows.map((r) => cols.map((c) => csvEsc(r[c])).join(",")).join("\n") + "\n");
  console.log(JSON.stringify({ sessions: sessionRows.length, scenarios: [...new Set(sessionRows.map((r) => r.prompt_code))].length }));
  if (process.env.SCEN) console.log([...new Set(sessionRows.map((r) => r.prompt_code))].map((s, i) => i + ": " + s).join("\n"));
}
main();
