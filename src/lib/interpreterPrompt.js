import Papa from "papaparse";
import { bindAnchors, validateSpec, dropConstraintOnlyAttributes, isSourceOrderAttribute } from "./patternSpec.js";

export const BLOCK_DEFINITION =
  'A block is one contiguous writing segment by a single contributor ("user" = Human, "api" = AI) ' +
  "within a co-writing session. Reference blocks are ordered chronologically with 0-based indices " +
  "0..N-1. Each block records its contributor (source), writing progress delta (0-1 fraction of final " +
  "session text), semantic change (residual_vector_norm), and duration in seconds (0 is a valid " +
  "recorded duration for instant AI insertions, not missing data). When provided, " +
  "session_relative_position is the block start's normalized elapsed-time position in [0, 1] across " +
  "the whole session.";

export const DEFAULT_FEATURE_CATALOG_CSV = `id,label,level,value_type,unit,normalization,provenance,role,meaning,source,scalar,pairwise,ratio,trend,count,aggregate,session-position
source,Source,block,source,categorical,categorical,block.source,constraint-only,"Contributor of the block: ""user"" (Human) or ""api"" (AI). Supports single-block equality, full-window sequence lock ({sequence: true} = {reference: true}) for turn-taking order, and counting matching blocks. Used for filtering, and for ranking only as the whole-window turn-taking order (normalized edit distance to the selection).",=,,,,,= < <= > >=,,
progress,Writing Progress,block,number,ratio_0_1,robust_iqr,end_progress - start_progress,descriptor,"Fraction of total session text added during the block on a 0-1 scale (e.g., 0.05 = 5% of final text, not percentage points). For session-position, normalized start progress in [0, 1] across the whole session.",,= < <= > >=,= < <= > >=,= < <= > >=,< >,= < <= > >=,= < <= > >=,= < <= > >=
semantic_change,Semantic Change,block,number,residual_vector_norm,robust_iqr,residual_vector_norm,descriptor,"Novelty or semantic shift introduced by the block, measured as residual_vector_norm (nonnegative number, typically 0 to ~1).",,= < <= > >=,= < <= > >=,= < <= > >=,< >,= < <= > >=,= < <= > >=,
time,Duration,block,number,seconds,session_span,end_time - start_time,descriptor,"Block duration in seconds (end_time - start_time; 0 is a valid recorded duration for AI insertions, not missing). For ranking, a block's duration is divided by the session's writing time (last block end − first block start), giving a value in [0, 1]. For session-position, normalized elapsed time in [0, 1] at block start across the whole session.",,= < <= > >=,= < <= > >=,= < <= > >=,< >,= < <= > >=,= < <= > >=,= < <= > >=
`;
const columns = DEFAULT_FEATURE_CATALOG_CSV.split("\n", 1)[0].split(",");
const operationColumns = columns.slice(9);
const parseCatalog = (text) => Papa.parse(text, { header: true, delimiter: ",", skipEmptyLines: "greedy" });
function catalogEntry(row) {
  const { id, label, level, value_type, unit, normalization, provenance, role, meaning } = row;
  const operations = Object.fromEntries(operationColumns.flatMap((key) =>
    row[key].trim() ? [[key, row[key].trim().split(/\s+/)]] : []));
  // Optional columns: the model and the preprocessing behind a derived feature, as declared by the
  // dataset author. They are saved with a pattern and compared when it is reused (paper App. C.5).
  const declared = Object.fromEntries(["model", "preprocessing"].flatMap((key) =>
    row[key]?.trim() ? [[key, row[key].trim()]] : []));
  return { id, label, level, value_type, unit, operations, normalization, provenance, role, meaning, ...declared };
}
const defaultCatalog = parseCatalog(DEFAULT_FEATURE_CATALOG_CSV).data.map(catalogEntry);

// A dataset may add numeric block features of its own. The values come from the block column named
// by the feature id, and they are scaled with the dataset median and IQR like progress and semantic change.
const CUSTOM_ROLES = ["descriptor", "constraint-only", "outcome"];
const NUMERIC_OPERATORS = ["=", "<", "<=", ">", ">="];
function customFeatureProblem(entry) {
  if (entry.level !== "block") return 'its level must be "block"';
  if (entry.value_type !== "number") return 'its value_type must be "number"';
  if (entry.normalization !== "robust_iqr") return 'its normalization must be "robust_iqr"';
  if (!CUSTOM_ROLES.includes(entry.role)) return `its role must be one of ${CUSTOM_ROLES.join(", ")}`;
  for (const [kind, ops] of Object.entries(entry.operations)) {
    const allowed = kind === "trend" ? ["<", ">"] : NUMERIC_OPERATORS;
    if (kind === "source" || ops.some((op) => !allowed.includes(op))) return `its "${kind}" operations are not supported for a numeric feature`;
  }
  return null;
}

