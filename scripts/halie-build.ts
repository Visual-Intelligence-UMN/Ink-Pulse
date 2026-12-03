/**
 * Preprocess a HALIE dataset (raw CoAuthor-style jsonl logs with Quill textDelta ops)
 * into InkPulse's json / segment_results / session.csv layout.
 *
 * Each HALIE session is ~10 independent tasks (one sentence each) with the editor cleared by an
 * API full-delete between tasks. We replay each session with Quill semantics, split it into tasks,
 * and stitch the tasks into one growing session document (a "\n" separator between tasks).
 * Blocks: consecutive user writing ends at a suggestion request or an AI insertion; every AI
 * insertion is its own block. Semantic change is computed on the stitched session document (first block = 0),
 * then min-max scaled per session.
 *
 * Usage:
 *   npx tsx scripts/halie-build.ts <dataset>  [--no-embed]
 *   <dataset> = halie_metaphor | halie_summarization
 * Needs OPENAI_API_KEY unless --no-embed (semantic change is then 0, for structure checks).
 */
import fs from "fs";
import path from "path";

const dataset = process.argv[2];
const NO_EMBED = process.argv.includes("--no-embed");
// seeds: the task prompt shown to writers (used as the session's initial text, like the CoAuthor
// prompt). For metaphor these are the 4 seed metaphors from HALIE's prompts.tsv.
const CFG: Record<string, { csv: string; seeds?: Record<string, string> }> = {
  halie_metaphor: {
    csv: "halie_metaphor_event_blocks.csv",
    seeds: {
      progress: "Progress is a dance.",
      idea: "Ideas are plants.",
      life: "Life is a game.",
      theory: "Theories are buildings.",
    },
  },
  halie_summarization: { csv: "halie_summary_event_blocks.csv" },
};
if (!CFG[dataset]) throw new Error("dataset must be one of " + Object.keys(CFG).join(", "));
const ROOT = path.join("static");
const RAW = path.join(ROOT, "import_dataset", dataset);
const OUT = path.join(ROOT, "dataset", dataset);
const STATES = path.join(ROOT, "import_dataset", dataset + "_block_states");

// ---------- csv ----------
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

// ---------- raw events ----------
type Op = { retain?: number; insert?: string; delete?: number };
type Ev = { name: string; source: string; ts: number; ops: Op[] };
function readEvents(file: string): Ev[] {
  const out: Ev[] = [];
  for (const l of fs.readFileSync(file, "utf8").replace(/\0/g, "").split(/\n/)) {
    if (!l.trim()) continue;
    let e: any;
    try { e = JSON.parse(l); } catch { continue; }
    let d = e.textDelta;
    if (typeof d === "string" && d) { try { d = JSON.parse(d); } catch { d = null; } }
    out.push({ name: e.eventName, source: e.eventSource, ts: e.eventTimestamp, ops: d?.ops ?? [] });
  }
  return out.sort((a, b) => a.ts - b.ts);
}
const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

// ---------- embeddings ----------
const cache = new Map<string, number[]>();
async function embed(texts: string[]): Promise<number[][]> {
  const need = [...new Set(texts)].filter((t) => !cache.has(t));
  for (let i = 0; i < need.length; i += 64) {
    const batch = need.slice(i, i + 64);
    const r = await fetch("https://api.openai.com/v1/embeddings", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
      body: JSON.stringify({ model: "text-embedding-3-small", input: batch.map((t) => t || " ") }),
    });
    if (!r.ok) throw new Error("embedding failed " + r.status + " " + (await r.text()));
    const j: any = await r.json();
    j.data.forEach((d: any, k: number) => cache.set(batch[k], d.embedding));
  }
  return texts.map((t) => cache.get(t)!);
}
const dist = (a: number[], b: number[]) => Math.sqrt(a.reduce((s, x, i) => s + (x - b[i]) ** 2, 0));

// ---------- per session ----------
type Action = { name: string; text: string; eventSource: string; event_time: string; pos: number; progress: number; count?: number; _t: number; _len: number };
type Blk = { source: string; task: number; first: number; last: number; changed: number; stateAfter: string; lenBefore: number; lenAfter: number };

