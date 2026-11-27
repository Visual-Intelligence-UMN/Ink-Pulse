import Papa from "papaparse";

export const BLOCK_DEFINITION =
  'A block is one contiguous writing segment by a single contributor ("user" = Human, "api" = AI) ' +
  "within a co-writing session. Reference blocks are ordered chronologically with 0-based indices " +
  "0..N-1. Each block records its contributor (source), writing progress delta (0-1 fraction of final " +
  "session text), semantic change (residual_vector_norm), and duration in seconds (0 is a valid " +
  "recorded duration for instant AI insertions, not missing data). When provided, " +
  "session_relative_position is the block start's normalized elapsed-time position in [0, 1] across " +
  "the whole session.";

export const DEFAULT_FEATURE_CATALOG_CSV = `id,label,level,value_type,unit,normalization,provenance,role,meaning,source,scalar,pairwise,ratio,trend,count,aggregate,session-position
source,Source,block,source,categorical,categorical,block.source,constraint-only,"Contributor of the block: ""user"" (Human) or ""api"" (AI). Supports single-block equality, full-window sequence lock ({sequence: true} = {reference: true}) for turn-taking order, and counting matching blocks. Used for filtering only, not for ranking.",=,,,,,= < <= > >=,,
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
  return { id, label, level, value_type, unit, operations, normalization, provenance, role, meaning };
}
const defaultCatalog = parseCatalog(DEFAULT_FEATURE_CATALOG_CSV).data.map(catalogEntry);

export function loadFeatureCatalog(csvText, _opts = {}) {
  const fallback = (...errors) => ({ catalog: defaultCatalog, errors });
  try {
    if (typeof csvText !== "string" || !csvText.trim()) return fallback("Empty feature catalog CSV");
    const { data, errors, meta } = parseCatalog(csvText);
    const missing = columns.filter((key) => !meta.fields?.includes(key));
    if (missing.length) return fallback(`Missing catalog columns: ${missing.join(", ")}`);
    if (errors.length) return fallback(...errors.map(({ message }) => message));
    if (Object.keys(meta.renamedHeaders ?? {}).length) return fallback("Duplicate catalog columns");
    const seen = new Set();
    const catalog = [];
    for (const row of data) {
      const { id } = row;
      if (!/^[a-z][a-z0-9_]*$/.test(id) || seen.has(id)) return fallback(`Invalid or duplicate feature id: ${id}`);
      seen.add(id);
      const builtIn = defaultCatalog.find((feature) => feature.id === id);
      const entry = catalogEntry(row);
      if (!builtIn || ["level", "value_type", "unit", "normalization", "provenance"].some((key) => entry[key] !== builtIn[key]) ||
          (entry.role !== builtIn.role && entry.role !== "constraint-only") ||
          Object.entries(entry.operations).some(([key, ops]) => ops.some((op) => !builtIn.operations[key]?.includes(op)))) {
        console.warn(builtIn ? `Unsupported catalog row for ${id}; using the built-in row` : `Unknown catalog feature: ${id}`);
        if (builtIn) catalog.push(builtIn);
      } else catalog.push(entry);
    }
    return catalog.length ? { catalog, errors: [] } : fallback("No usable catalog rows");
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
- a feature catalog defining the available features and operations;
- default minimum and maximum candidate-span lengths; and
- the JSON schema for PatternSpecDraft.
INTERPRETATION RULES
- Treat the selected episode as a reference example, not as a complete statement of the analyst's intent.
- Use only feature identifiers from the supplied feature catalog.
- Never use a feature whose analytical role is "outcome" as a search attribute or hard constraint.
- Create a hard constraint only when the relationship is explicitly stated by the analyst or marked as analyst-confirmed in the input.
- Represent salient properties visible in the reference but not stated by the analyst as soft ranking attributes.
- Preserve variable-length matching unless the analyst explicitly requests an exact number of blocks or events.
- Represent required events using anchors. Represent permitted intermediate events using gap rules. Do not constrain intermediate blocks unless the analyst's description requires it.
- Use the supplied default span bounds unless the analyst explicitly states a different count or duration.
- Represent stated events as anchors with their predicate, not as block numbers; use {offset} only for a block counted from the start of the span. Never create anchors with dummy predicates such as >= 0.
- Emit a source sequence constraint only for full turn-taking order, not single-contributor filters.
- A full source sequence (turn-taking order) fixes the length: use min_blocks = max_blocks = the reference length.
- Source is used only for filtering; do not create attributes on source.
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
      feature_id: "catalog feature_id with role 'descriptor' and value_type 'number'",
      scope: "BlockRef | {window: true} | {window: true, source: 'user' | 'api'}",
      expected: "{value: number} | {operator, value: number} | {trend: 'increasing' | 'decreasing'}",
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
    "BlockRef is {offset: integer} or {anchor_id: string}. {offset: integer} counts from the first block of the span (0-based, < N); use an anchor (e.g. last-matching) for the last block or a stated event. Only create span.anchors for blocks identified by an explicit stated predicate (e.g., first AI block); never invent dummy >= 0 predicates, and never create anchors for count, trend, or aggregate constraints.",
    "FeatureRef is BlockRef optionally with feature_id (defaults to constraint feature_id; cross-feature requires matching nonempty catalog unit).",
    "Predicate is {feature_id, operator, value}.",
    "Attribute expected.value must be a single number (never an array). To represent a per-block reference profile, emit one attribute per block with scope {offset: i} (or {anchor_id}); use {trend} only with scope {window: true} (optionally with source). Use scope {window: true} for a single scalar summary of the whole pattern.",
    "Attribute priority: use 'primary' for descriptor features central to the analyst's description (including features that also have hard constraints, since constraints filter direction/bounds while attributes rank similarity to the reference); use 'secondary' for standout reference-only cues or ambiguous/uncertain terms in unresolved.",
    "Include at least one descriptor attribute whenever any feature with role 'descriptor' is relevant to the pattern; do not copy routine unmentioned blocks from the reference.",
    "trend (< or >) computes an overall within-source least-squares slope (occasional rebounds are allowed).",
    "Only add unresolved entries for genuine ambiguities, unstated thresholds/multipliers, or out-of-catalog concepts. Do not mark already-encoded constraints (e.g., whole-span sums/distributions, directional trend slopes/magnitudes or rebounds), soft similarity tolerances, or unstated ranking/comparison criteria as unresolved.",
    "If an ambiguous term could map to multiple features or contradicts the reference, place it in unresolved rather than guessing a hard constraint.",
    "Provenance is one of: 'user-description', 'reference-example', 'system-default', 'analyst-confirmed'.",
    "Features with role 'constraint-only' (such as 'source') cannot appear in attributes.",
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

function serializeReferenceBlock(block, index, sessionContext) {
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
  return {
    description,
    reference_episode: {
      length: n,
      blocks: blocks.map((block, index) => serializeReferenceBlock(block, index, sessionContext)),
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