export function loadFeatureCatalog(csvText, _opts = {}) {
  const fallback = (...errors) => ({ catalog: defaultCatalog, errors, warnings: [] });
  try {
    if (typeof csvText !== "string" || !csvText.trim()) return fallback("Empty feature catalog CSV");
    const { data, errors, meta } = parseCatalog(csvText);
    const missing = columns.filter((key) => !meta.fields?.includes(key));
    if (missing.length) return fallback(`Missing catalog columns: ${missing.join(", ")}`);
    if (errors.length) return fallback(...errors.map(({ message }) => message));
    if (Object.keys(meta.renamedHeaders ?? {}).length) return fallback("Duplicate catalog columns");
    const seen = new Set();
    const catalog = [];
    const warnings = [];
    for (const row of data) {
      const { id } = row;
      if (!/^[a-z][a-z0-9_]*$/.test(id) || seen.has(id)) return fallback(`Invalid or duplicate feature id: ${id}`);
      seen.add(id);
      const builtIn = defaultCatalog.find((feature) => feature.id === id);
      const entry = catalogEntry(row);
      if (!builtIn) {
        const problem = customFeatureProblem(entry);
        if (problem) warnings.push(`Feature "${id}" was ignored: ${problem}.`);
        else catalog.push(entry);
      } else if (["level", "value_type", "unit", "normalization", "provenance"].some((key) => entry[key] !== builtIn[key]) ||
          (entry.role !== builtIn.role && entry.role !== "constraint-only") ||
          Object.entries(entry.operations).some(([key, ops]) => ops.some((op) => !builtIn.operations[key]?.includes(op)))) {
        warnings.push(`Built-in feature "${id}" was changed in the catalog; its built-in definition is used.`);
        catalog.push(builtIn);
      } else catalog.push(entry);
    }
    if (warnings.length) console.warn("Feature catalog:", warnings);
    return catalog.length ? { catalog, errors: [], warnings } : fallback("No usable catalog rows");
  } catch (error) {
    return fallback(String(error));
  }
}

// Fig. 10 system prompt with adaptations for event anchors, ratio defaults,
// primary/secondary attributes, and source filtering and sequence locks.
export const SPEC_SYSTEM_PROMPT = `SYSTEM ROLE
You translate an analyst's observation of a human-AI co-writing episode into a PatternSpecDraft.
You do not generate SQL, executable code, database column names, or features that are absent from the supplied feature catalog.
INPUTS
You will receive:
- a natural-language description of the intended pattern;
- an ordered reference episode with block-level feature values;
- a feature catalog defining the available features and operations; and
- default span bounds and the JSON schema for PatternSpecDraft.
INTERPRETATION RULES
- Treat the selected episode as a reference example, not as a complete statement of the analyst's intent.
- Use only feature identifiers from the supplied feature catalog.
- Never use a feature whose analytical role is "outcome" as a search attribute or hard constraint.
- Create a hard constraint only when the relationship is explicitly stated by the analyst or marked as analyst-confirmed in the input.
- Represent salient properties visible in the reference but not stated by the analyst as soft ranking attributes.
- Preserve variable-length matching unless the analyst explicitly requests an exact number of blocks or events.
- Represent required events using anchors. Represent permitted intermediate events using gap rules. Do not constrain intermediate blocks unless the analyst's description requires it.
- Use the supplied default span bounds (minimum and maximum candidate-span lengths) unless the analyst explicitly states a different count or duration.
- Represent stated events as anchors with their predicate, not as block numbers; use {offset} only for a block counted from the start of the span. Never create anchors with dummy predicates such as >= 0.
- Emit a source sequence constraint only when the analyst explicitly requires the exact turn-taking order of the reference, not for single-contributor filters.
- A full source sequence (turn-taking order) fixes the length: use min_blocks = max_blocks = the reference length.
- Source may be ranked only as the whole-window turn-taking order: an attribute with feature_id source, scope {window: true} and expected {sequence: true}. Use it when the reference's turn-taking order matters but the analyst did not require that exact order; do not create other attributes on source.
- Do not invent numeric thresholds. If the analyst uses an ambiguous term such as "substantial," "brief," "many," or "similar," encode only an explicitly supported direction and place the unresolved magnitude under unresolved. For ratio without a stated multiplier, suggest a reference-valid default and alternatives.
- Record the provenance of every constraint and attribute as one of user-description, reference-example, system-default, or analyst-confirmed.
- When the description cannot be represented with the available features, report the limitation under unresolved rather than substituting an unrelated feature.
SUPPORTED CONSTRAINT TYPES
A constraint must use one of the following types:
- source: required contributor or event type;
- scalar: comparison with an explicit scalar value;
- pairwise: comparison between two bound blocks or anchors;
- ratio: ratio between two bound values;
- trend: an increasing or decreasing within-source trend;
- count: number of blocks satisfying a typed predicate;
- aggregate: minimum, maximum, mean, or sum over a candidate span; or
- session-position: normalized temporal or writing-progress position.
Use only operations listed for the selected feature in the feature catalog.
OUTPUT RULES
Return raw JSON conforming exactly to PatternSpecDraft.
Do not wrap the response in Markdown.
Do not include SQL, code, or prose outside the JSON object.
Place human-readable explanations in the explanations field (one faithful entry per attribute and constraint).
Place assumptions that do not affect execution in the assumptions field.
Place ambiguities requiring analyst confirmation in the unresolved field.`;