function processSession(sid: string, evs: Ev[], init: string) {
  const t0 = evs[0].ts;
  let doc = "";                 // task-local Quill doc
  let prefix = init;            // initial text + finished tasks stitched with newline separators
  let task = 0, offset = init.length;     // global offset of current task
  let globalLen = init.length;
  const actions: Action[] = [];
  const blocks: Blk[] = [];
  const finals: string[] = [];
  let cur: Blk | null = null;
  const close = () => { if (cur) { cur.stateAfter = prefix + doc; cur.lenAfter = globalLen; blocks.push(cur); cur = null; } };
  const open = (source: string) => { cur = { source, task, first: actions.length, last: actions.length, changed: 0, stateAfter: "", lenBefore: globalLen, lenAfter: 0 }; };
  const push = (a: Omit<Action, "event_time" | "progress" | "_len">, ev: Ev) => {
    actions.push({ ...a, event_time: fmt(ev.ts), progress: 0, _len: globalLen });
    if (cur) cur.last = actions.length - 1;
  };

  for (const ev of evs) {
    if (ev.name === "suggestion-open") {
      close();
      push({ name: "suggestion-open", text: "", eventSource: "api", pos: offset + doc.length, _t: ev.ts }, ev);
      continue;
    }
    if (!ev.ops.length) continue;
    // full clear by API => task boundary
    const delTotal = ev.ops.reduce((s, o) => s + (o.delete ?? 0), 0);
    const insTotal = ev.ops.reduce((s, o) => s + (o.insert?.length ?? 0), 0);
    if (ev.source === "api" && ev.name === "text-delete" && insTotal === 0 && delTotal >= Math.max(1, doc.replace(/\n$/, "").length) && doc.replace(/\n/g, "").trim()) {
      close();
      finals.push(doc);
      // add a newline separator only when the task text does not already end with one
      const sep = doc.endsWith("\n") ? "" : "\n";
      prefix += doc + sep;
      // the separator belongs to the block that just ended, so progress stays continuous
      if (sep && blocks.length) blocks[blocks.length - 1].lenAfter += sep.length;
      offset += doc.length + sep.length;
      globalLen = offset;
      if (sep) actions.push({ name: "text-insert", text: sep, eventSource: "user", event_time: fmt(ev.ts), pos: offset - 1, progress: 0, _t: ev.ts, _len: globalLen });
      doc = ""; task++;
      continue;
    }
    const isApi = ev.source === "api";
    const src = isApi ? "api" : "user";
    // block bookkeeping
    if (isApi && ev.name === "text-insert") { close(); open("api"); }
    else if (!isApi) { if (!cur || cur.source !== "user") { close(); open("user"); } }
    else if (!cur) open("api"); // api delete without an insert (rare)
    let idx = 0;
    for (const op of ev.ops) {
      if (op.retain) idx += op.retain;
      else if (op.insert) {
        doc = doc.slice(0, idx) + op.insert + doc.slice(idx);
        globalLen += op.insert.length;
        if (cur) cur.changed += op.insert.length;
        push({ name: "text-insert", text: op.insert, eventSource: src, pos: offset + idx, count: op.insert.length, _t: ev.ts }, ev);
        idx += op.insert.length;
      } else if (op.delete) {
        const gone = doc.slice(idx, idx + op.delete);
        doc = doc.slice(0, idx) + doc.slice(idx + op.delete);
        globalLen -= gone.length;
        if (cur) cur.changed += gone.length;
        push({ name: "text-delete", text: gone, eventSource: src, pos: offset + idx, count: gone.length, _t: ev.ts }, ev);
      }
    }
    if (isApi) close();
  }
  close();
  if (doc.replace(/\n/g, "").trim()) finals.push(doc); // unfinished tail task
  const maxLen = Math.max(1, ...actions.map((a) => a._len), globalLen);
  return { t0, actions, blocks, finals, maxLen, endTs: evs[evs.length - 1].ts };
}

