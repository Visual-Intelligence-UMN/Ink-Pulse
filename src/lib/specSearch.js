import { bindAnchors, DEFAULT_SEGMENTATION, evaluateSpec, specCompatibility, validateSpec } from "./patternSpec.js";
import { hashPrompt, loadFeatureCatalog, SPEC_PROMPT_HASH } from "./interpreterPrompt.js";

export { DEFAULT_SEGMENTATION };
export const USE_SPEC_INTERPRETER = true;

// Check the multiplier itself, not whether unrelated clauses match the reference.
export function pendingRatioIds(spec, reference, sessionContext, catalog) {
  const ratios = spec.constraints.filter(({ type, provenance }) => type === "ratio" && provenance !== "analyst-confirmed");
  if (!ratios.length) return [];
  const span = { ...spec.span, min_blocks: reference.length, max_blocks: reference.length, gaps: [] };
  const bound = bindAnchors({ ...spec, span, constraints: [] }, reference);
  return ratios.filter((clause) => !bound.ok ||
    !evaluateSpec({ ...bound.spec, constraints: [clause] }, reference, { ...sessionContext, catalog }).pass,
  ).map(({ id }) => id);
}

export function describeRatio(clause, pending, catalog) {
  const { numerator, denominator } = clause.left;
  const value = (ref) => {
    const feature = ref.feature_id ?? clause.feature_id;
    const label = catalog.find(({ id }) => id === feature)?.label ?? feature;
    const block = ref.anchor_id ? `anchor ${ref.anchor_id}` : `block ${ref.offset + 1}`;
    return `${label} at ${block}`;
  };
  const left = value(numerator);
  const right = value(denominator);
  if (pending && clause.operator === "=") return `Exact ratio of ${left} to ${right} is not used until picked.`;
  if (pending) return `${left} ${clause.operator} ${right} (direction only).`;
  return `${left} divided by ${right} ${clause.operator} ${clause.right.value}×.`;
}

// Use only schema-defined clauses in the executable spec and in saved patterns.
export function executableSpec(draft, pendingIds, catalog) {
  const pending = draft.constraints.filter(({ id }) => pendingIds.includes(id));
  const textById = new Map(draft.constraints.filter((clause) => clause.type === "ratio")
    .map((clause) => [clause.id, describeRatio(clause, pendingIds.includes(clause.id), catalog)]));
  const deferred = new Set(pending.filter(({ operator }) => operator === "=").map(({ id }) => id));
  const seen = new Set();
  const explanations = draft.explanations.filter(({ target_id }) => !deferred.has(target_id))
    .map((entry) => {
      seen.add(entry.target_id);
      return textById.has(entry.target_id) ? { ...entry, text: textById.get(entry.target_id) } : entry;
    });
  for (const [target_id, text] of textById) {
    if (!seen.has(target_id) && !deferred.has(target_id)) explanations.push({ target_id, text });
  }
  const constraints = draft.constraints.filter(({ id }) => !deferred.has(id)).map((clause) =>
    pendingIds.includes(clause.id) ? {
      ...clause, type: "pairwise", left: clause.left.numerator, right: clause.left.denominator,
    } : clause,
  );
  return {
    ...draft, constraints, explanations,
    unresolved: [...draft.unresolved, ...pending.map((clause) => ({
      term: `Ratio ${clause.id}`,
      message: `${describeRatio(clause, true, catalog)} Pick a multiplier to apply a ratio filter.`,
    }))],
  };
}

export function confirmRatio(draft, id, value) {
  return {
    ...draft,
    constraints: draft.constraints.map((clause) => clause.id === id ? {
      ...clause, provenance: "analyst-confirmed",
      right: {
        value,
        alternatives: [...new Set([clause.right.value, ...(clause.right.alternatives ?? [])])]
          .filter((option) => option !== value),
      },
    } : clause),
  };
}