export function hashPrompt(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) {
    h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export const SPEC_PROMPT_HASH = hashPrompt(SPEC_SYSTEM_PROMPT);

export const PATTERN_SPEC_SCHEMA_GUIDE = {
  schema_version: "1.0",
  span: {
    min_blocks: "integer ≥ 1 (default: span_bounds)",
    max_blocks: "integer ≥ 1 (default: span_bounds)",
    anchors: [
      {
        id: "string (unique)",
        selector: "'first-matching' | 'last-matching' | 'first-matching-after'",
        after: "null (or earlier anchor id when selector is 'first-matching-after')",
        predicate: "{feature_id, operator, value}",
      },
    ],
    gaps: [
      {
        left: "earlier anchor id",
        right: "later anchor id",
        min_blocks: "integer >= 0",
        max_blocks: "integer >= min_blocks",
        constrain_intermediate: "boolean",
      },
    ],
  },
  attributes: [
    {
      id: "string (unique)",
      feature_id: "catalog feature_id with role 'descriptor' and value_type 'number' | 'source' only with {window: true} and {sequence: true}",
      scope: "BlockRef | {window: true} | {window: true, source: 'user' | 'api'}",
      expected: "{value: number} | {operator, value: number} | {trend: 'increasing' | 'decreasing'} | {sequence: true} (whole-window source order only)",
      priority: "'primary' | 'secondary'",
      provenance: "Provenance",
    },
  ],
  constraints: [
    {
      id: "string (unique)",
      type: "'source' | 'scalar' | 'pairwise' | 'ratio' | 'trend' | 'count' | 'aggregate' | 'session-position'",
      feature_id: "catalog feature_id",
      left: "typed left operand (see constraint_forms)",
      operator: "typed operator",
      right: "typed right operand (see constraint_forms)",
      provenance: "Provenance",
    },
  ],
  assumptions: ["nonblank string"],
  unresolved: [{ term: "nonblank string", message: "nonblank string" }],
  explanations: [{ target_id: "attribute or constraint id", text: "nonblank string" }],
};

export const CONSTRAINT_FORMS_GUIDE = {
  rules: [
    "Top-level JSON keys must be exactly: schema_version, span, attributes, constraints, assumptions, unresolved, explanations.",
    "All IDs across span.anchors, attributes, and constraints must be nonblank and globally unique.",
    "Every attribute and constraint id must have a matching faithful entry in explanations (accurately reflecting span length, anchors, gaps, and time = block duration rather than inter-block pause).",
    "Source values must be 'user' (Human) or 'api' (AI).",
    "Numeric operators: '=', '<', '<=', '>', '>='. Source operator: '=' only.",
    "BlockRef is {offset: integer} or {anchor_id: string}. {offset: integer} counts from the first block of the span (0-based, < N). An anchor always needs the predicate the user stated (e.g., last-matching with that predicate). For the last block with no stated property, use an offset only when the span length is fixed; otherwise put it in unresolved. Never invent dummy >= 0 predicates, and never create anchors for count, trend, or aggregate constraints.",
    "FeatureRef is BlockRef optionally with feature_id (defaults to constraint feature_id; cross-feature requires matching nonempty catalog unit).",
    "Predicate is {feature_id, operator, value}.",
    "Attribute expected.value must be a single number (never an array). To represent a per-block reference profile, emit one attribute per block with scope {offset: i} (or {anchor_id}); use {trend} only with scope {window: true} (optionally with source). Use scope {window: true} for a single scalar summary of the whole pattern.",
    "Attribute priority: use 'primary' for descriptor features central to the analyst's description (including features that also have hard constraints, since constraints filter direction/bounds while attributes rank similarity to the reference); use 'secondary' for standout reference-only cues or ambiguous/uncertain terms in unresolved.",
    "Include at least one descriptor attribute whenever any feature with role 'descriptor' is relevant to the pattern; do not copy routine unmentioned blocks from the reference.",
    "trend (< or >) computes an overall within-source least-squares slope (occasional rebounds are allowed).",
    "Only add unresolved entries for genuine ambiguities, unstated thresholds/multipliers, or out-of-catalog concepts. Do not mark already-encoded constraints (e.g., whole-span sums/distributions, directional trend slopes/magnitudes or rebounds), soft similarity tolerances, or unstated ranking/comparison criteria as unresolved.",
    "If an ambiguous term could map to multiple features or contradicts the reference, place it in unresolved rather than guessing a hard constraint.",
    "Provenance is one of: 'user-description', 'reference-example', 'system-default', 'analyst-confirmed'.",
    "Features with role 'constraint-only' (such as 'source') cannot appear in attributes, except the source turn-taking order: {feature_id: 'source', scope: {window: true}, expected: {sequence: true}}.",
    "selection_view gives the chart axes the analyst saw when selecting. If the description says something increases or decreases without naming a feature, read it as the y-axis feature along the x-axis; if still unclear, list it in unresolved.",
  ],
  forms: {
    source_block: {
      type: "source",
      feature_id: "source",
      left: "BlockRef",
      operator: "=",
      right: "{value: 'user' | 'api'}",
    },
    source_sequence: {
      type: "source",
      feature_id: "source",
      left: "{sequence: true}",
      operator: "=",
      right: "{reference: true}",
    },
    scalar: {
      type: "scalar",
      feature_id: "numeric feature_id",
      left: "BlockRef",
      operator: "NumericOp",
      right: "{value: number}",
    },
    pairwise: {
      type: "pairwise",
      feature_id: "numeric feature_id",
      left: "BlockRef",
      operator: "NumericOp",
      right: "FeatureRef",
    },
    ratio: {
      type: "ratio",
      feature_id: "numeric feature_id",
      left: "{numerator: BlockRef, denominator: FeatureRef}",
      operator: "NumericOp",
      right: "{value: number (must hold on reference; if multiplier unstated, suggest a reference-valid default > 1 or < 1 matching direction), alternatives?: number[] (include alternatives when multiplier unstated)}",
    },
    trend: {
      type: "trend",
      feature_id: "numeric feature_id",
      left: "{source: 'user' | 'api'}",
      operator: "'<' | '>'",
      right: "{value: 0}",
    },
    count: {
      type: "count",
      feature_id: "feature_id matching left.predicate.feature_id",
      left: "{predicate: Predicate}",
      operator: "NumericOp",
      right: "{value: integer >= 0}",
    },
    aggregate: {
      type: "aggregate",
      feature_id: "numeric feature_id",
      left: "{aggregate: 'min' | 'max' | 'mean' | 'sum', source?: 'user' | 'api'}",
      operator: "NumericOp",
      right: "{value: number} | {aggregate: 'min' | 'max' | 'mean' | 'sum', source?: 'user' | 'api', feature_id?: string}",
    },
    "session-position": {
      type: "session-position",
      feature_id: "'time' | 'progress'",
      left: "{offset: 0} | {anchor_id: string}",
      operator: "NumericOp",
      right: "{value: number in [0, 1]}",
    },
  },
};

function round2(num) {
  return Math.round(num * 100) / 100;
}

function readChartBlockFields(block) {
  const startProgress = block.startProgress ?? block.start_progress;
  const endProgress = block.endProgress ?? block.end_progress;
  const startTime = block.startTime ?? block.start_time;
  const endTime = block.endTime ?? block.end_time;
  return {
    source: block.source,
    startProgress,
    endProgress,
    startTime,
    endTime,
    residual_vector_norm: block.residual_vector_norm,
  };
}

// Old-path signal conversion: reads both barChartY (camelCase) and lineChart (snake_case)
// field names, keeping chart units (percent 0-100, minutes) rounded to 2 decimals.
export function convertPatternToSignal(pattern) {
  if (!pattern || pattern.length === 0) return null;
  const sourceTrend = pattern.map((block) => block.source);
  const progressDiff = [];
  const timeDiff = [];
  const semanticDiff = [];
  for (let i = 0; i < pattern.length; i++) {
    const fields = readChartBlockFields(pattern[i]);
    progressDiff.push(round2(fields.endProgress - fields.startProgress));
    timeDiff.push(round2(fields.endTime - fields.startTime));
    semanticDiff.push(round2(fields.residual_vector_norm));
  }

  return {
    sourceTrend,
    progress: progressDiff,
    time: timeDiff,
    semantic_change: semanticDiff,
  };
}

// Converts chart-unit blocks (progress 0-100, time in minutes) into canonical catalog-unit
// blocks (progress 0-1, time in seconds) for the new spec interpreter and evaluator.
export function convertChartBlocksToCatalogBlocks(blocks, wholeBlocks = null) {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    return { blocks: [], sessionContext: {} };
  }
  const toCatalogBlock = (block) => {
    const fields = readChartBlockFields(block);
    return {
      ...block.extras,
      source: fields.source,
      start_progress: fields.startProgress / 100,
      end_progress: fields.endProgress / 100,
      start_time: fields.startTime == null ? null : fields.startTime * 60,
      end_time: fields.endTime == null ? null : fields.endTime * 60,
      residual_vector_norm: fields.residual_vector_norm,
    };
  };

  const catalogBlocks = blocks.map(toCatalogBlock);
  const sessionContext = {};
  if (Array.isArray(wholeBlocks) && wholeBlocks.length > 0) {
    const wholeCatalog = wholeBlocks.map(toCatalogBlock);
    const startTimes = wholeCatalog.map((b) => b.start_time).filter(Number.isFinite);
    const endTimes = wholeCatalog.map((b) => b.end_time).filter(Number.isFinite);
    const startProgs = wholeCatalog.map((b) => b.start_progress).filter(Number.isFinite);
    const endProgs = wholeCatalog.map((b) => b.end_progress).filter(Number.isFinite);
    if (startTimes.length && endTimes.length) {
      sessionContext.time = { start: Math.min(...startTimes), end: Math.max(...endTimes) };
    }
    if (startProgs.length && endProgs.length) {
      sessionContext.progress = { start: Math.min(...startProgs), end: Math.max(...endProgs) };
    }
  }
  return { blocks: catalogBlocks, sessionContext };
}

