import { bindAnchors, DEFAULT_SEGMENTATION, evaluateSpec, validateSpec } from "./patternSpec.js";
import { hashPrompt, SPEC_PROMPT_HASH } from "./interpreterPrompt.js";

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
    rule: isVariable ? "same-session-half-min-length" : "none-fixed-length",
    maxOverlapFraction: isVariable ? 0.5 : 1,
    keep: "lower-distance",
    description: isVariable
      ? "Consolidate same-session windows overlapping by more than half of the shorter window, keeping the lower-distance candidate."
      : "No overlap consolidation for fixed-length spans.",
  };
}

export function buildFeatureVersions(catalog = []) {
  return {
    ids: catalog.map((feature) => feature.id),
    hash: hashPrompt(JSON.stringify(catalog)),
  };
}

export function buildNormalizationConfig(catalog = []) {
  return Object.fromEntries(
    catalog.map((feature) => [feature.id, feature.normalization ?? null]),
  );
}

export function buildSavedArtifact({
  spec = null,
  catalog = [],
  segmentation = DEFAULT_SEGMENTATION_ID,
  excludedExamples = [],
  model = null,
  promptHash = SPEC_PROMPT_HASH,
  weights = null,
} = {}) {
  return {
    overlapPolicy: buildOverlapPolicy(spec),
    segmentation,
    featureVersions: buildFeatureVersions(catalog),
    normalization: buildNormalizationConfig(catalog),
    excludedExamples: Array.isArray(excludedExamples) ? [...excludedExamples] : [],
    model: model ?? null,
    promptHash: promptHash ?? SPEC_PROMPT_HASH,
    promptVersion: spec?.schema_version ?? "1.0",
    weights: Array.isArray(weights) ? [...weights] : null,
  };
}

export function normalizeSavedPattern(record) {
  if (!record || typeof record !== "object") return record;
  const threshold = Number.isFinite(record.threshold) ? record.threshold : null;
  const rawArtifact = record.artifact && typeof record.artifact === "object" ? record.artifact : {};
  const artifact = {
    overlapPolicy: rawArtifact.overlapPolicy ?? null,
    segmentation: rawArtifact.segmentation ?? null,
    featureVersions: rawArtifact.featureVersions ?? null,
    normalization: rawArtifact.normalization ?? null,
    excludedExamples: Array.isArray(rawArtifact.excludedExamples) ? rawArtifact.excludedExamples : [],
    model: rawArtifact.model ?? null,
    promptHash: rawArtifact.promptHash ?? record.searchSpec?.systemPromptHash ?? null,
    promptVersion: rawArtifact.promptVersion ?? record.searchSpec?.spec?.schema_version ?? null,
    weights: Array.isArray(rawArtifact.weights) ? rawArtifact.weights : null,
  };
  return { ...record, threshold, artifact };
}