export function makeSpecSearchRecord(interpretation, count, catalog) {
  const { draft, pendingIds, userInput, llmRequest, llmResponse, systemPromptHash } = interpretation;
  const spec = executableSpec(draft, pendingIds, catalog);
  const validation = validateSpec(spec, { catalog, referenceLength: count });
  if (!validation.ok) throw new Error(`Invalid pattern spec: ${validation.errors.join("; ")}`);
  return { mode: "spec", spec, userInput, llmRequest, llmResponse, systemPromptHash };
}

// Block fields each catalog feature is computed from (see FEATURE_CATALOG provenance).
const FEATURE_FIELDS = {
  source: [["source"]],
  progress: [["start_progress", "startProgress"], ["end_progress", "endProgress"]],
  time: [["start_time", "startTime"], ["end_time", "endTime"]],
  semantic_change: [["residual_vector_norm"]],
};

function collectFeatureIds(node, out = new Set()) {
  if (Array.isArray(node)) node.forEach((item) => collectFeatureIds(item, out));
  else if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (key === "feature_id" && typeof value === "string") out.add(value);
      else collectFeatureIds(value, out);
    }
  }
  return out;
}

// Every bundled dataset uses one event-block scheme (README: a block ends when the writer requests
// an AI suggestion or accepts an AI insertion), which is DEFAULT_SEGMENTATION.
export const NORMALIZATION_NOTE = "robust_iqr over the searched dataset (computed at search time)";

// Recorded on every saved pattern (paper App. C.4); excluded ids make the saved result
// set reproducible on the same dataset.
/** @param {Iterable<string>} [excludedSegmentIds] @param {any} [rankingWeights] @param {any} [extra] */
export function buildReproducibility(excludedSegmentIds = [], rankingWeights = null, extra = {}) {
  const {
    spec = null,
    catalog = null,
    segmentation = null,
    excludedExamples = null,
    model = null,
    promptHash = null,
    promptVersion = null,
    threshold = null,
    sessionBestDistances = null,
  } = extra ?? {};
  const normalizedWeights = Array.isArray(rankingWeights)
    ? [...rankingWeights]
    : rankingWeights && typeof rankingWeights === "object"
      ? Object.fromEntries(["s", "p", "sem", "tr"].map((key) => [key, Number(rankingWeights[key]) || 0]))
      : null;
  const catalogVersions = Array.isArray(catalog) && catalog.length ? buildFeatureVersions(catalog) : null;
  const featureVersions = catalogVersions ? { catalog: catalogVersions } : {};
  const normalization = Array.isArray(catalog) && catalog.length
    ? { note: NORMALIZATION_NOTE, features: buildNormalizationConfig(catalog) }
    : NORMALIZATION_NOTE;
  const overlapPolicy = spec
    ? buildOverlapPolicy(spec)
    : "per-session windows overlapping by more than half are merged (lower distance kept)";
  const excluded = [...(excludedSegmentIds ?? [])];
  return {
    // Ranking weights after analyst feedback (App. C.3); re-used so the same order is reproduced.
    rankingWeights: normalizedWeights,
    segmentation: segmentation ?? DEFAULT_SEGMENTATION,
    featureVersions,
    normalization,
    overlapPolicy,
    excludedSegmentIds: excluded,
    excludedExamples: Array.isArray(excludedExamples) ? [...excludedExamples] : excluded,
    threshold: Number.isFinite(threshold) ? threshold : null,
    model: model ?? null,
    promptHash: promptHash ?? null,
    promptVersion: promptVersion ?? null,
    ...(sessionBestDistances ? { sessionBestDistances } : {}),
  };
}

// Custom catalog features whose block column holds no number anywhere in the searched dataset.
// The search is refused with this message instead of silently matching nothing.
/** @param {any} spec @param {any[]} catalog @param {any[][]} sessions */
export function missingFeatureData(spec, catalog, sessions) {
  const found = collectFeatureIds({ a: spec.attributes, c: spec.constraints, s: spec.span.anchors });
  return [...found]
    .filter((id) => !FEATURE_FIELDS[id] && catalog.some((feature) => feature.id === id))
    .filter((id) => !sessions.some((blocks) => blocks.some((block) => Number.isFinite(block?.[id]))))
    .map((id) => `This dataset has no "${id}" values, which the pattern needs.`);
}