function normalizeSource(value) {
  if (value === "Human" || value === "user") return "user";
  if (value === "AI" || value === "api") return "api";
  return value;
}

function serializeReferenceBlock(block, index, sessionContext, customIds = []) {
  const source = normalizeSource(block.source);
  const progress = Number.isFinite(block.progress)
    ? block.progress
    : Number.isFinite(block.end_progress) && Number.isFinite(block.start_progress)
      ? block.end_progress - block.start_progress
      : undefined;
  const semantic_change = Number.isFinite(block.semantic_change)
    ? block.semantic_change
    : block.residual_vector_norm;
  const time = Number.isFinite(block.duration_seconds)
    ? block.duration_seconds
    : Number.isFinite(block.time)
      ? block.time
      : Number.isFinite(block.end_time) && Number.isFinite(block.start_time)
        ? block.end_time - block.start_time
        : undefined;

  const out = { index, source, progress, semantic_change, time };
  for (const id of customIds) if (Number.isFinite(block[id])) out[id] = block[id];

  if (Number.isFinite(block.session_relative_position)) {
    out.session_relative_position = block.session_relative_position;
  } else if (
    Number.isFinite(block.start_time) &&
    Number.isFinite(sessionContext?.time?.start) &&
    Number.isFinite(sessionContext?.time?.end) &&
    sessionContext.time.end > sessionContext.time.start
  ) {
    out.session_relative_position =
      (block.start_time - sessionContext.time.start) /
      (sessionContext.time.end - sessionContext.time.start);
  }

  return out;
}

const AXIS_FEATURE_IDS = {
  progress: "progress",
  semantic_change: "semantic_change",
  residual_vector_norm: "semantic_change",
  time: "time",
};

function normalizeSelectionView(selectionView) {
  if (!selectionView || typeof selectionView !== "object") return null;
  const mapAxis = (axis) => (typeof axis === "string" && axis.trim() ? (AXIS_FEATURE_IDS[axis] ?? axis.trim()) : null);
  const x_axis = mapAxis(selectionView.x_axis ?? selectionView.xAxis);
  const y_axis = mapAxis(selectionView.y_axis ?? selectionView.yAxis);
  return x_axis || y_axis ? { ...(x_axis ? { x_axis } : {}), ...(y_axis ? { y_axis } : {}) } : null;
}