async function main() {
  const meta = parseCsv(fs.readFileSync(path.join(ROOT, "import_dataset", CFG[dataset].csv), "utf8"));
  const bySid = new Map<string, Record<string, string>[]>();
  for (const r of meta) { (bySid.get(r.session_id) ?? bySid.set(r.session_id, []).get(r.session_id)!).push(r); }
  for (const rows of bySid.values()) rows.sort((a, b) => Number(a.order_id) - Number(b.order_id));

  const oldSession = new Map<string, Record<string, string>>();
  const oldPath = path.join(OUT, "session.csv");
  if (fs.existsSync(oldPath)) for (const r of parseCsv(fs.readFileSync(oldPath, "utf8"))) oldSession.set(r.session_id, r);

  fs.mkdirSync(path.join(OUT, "json"), { recursive: true });
  fs.mkdirSync(path.join(OUT, "segment_results"), { recursive: true });
  fs.mkdirSync(STATES, { recursive: true });
  const sessionRows: any[] = [];
  const stats = { sessions: 0, taskMismatch: 0, finalMismatch: 0, finalTotal: 0, unfinished: 0 };

  for (const file of fs.readdirSync(RAW).filter((f) => f.endsWith(".jsonl"))) {
    const sid = file.replace(/\.jsonl$/, "");
    const rows = bySid.get(sid);
    if (!rows) continue;
    const evs = readEvents(path.join(RAW, file));
    if (!evs.length) continue;
    const seed = CFG[dataset].seeds?.[rows[0].prompt];
    const init = seed ? seed + "\n" : "";
    const s = processSession(sid, evs, init);
    stats.sessions++;
    if (process.env.DBG && s.finals.length !== rows.length) console.log("TASKS", sid.slice(0,6), s.finals.length, rows.length, JSON.stringify(s.finals.map(f=>f.slice(0,30))), JSON.stringify(rows.map(r=>r.final_sentence.slice(0,30))));
    if (s.finals.length !== rows.length) { stats.taskMismatch++; if (s.finals.length < rows.length) stats.unfinished++; }
    s.finals.forEach((f, i) => {
      if (!rows[i]) return;
      stats.finalTotal++;
      if (f.replace(/\n/g, "").trim() !== rows[i].final_sentence.trim()) { stats.finalMismatch++; if (process.env.DBG) console.log("MIS", sid.slice(0,6), i, JSON.stringify(f), "|", JSON.stringify(rows[i].final_sentence)); }
    });

    // semantic change on the stitched session document
    const sem: number[] = new Array(s.blocks.length).fill(0);
    if (!NO_EMBED) {
      // embs[0] is the initial text (the baseline), embs[i + 1] the text after block i
      const states = [init, ...s.blocks.map((b) => b.stateAfter)];
      const embs = await embed(states);
      for (let i = 0; i < s.blocks.length; i++) {
        if (s.blocks[i].changed <= 5) continue;
        sem[i] = dist(embs[i + 1], embs[i]);
      }
      // min-max with the zero-change baseline (the initial text) included, so the minimum is 0
      // and the smallest real change keeps a visible bar
      const mx = Math.max(...sem), mn = 0;
      for (let i = 0; i < sem.length; i++) sem[i] = mx > mn ? (sem[i] - mn) / (mx - mn) : 0;
    }

    const toSec = (a: Action) => Math.round(((a._t - s.t0) / 1000) * 10) / 10;
    const segs = s.blocks.map((b, i) => {
      const r = rows[b.task] ?? {};
      const a0 = s.actions[b.first], a1 = s.actions[b.last];
      const num = (v?: string) => (v === undefined || v === "" ? null : Number(v));
      return {
        sentence: Math.round((b.stateAfter.length / 3000) * 1e4) / 1e4, source: b.source,
        start_progress: Math.round((b.lenBefore / s.maxLen) * 1e4) / 1e4,
        end_progress: Math.round((b.lenAfter / s.maxLen) * 1e4) / 1e4,
        start_time: toSec(a0), end_time: toSec(a1), last_event_time: toSec(a1),
        residual_vector_norm: sem[i], score: Number(oldSession.get(sid)?.judge_score) || null,
        task: b.task, acceptance: num(r.acceptance), num_queries: num(r.num_queries),
        apt: num(r.apt), specific: num(r.specific), imageable: num(r.imageable),
        final_sentence: r.final_sentence ?? "", model_completion: r.model_completion ?? "", model: r.model ?? "",
      };
    });
    for (const a of s.actions) a.progress = Math.round((a._len / s.maxLen) * 1e4) / 1e4;
    const jsonActions = s.actions.map(({ _t, _len, ...a }) => a);
    fs.writeFileSync(path.join(OUT, "json", sid + ".json"), JSON.stringify({
      init_text: init, init_time: fmt(s.t0), text: s.maxLen, actions: jsonActions, end_time: fmt(s.endTs),
    }, null, 2));
    fs.writeFileSync(path.join(OUT, "segment_results", sid + ".json"), JSON.stringify(segs, null, 2));
    // block states for the Python embedding step (backend/halie_semantic_change.py)
    fs.writeFileSync(path.join(STATES, sid + ".json"), JSON.stringify({
      init, states: s.blocks.map((b) => b.stateAfter), changed: s.blocks.map((b) => b.changed),
    }));

    const aiChars = s.actions.filter((a) => a.name === "text-insert" && a.eventSource === "api").reduce((t, a) => t + (a.count ?? 0), 0);
    const total = s.actions.filter((a) => a.name === "text-insert" && a.text !== "\n").reduce((t, a) => t + (a.count ?? 0), 0);
    const old = oldSession.get(sid) ?? {};
    const overall = rows.map((r) => Number(r.overall)).filter((x) => !isNaN(x) && x === x);
    sessionRows.push({
      session_id: sid, judge_score: old.judge_score ?? "", length: s.maxLen,
      AI_ratio: total ? aiChars / total : 0,
      sum_semantic_score: sem.reduce((a, b) => a + b, 0),
      prompt_code: rows[0].prompt,
      avg_overall: overall.length ? overall.reduce((a, b) => a + b, 0) / overall.length : "",
      satisfaction: old.satisfaction ?? "",
    });
  }
  const cols = ["session_id", "judge_score", "length", "AI_ratio", "sum_semantic_score", "prompt_code", "avg_overall", "satisfaction"];
  fs.writeFileSync(path.join(OUT, "session.csv"), cols.join(",") + "\n" + sessionRows.map((r) => cols.map((c) => csvEsc(r[c])).join(",")).join("\n") + "\n");
  console.log(JSON.stringify(stats));
}
main();