const blockHas = (block, names) =>
  names.some((name) => (name === "source" ? block?.[name] != null : Number.isFinite(block?.[name])));

// Decide whether a saved spec can run on another dataset (paper App. C.5). `sampleBlocks` are
// blocks of the target dataset. Nothing is dropped silently: `errors` block reuse, `warnings`
// must be confirmed by the user.
// Omit `sampleBlocks` for same-dataset reuse (only the spec itself is validated).
export function checkSpecCompatibility(saved, { sampleBlocks = null, catalog = null } = {}) {
  const errors = [];
  const warnings = [];
  const spec = saved?.searchSpec?.spec;
  const length = saved?.searchDetail?.data?.length;
  if (saved?.searchSpec?.mode !== "spec" || !spec) {
    return { ok: false, errors: ["This pattern was not saved with a typed specification, so it cannot be re-run."], warnings };
  }
  if (!length || !saved.searchDetail?.data) {
    return { ok: false, errors: ["The saved reference episode is missing."], warnings };
  }
  const activeCatalog = Array.isArray(catalog) ? catalog : loadFeatureCatalog(undefined).catalog;
  const validation = validateSpec(spec, { catalog: activeCatalog, referenceLength: length });
  if (!validation.ok) errors.push(...validation.errors.map((e) => `Specification no longer valid: ${e}`));
  const target = { segmentation: DEFAULT_SEGMENTATION };
  const record = saved.reproducibility ?? saved.artifact;
  const catalogCompat = specCompatibility(spec, activeCatalog, {
    segmentation: record?.segmentation,
    currentSegmentation: target.segmentation,
  });
  if (!catalogCompat.ok) {
    for (const { feature_id, reason } of catalogCompat.problems) {
      if (feature_id === "segmentation" && sampleBlocks) continue;
      errors.push(`${feature_id}: ${reason}`);
    }
  }
  // A derived feature computed with another model or preprocessing may not measure the same thing.
  // The analyst decides, so this is a warning, not an error.
  const savedFeatures = record?.featureVersions?.catalog?.features ?? {};
  for (const id of collectFeatureIds({ a: spec.attributes, c: spec.constraints, s: spec.span.anchors })) {
    const now = activeCatalog.find((feature) => feature.id === id);
    for (const key of ["model", "preprocessing"]) {
      const was = savedFeatures[id]?.[key] ?? "", current = now?.[key] ?? "";
      if (was !== current && (was || current)) {
        warnings.push(`Feature "${id}": ${key} differs (saved "${was || "none"}", this dataset "${current || "none"}").`);
      }
    }
  }
  if (!sampleBlocks) return { ok: errors.length === 0, errors, warnings };

  const features = collectFeatureIds({ a: spec.attributes, c: spec.constraints, s: spec.span.anchors });
  if (!sampleBlocks.length) errors.push("The dataset has no blocks to search.");
  for (const id of features) {
    // A custom catalog feature is read from the block column named by its id.
    const alternatives = FEATURE_FIELDS[id] ?? (activeCatalog.some((feature) => feature.id === id) ? [[id]] : undefined);
    if (!alternatives) { errors.push(`Feature "${id}" is not defined for this dataset.`); continue; }
    for (const names of alternatives) {
      const missing = sampleBlocks.filter((block) => !blockHas(block, names)).length;
      if (sampleBlocks.length && missing === sampleBlocks.length) {
        errors.push(`This dataset has no "${names[0]}" values, which the pattern needs for ${id}.`);
      }
    }
    if (id === "semantic_change" && sampleBlocks.length &&
        sampleBlocks.every((block) => !(Number(block?.residual_vector_norm) > 0))) {
      errors.push("Semantic change is zero in every sampled block of this dataset (residual_vector_norm was not computed).");
    }
  }

  // Segmentation scheme. Only an explicit difference is reported; an unrecorded scheme is not flagged.
  if (record?.segmentation && record.segmentation !== target.segmentation) {
    errors.push(`Segmentation differs: the pattern uses "${record.segmentation}", this dataset uses "${target.segmentation}".`);
  }
  return { ok: errors.length === 0, errors, warnings };
}