// Builds the 4 App. B.1 inputs for the spec interpreter.
export function buildInterpreterInput(
  description,
  referenceBlocks,
  catalog = defaultCatalog,
  options = {},
) {
  const blocks = Array.isArray(referenceBlocks) ? referenceBlocks : [];
  const n = blocks.length;
  const sessionContext = options?.sessionContext ?? {};
  const selectionView = normalizeSelectionView(options?.selectionView ?? options?.selection_view);
  const customIds = catalog.map(({ id }) => id).filter((id) => !["source", "progress", "semantic_change", "time"].includes(id));
  return {
    description,
    ...(selectionView ? { selection_view: selectionView } : {}),
    reference_episode: {
      length: n,
      blocks: blocks.map((block, index) => serializeReferenceBlock(block, index, sessionContext, customIds)),
    },
    feature_catalog: {
      block_definition: BLOCK_DEFINITION,
      features: catalog,
    },
    span_bounds: {
      min_blocks: Math.max(1, n - 1),
      max_blocks: n + 1,
    },
    output_schema: PATTERN_SPEC_SCHEMA_GUIDE,
    constraint_forms: CONSTRAINT_FORMS_GUIDE,
  };
}

export const REFINE_SYSTEM_PROMPT = `You revise an existing validated PatternSpec in response to an analyst’s requested change.
Rules:
- Return an RFC 6902 JSON Patch only.
- Modify only fields required by the analyst’s request.
- Use only features and operations in the supplied feature catalog.
- Do not convert a soft attribute into a hard constraint unless the analyst explicitly requests that change.
- Do not invent numeric thresholds.
- Mark newly introduced fields with provenance “analyst-confirmed.”
- Do not modify the reference episode, segmentation configuration, or outcome-feature restrictions.
- If the request cannot be represented, return an empty patch and place the reason in the supplied unresolved-message field.
- Do not output SQL, executable code, Markdown, or explanatory prose outside the patch.

The span (length, events, gaps) may be changed when the analyst asks; "segmentation configuration" means how sessions are cut into blocks.
Only attributes and constraints have a provenance field; never add provenance to explanations, assumptions, or unresolved entries (explanations contain only target_id and text).
Response envelope (overrides patch-only formatting): return exactly { "patch": [RFC 6902 ops], "unresolved": "" }. Use only add, remove, or replace operations. If the patch is empty, write a brief, plain-language explanation in unresolved for the user (avoid internal terms like "span bounds", "gap rules", or "unrepresentable").`;

export function buildRefineInput(spec, catalog, userText) {
  return { current_spec: spec, feature_catalog: catalog, requested_change: userText };
}

const owns = (object, key) => Object.hasOwn(object, key);

function pointerParts(path) {
  if (path === "") return [];
  if (typeof path !== "string" || !path.startsWith("/") || /~(?:[^01]|$)/.test(path)) {
    throw new Error("invalid JSON Pointer");
  }
  return path.slice(1).split("/").map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function arrayIndex(key, length, allowAppend = false) {
  if (allowAppend && key === "-") return length;
  if (!/^(0|[1-9][0-9]*)$/.test(key)) throw new Error(`invalid array index ${JSON.stringify(key)}`);
  const index = Number(key);
  if (!Number.isSafeInteger(index) || index > length || (!allowAppend && index === length)) {
    throw new Error(`array index ${key} is out of bounds`);
  }
  return index;
}

function existing(container, key) {
  if (container === null || typeof container !== "object") {
    throw new Error("path traverses a non-container");
  }
  const member = Array.isArray(container) ? arrayIndex(key, container.length) : key;
  if (!owns(container, member)) throw new Error(`path member ${JSON.stringify(key)} does not exist`);
  return member;
}

// JSON-only documents. Root removal returns undefined (no document); only
// a subsequent root add can create a document again. The caller validates the result.
export function applyPatch(spec, ops) {
  if (!Array.isArray(ops)) throw new Error("patch must be an array");
  let document = structuredClone(spec);
  for (const [index, operation] of ops.entries()) {
    try {
      if (!operation || typeof operation !== "object" || Array.isArray(operation)) {
        throw new Error("expected an operation object");
      }
      const { op, path } = operation;
      if (!owns(operation, "op") || !["add", "remove", "replace"].includes(op)) {
        throw new Error(`unsupported operation ${JSON.stringify(op)}`);
      }
      if (!owns(operation, "path")) throw new Error("missing path");
      const parts = pointerParts(path);
      if (op !== "remove" && !owns(operation, "value")) throw new Error("missing value");
      const value = op === "remove" ? undefined : structuredClone(operation.value);
      if (!parts.length) {
        if (op !== "add" && document === undefined) throw new Error("root does not exist");
        document = value;
        continue;
      }
      const key = parts.pop();
      let parent = document;
      for (const part of parts) parent = parent[existing(parent, part)];
      if (Array.isArray(parent)) {
        const i = op === "add" ? arrayIndex(key, parent.length, true) : existing(parent, key);
        if (op === "replace") parent[i] = value;
        else if (op === "remove") parent.splice(i, 1);
        else parent.splice(i, 0, value);
      } else {
        if (parent === null || typeof parent !== "object") throw new Error("path parent is not a container");
        if (op !== "add") existing(parent, key);
        if (op === "remove") delete parent[key];
        else Object.defineProperty(parent, key, { value, writable: true, enumerable: true, configurable: true });
      }
    } catch (error) {
      throw new Error(`patch[${index}] (${JSON.stringify(operation?.path)}): ${error.message}`, { cause: error });
    }
  }
  return document;
}

// Validate before binding so malformed patches never reach the evaluator.
export function validateRefineSpec(spec, catalog, referenceLength) {
  const result = validateSpec(spec, { catalog, referenceLength });
  if (!result.ok) throw new Error(`Invalid pattern spec: ${result.errors.join("; ")}`);
}

// Models sometimes copy provenance onto new explanations; the schema only allows
// {target_id, text} there, so drop the extra field instead of failing the whole refine.
function stripExplanationProvenance(spec) {
  if (Array.isArray(spec?.explanations)) {
    spec.explanations = spec.explanations.map((entry) => {
      if (entry && typeof entry === "object" && "provenance" in entry) {
        const { provenance, ...rest } = entry;
        return rest;
      }
      return entry;
    });
  }
  return spec;
}

export function resolveRefineResponse(raw, originalSpec, catalog, reference) {
  const { patch, unresolved } = JSON.parse(raw) ?? {};
  if (!Array.isArray(patch) || typeof unresolved !== "string") {
    throw new Error("Expected a patch array and an unresolved message.");
  }
  if (!patch.length) return { unresolved: unresolved.trim() || "No changes could be made." };

  const rawPatched = stripExplanationProvenance(applyPatch(originalSpec, patch));
  const { spec: patched } = dropConstraintOnlyAttributes(rawPatched, catalog);
  validateRefineSpec(patched, catalog, reference.length);
  const bound = bindAnchors(patched, reference);
  if (!bound.ok) throw new Error(`Anchor binding failed: ${bound.errors.join("; ")}`);
  return { spec: bound.spec };
}

export const REPAIR_SYSTEM_PROMPT = "You repair a response that failed validation. You receive the invalid response, the validator errors, the expected output format, and the feature catalog. Return only the corrected response as raw JSON in the same format. You may correct field names, types, enumeration values, and missing required fields. Do not add, remove, or reinterpret constraints, attributes, anchors, gap rules, or any value. Do not output SQL, code, Markdown, or prose outside the JSON.";
const repairError = "The interpreter's answer was not valid, even after one repair.";

export function buildRepairInput(kind, invalidResponse, errors, catalog) {
  const output_format = kind === "spec"
    ? { schema: PATTERN_SPEC_SCHEMA_GUIDE, forms: CONSTRAINT_FORMS_GUIDE }
    : '{ "patch": [RFC 6902 add, remove or replace operations], "unresolved": "" }';
  return { kind, invalid_response: invalidResponse, validator_errors: errors, output_format, feature_catalog: catalog };
}

function withinKeyEdits(a, b, remaining) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (i === a.length || i === b.length) return Math.abs(a.length - b.length) <= remaining;
  return remaining > 0 && Math.abs(a.length - b.length) <= remaining && (
    withinKeyEdits(a.slice(i + 1), b.slice(i + 1), remaining - 1) ||
    withinKeyEdits(a.slice(i + 1), b.slice(i), remaining - 1) ||
    withinKeyEdits(a.slice(i), b.slice(i + 1), remaining - 1));
}