export function selectSearchMode(specEnabled, hasSpec, interpretedQuery) {
  if (specEnabled) return hasSpec ? "spec" : "manual";
  return interpretedQuery?.trim() ? "query" : "manual";
}

export function attributeIdsSignature(attributes = []) {
  return JSON.stringify(attributes.map((attribute) => attribute.id));
}

export function prioritySignature(attributes = []) {
  return JSON.stringify(attributes.map((attribute) => [attribute.id, attribute.priority]));
}

export function shouldRerankSpec(prevDraft, nextDraft, rankState) {
  if (!rankState || !nextDraft) return false;
  if (attributeIdsSignature(nextDraft.attributes) !== rankState.attributeIdsSignature) return false;
  const nextPriorities = prioritySignature(nextDraft.attributes);
  const prevPriorities = prevDraft ? prioritySignature(prevDraft.attributes) : rankState.prioritiesSignature;
  return nextPriorities !== prevPriorities;
}

export function createSpecRerankRunner(rankFn) {
  let seq = 0;
  return {
    nextSeq() {
      return ++seq;
    },
    currentSeq() {
      return seq;
    },
    isCurrent(token) {
      return token === seq;
    },
    async run(draft, state, onCommit, token = ++seq) {
      const finalScore = await rankFn(draft, state);
      if (token !== seq) return { committed: false, seq: token };
      await onCommit(finalScore, token);
      return { committed: token === seq, seq: token };
    },
  };
}

export const DEFAULT_SEGMENTATION_ID = DEFAULT_SEGMENTATION;

export function formatDistance(value) {
  if (!Number.isFinite(value)) return "—";
  if (value === 0) return "0";
  if (Math.abs(value) < 0.0001) return value.toExponential(2);
  return String(Number(value.toFixed(4)));
}

export function summarizeThresholdSelection(candidates = [], threshold, removedIds) {
  const removed = removedIds instanceof Set ? removedIds : new Set(removedIds ?? []);
  if (!Number.isFinite(threshold) || threshold < 0) {
    return { valid: false, selected: [], resultCount: 0, sessionIds: [], sessionCount: 0, sessionBestDistances: {} };
  }
  const selected = [];
  const sessionBestDistances = {};
  for (const item of candidates) {
    const segmentId = item?.segmentId;
    if (segmentId && removed.has(segmentId)) continue;
    const distance = item?.distance;
    if (!Number.isFinite(distance) || distance > threshold) continue;
    selected.push(item);
    const sessionId = item?.sessionId ?? item?.id;
    if (sessionId) {
      const prev = sessionBestDistances[sessionId];
      sessionBestDistances[sessionId] = Number.isFinite(prev) ? Math.min(prev, distance) : distance;
    }
  }
  const sessionIds = Object.keys(sessionBestDistances);
  return {
    valid: selected.length > 0,
    selected,
    resultCount: selected.length,
    sessionIds,
    sessionCount: sessionIds.length,
    sessionBestDistances,
  };
}

export function sessionMembershipByThreshold(candidates = [], threshold, removedIds) {
  const eligible = candidates.filter((item) => item?.passesHard !== false);
  return summarizeThresholdSelection(eligible, threshold, removedIds);
}

export function selectResultsByThreshold(results = [], threshold, getDistance = (item) => item?.distance, removedIds) {
  if (!Number.isFinite(threshold) || threshold < 0) return [];
  const removed = removedIds instanceof Set ? removedIds : new Set(removedIds ?? []);
  return results.filter((item) => {
    const segmentId = Array.isArray(item) ? item[0]?.segmentId : item?.segmentId;
    if (segmentId && removed.has(segmentId)) return false;
    const distance = getDistance(item);
    return Number.isFinite(distance) && distance <= threshold;
  });
}