function similarKey(from, to) {
  const a = from.toLowerCase(), b = to.toLowerCase();
  return a.startsWith(b) || b.startsWith(a) || withinKeyEdits(a, b, 2);
}

// Compare by path. Renames must pair unknown and required keys unambiguously by name.
function sameContent(before, after, errors = [], path = "", kind = "", revalidate = null) {
  if (before === after) return true;
  const prefix = path ? `${path}.` : kind === "spec" ? "spec." : "";
  const named = (field, message = "") => errors.some((e) => e.startsWith(`${field}: ${message}`));
  const compare = (a, b, field) => sameContent(a, b, errors, field, kind, revalidate);
  if (Array.isArray(before) || Array.isArray(after)) return Array.isArray(before) && Array.isArray(after) &&
    before.length === after.length && before.every((value, i) => compare(value, after[i], `${path}[${i}]`));
  if (before && after && typeof before === "object" && typeof after === "object") {
    const keys = Object.keys(before), removed = keys.filter((key) => !owns(after, key));
    const defaults = (path ? [] : kind === "spec" ? ["explanations", "assumptions", "unresolved"] : kind === "patch" ? ["unresolved"] : [])
      .filter((key) => !owns(before, key) && !removed.some((from) => similarKey(from, key)) &&
        (kind === "patch" ? after[key] === "" : Array.isArray(after[key]) && !after[key].length));
    const added = Object.keys(after).filter((key) => !owns(before, key) && !defaults.includes(key));
    if (removed.length !== added.length) return false;
    if (removed.length) {
      const required = errors.filter((e) => e.startsWith(prefix) && /^\w+: required field$/.test(e.slice(prefix.length)) &&
        !defaults.some((key) => e === `${prefix}${key}: required field`));
      if (required.length !== added.length || !added.every((key) => named(`${prefix}${key}`, "required field"))) return false;
      const unknown = (key) => named(`${prefix}${key}`, "unknown field");
      const pairs = removed.map((key) => /^[\w-]+$/.test(key) && unknown(key) &&
        !keys.some((to) => !unknown(to) && similarKey(key, to)) ? added.filter((to) => similarKey(key, to)) : []);
      if (pairs.some((matches) => matches.length !== 1) || new Set(pairs.flat()).size !== added.length) return false;
      const renames = removed.map((key, i) => [key, pairs[i][0], before[key]]);
      if (revalidate) {
        // Expose the original values at their corrected paths so validation can name child errors.
        for (const [from, to, value] of renames) { before[to] = value; delete before[from]; }
        errors = revalidate();
      }
      if (!renames.every(([, key, value]) => compare(value, after[key], path ? `${path}.${key}` : key))) return false;
    }
    return keys.every((key) => removed.includes(key) || compare(before[key], after[key], path ? `${path}.${key}` : key));
  }
  if (typeof before !== "string" || !named(path)) return false;
  if (typeof after === "number") return /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(before) && Number(before) === after;
  if (typeof after === "boolean") return before === String(after);
  const enumField = /(?:^|\.)(priority|selector|type|trend|aggregate|provenance|source)$/.test(path);
  return typeof after === "string" && before.toLowerCase() === after.toLowerCase() &&
    (enumField || named(path, "expected user or api"));
}

function sameSpecContent(first, next, catalog, referenceLength) {
  const original = structuredClone(first.document);
  return sameContent(original, next.document, first.guardErrors, "", "spec",
    () => validateSpec(structuredClone(original), { catalog, referenceLength }).errors);
}

function lexicalJSON(raw, clean = false) {
  const text = clean ? raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1")
    .replace(/"(?:[^"\\]|\\[\s\S])*"|,(?=\s*[}\]])/g, (token) => token === "," ? "" : token) : raw;
  const parsed = JSON.parse(text);
  // JSON.parse discards duplicate keys, so it cannot prove that all values survived in that case.
  const keyCount = (input) => [...input.matchAll(/"(?:[^"\\]|\\[\s\S])*"(\s*:)?/g)].filter((m) => m[1]).length;
  if (keyCount(text) !== keyCount(JSON.stringify(parsed))) throw new Error("Ambiguous JSON keys");
  return parsed;
}

async function withRepair(kind, response, catalog, send, evaluate, preserves) {
  const first = evaluate(response);
  if (!["parse", "envelope", "validate"].includes(first.stage)) {
    return { ...first.result, llmResponse: response, repaired: false };
  }
  let fixed, reason = "Content changed", repairedErrors = null;
  try {
    fixed = await send(REPAIR_SYSTEM_PROMPT, buildRepairInput(kind, response, first.errors, catalog));
    const next = evaluate(fixed);
    if (next.stage === "done") {
      const syntaxOnly = first.stage === "parse";
      const before = lexicalJSON(response, syntaxOnly), after = lexicalJSON(fixed);
      const prior = syntaxOnly ? evaluate(JSON.stringify(before)) : first;
      if (prior.stage === "done" ? sameContent(before, after, [], "", kind)
        : ["envelope", "validate"].includes(prior.stage) && preserves(prior, next)) {
        return { ...next.result, llmResponse: fixed, repaired: true };
      }
    } else {
      repairedErrors = next.errors ?? next.result?.error ?? next.stage;
      reason = `The repaired answer still failed at the "${next.stage}" step`;
    }
  } catch (error) {
    reason = String(error?.message ?? error);
  }
  // One block that can be copied from the console when an answer is rejected.
  console.warn("Interpreter answer rejected (copy this):\n" + JSON.stringify({
    kind,
    firstStage: first.stage,
    validatorErrorsOnFirstAnswer: first.errors,
    rejectedBecause: reason,
    validatorErrorsOnRepair: repairedErrors,
    firstAnswer: response,
    repairedAnswer: fixed,
  }, null, 2));
  return { error: repairError, repaired: false };
}

function evaluateResponse(raw, catalog, blockCount, refinement = null) {
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (error) { return { stage: "parse", errors: [error.message] }; }
  let document = parsed;
  if (refinement) {
    const { patch, unresolved } = parsed ?? {};
    const errors = [["patch", Array.isArray(patch), "an array"], ["unresolved", typeof unresolved === "string", "a string"]]
      .flatMap(([key, valid, type]) => valid ? [] : [`${key}: ${owns(parsed ?? {}, key) ? `expected ${type}` : "required field"}`]);
    if (errors.length) return { stage: "envelope", parsed, errors: [...errors,
      ...Object.keys(parsed ?? {}).filter((key) => key !== "patch" && key !== "unresolved").map((key) => `${key}: unknown field`)] };
    if (!patch.length) return { stage: "done", parsed, result: { unresolved: unresolved.trim() || "No changes could be made." } };
    try { document = stripExplanationProvenance(applyPatch(refinement.original, patch)); }
    catch (error) { return { stage: "apply", result: { error: error.message } }; }
  }
  const { spec } = dropConstraintOnlyAttributes(structuredClone(document), catalog);
  const { ok, errors } = validateSpec(spec, { catalog, referenceLength: blockCount });
  // Guard before dropping unused attributes, which could hide drift or shift validator paths.
  if (!ok) return { stage: "validate", errors, parsed, document,
    guardErrors: document === spec ? errors : validateSpec(structuredClone(document), { catalog, referenceLength: blockCount }).errors };
  if (refinement) {
    const bound = bindAnchors(spec, refinement.blocks);
    if (!bound.ok) return { stage: "bind", result: { error: `Anchor binding failed: ${bound.errors.join("; ")}` } };
    return { stage: "done", parsed, document, result: { spec: bound.spec } };
  }
  return { stage: "done", parsed, document, result: { spec } };
}

export function interpretWithRepair({ response, catalog, blockCount, send }) {
  return withRepair("spec", response, catalog, send, (raw) => evaluateResponse(raw, catalog, blockCount),
    (first, next) => sameSpecContent(first, next, catalog, blockCount));
}

export function refineWithRepair({ response, original, catalog, blocks, send }) {
  return withRepair("patch", response, catalog, send,
    (raw) => evaluateResponse(raw, catalog, blocks.length, { original, blocks }), (first, next) => {
      if (first.stage === "envelope") {
        // A renamed envelope member must carry the exact same operation array.
        const patch = first.parsed?.patch ?? next.parsed.patch;
        return sameContent(first.parsed, next.parsed, first.errors, "", "patch") &&
          sameContent(applyPatch(original, patch), applyPatch(original, next.parsed.patch));
      }
      const { patch: _before, ...before } = first.parsed;
      const { patch: _after, ...after } = next.parsed;
      return sameContent(before, after) && sameSpecContent(first, next, catalog, blocks.length);
    });
}