export function countResultsToLoadForThreshold(allResults = [], threshold, getDistance = (item) => item?.distance, removedIds) {
  if (!Number.isFinite(threshold) || threshold < 0) return 0;
  const removed = removedIds instanceof Set ? removedIds : new Set(removedIds ?? []);
  let lastMatchIndex = -1;
  for (let i = 0; i < allResults.length; i++) {
    const item = allResults[i];
    const segmentId = Array.isArray(item) ? item[0]?.segmentId : item?.segmentId;
    if (segmentId && removed.has(segmentId)) continue;
    const distance = getDistance(item);
    if (Number.isFinite(distance) && distance <= threshold) lastMatchIndex = i;
  }
  return lastMatchIndex + 1;
}

export function buildOverlapPolicy(spec) {
  const isVariable = Boolean(spec?.span && spec.span.min_blocks !== spec.span.max_blocks);
  return {
    rule: isVariable ? "same-session-half-of-blocks" : "none-fixed-length",
    maxOverlapFraction: isVariable ? 0.5 : 1,
    keep: "lower-distance",
    description: isVariable
      ? "Consolidate same-session windows overlapping by more than half of their blocks, keeping the lower-distance candidate."
      : "No overlap consolidation for fixed-length spans.",
  };
}

export function buildFeatureVersions(catalog = []) {
  return {
    ids: catalog.map((feature) => feature.id),
    hash: hashPrompt(JSON.stringify(catalog)),
    // Model and preprocessing declared for derived features; compared when the pattern is reused.
    features: Object.fromEntries(catalog.filter((feature) => feature.model || feature.preprocessing)
      .map(({ id, model = "", preprocessing = "" }) => [id, { model, preprocessing }])),
  };
}

export function buildNormalizationConfig(catalog = []) {
  return Object.fromEntries(
    catalog.map((feature) => [feature.id, feature.normalization ?? null]),
  );
}

export function normalizeSavedPattern(record) {
  if (!record || typeof record !== "object") return record;
  const rawRepro = record.reproducibility && typeof record.reproducibility === "object" ? record.reproducibility : {};
  const rawArtifact = record.artifact && typeof record.artifact === "object" ? record.artifact : {};
  const threshold = Number.isFinite(rawRepro.threshold)
    ? rawRepro.threshold
    : Number.isFinite(record.threshold)
      ? record.threshold
      : Number.isFinite(rawArtifact.threshold)
        ? rawArtifact.threshold
        : null;
  const excluded = Array.isArray(rawRepro.excludedSegmentIds)
    ? rawRepro.excludedSegmentIds
    : Array.isArray(rawRepro.excludedExamples)
      ? rawRepro.excludedExamples
      : Array.isArray(rawArtifact.excludedExamples)
        ? rawArtifact.excludedExamples
        : [];
  const reproducibility = {
    ...rawRepro,
    overlapPolicy: rawRepro.overlapPolicy ?? rawArtifact.overlapPolicy ?? null,
    segmentation: rawRepro.segmentation ?? rawArtifact.segmentation ?? null,
    featureVersions: rawRepro.featureVersions ?? rawArtifact.featureVersions ?? null,
    normalization: rawRepro.normalization ?? rawArtifact.normalization ?? null,
    excludedSegmentIds: [...excluded],
    excludedExamples: Array.isArray(rawRepro.excludedExamples) ? [...rawRepro.excludedExamples] : [...excluded],
    threshold,
    model: rawRepro.model ?? rawArtifact.model ?? null,
    promptHash: rawRepro.promptHash ?? rawArtifact.promptHash ?? record.searchSpec?.systemPromptHash ?? null,
    promptVersion: rawRepro.promptVersion ?? rawArtifact.promptVersion ?? record.searchSpec?.spec?.schema_version ?? null,
    rankingWeights: rawRepro.rankingWeights ?? (Array.isArray(rawArtifact.weights) ? [...rawArtifact.weights] : null),
    rankingHistory: "rankingHistory" in rawRepro ? rawRepro.rankingHistory : null,
  };
  return { ...record, reproducibility };
}