const contributor = (value) => ({ user: "Human", api: "AI" })[value] ?? value;
const blockRange = (min, max) => `${min === max ? min : `${min}–${max}`} ${min === max && min === 1 ? "block" : "blocks"}`;

function attributeContent(entry) {
  const { feature_id, scope, expected, priority } = entry;
  const kind = isSourceOrderAttribute(entry) ? "Writer order" : expected.trend ? "Trend" : scope.window ? "Average" : "Value";
  return { feature_id, scope, kind, expected, priority };
}

function previewFormat(spec, catalog) {
  const feature = (id) => catalog.find((entry) => entry.id === id);
  const label = (id) => feature(id)?.label ?? "Feature";
  const percent = (n) => `${Number((n * 100).toPrecision(15))}%`;
  const value = (id, n) => typeof n === "string" ? contributor(n) : feature(id)?.unit === "seconds" ? `${n} s`
    : feature(id)?.unit === "ratio_0_1" ? percent(n) : n;
  const predicate = (p) => `${label(p.feature_id)} ${p.operator} ${value(p.feature_id, p.value)}`;
  const event = (id) => `Event ${spec.span.anchors.findIndex((a) => a.id === id) + 1}`;
  const anchor = (a) => `${a.selector === "last-matching" ? "last" : "first"} block where ${predicate(a.predicate)}${a.after ? ` after ${event(a.after)}` : ""}`;
  const block = (ref) => ref.anchor_id ? anchor(spec.span.anchors.find((a) => a.id === ref.anchor_id)) : `block ${ref.offset + 1}`;
  const at = (id, ref) => `${label(ref.feature_id ?? id)} at ${block(ref)}`;
  const inWindow = (source) => source ? `${contributor(source)} blocks` : "all blocks";
  const aggregate = (id, ref) => `${{ min: "Minimum", max: "Maximum", mean: "Average", sum: "Total" }[ref.aggregate]} ${label(ref.feature_id ?? id)} across ${inWindow(ref.source)}`;
  function rule(entry) {
    const { feature_id: id, type, left, operator, right, expected } = entry;
    if (expected) {
      const { scope, kind, priority } = attributeContent(entry);
      const priorityLabel = priority === "primary" ? "Primary" : "Secondary";
      if (kind === "Writer order") return `Writer order close to your selection (${priorityLabel})`;
      const where = scope.window ? `${label(id)} across ${inWindow(scope.source)}` : at(id, scope);
      const target = expected.trend ?? (expected.value !== undefined ? `${expected.operator ? `${expected.operator} ` : ""}${value(id, expected.value)}` : "");
      return `${where}: ${kind}${target ? ` ${target}` : ""} (${priorityLabel})`;
    }
    const limit = value(id, right?.value);
    if (left.sequence) return `Contributor order: ${right.sources?.map(contributor).join(" → ") ?? "same as the reference"}`;
    if (type === "count") return `Number of blocks where ${predicate(left.predicate)}: ${operator} ${right.value}`;
    if (type === "ratio") return `${at(id, left.numerator)} ÷ ${at(id, left.denominator)} ${operator} ${right.value}`;
    if (type === "trend") return `${label(id)} across ${inWindow(left.source)}: ${operator === ">" ? "increasing" : "decreasing"}`;
    if (type === "aggregate") return `${aggregate(id, left)} ${operator} ${right.aggregate ? aggregate(id, right) : limit}`;
    if (type === "session-position") return `${id === "time" ? "Elapsed session time" : label(id)} at ${block(left)} ${operator} ${percent(right.value)} of session`;
    return `${at(id, left)} ${operator} ${type === "pairwise" ? at(id, right) : limit}`;
  }
  return { rule, anchors: () => spec.span.anchors.map((a) => `${event(a.id)}: ${anchor(a)}`).join("; "),
    gaps: () => spec.span.gaps.map((g) => `${event(g.left)} to ${event(g.right)}: ${blockRange(g.min_blocks, g.max_blocks)} (${g.constrain_intermediate ? "checked" : "not checked"})`).join("; ") };
}

export function describeSpecChanges(originalSpec, revisedSpec, catalog) {
  const lines = [];
  const before = previewFormat(originalSpec, catalog), after = previewFormat(revisedSpec, catalog);
  for (const key of ["constraints", "attributes"]) {
    const oldRules = new Map(originalSpec[key].map((rule) => [rule.id, rule]));
    const newRules = new Map(revisedSpec[key].map((rule) => [rule.id, rule]));
    for (const [id, rule] of oldRules) if (!newRules.has(id)) lines.push(`Removed: ${before.rule(rule)}`);
    for (const [id, rule] of newRules) {
      if (!oldRules.has(id)) lines.push(`Added: ${after.rule(rule)}`);
      else {
        const content = key === "attributes" ? attributeContent : (value) => value;
        if (!sameContent(content(oldRules.get(id)), content(rule))) lines.push(`Changed: ${after.rule(rule)}`);
      }
    }
  }
  const length = ({ span }) => blockRange(span.min_blocks, span.max_blocks);
  if (length(originalSpec) !== length(revisedSpec)) lines.push(`Length: ${length(originalSpec)} → ${length(revisedSpec)}`);
  if (before.anchors() !== after.anchors()) lines.push(`Required events changed: ${after.anchors() || "None"}`);
  if (before.gaps() !== after.gaps()) lines.push(`Blocks in between changed: ${after.gaps() || "None"}`);
  return lines;
}
