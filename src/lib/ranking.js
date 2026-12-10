import { loadFeatureCatalog } from "./interpreterPrompt.js";
import { isSourceOrderAttribute } from "./patternSpec.js";

// Similarity ranking, shared by routes/+page.svelte and workers/rankWorker.js
// (and by the offline test script in the rebuttal workspace).
//
// Follows paper App. C.2: every ranked feature is put in [0, 1] before weighting, so no
// feature's measurement unit can dominate the ranking.
//   - s   (source)   : categorical, user = 1, AI = 0 (a mismatch costs 1).
//   - p   (progress) : per-block progress delta, robustly scaled with the dataset median/IQR.
//   - sem (semantic) : per-block semantic change, robustly scaled with the dataset median/IQR.
//   - tr  (trend)    : least-squares slope of semantic change across the window's blocks,
//                      robustly scaled with the median/IQR of all same-length windows.
// In this legacy vector path time is not ranked and stays a hard constraint in findSegments()
// (+page.svelte). Typed specs do rank time, as a block's share of the session's writing time
// (see normalizeBlockValue below).
//
// Distance = sum over features of weight * (mean squared difference over the feature's
// elements). Active weights sum to 1, keeping the combined distance in [0, 1].
//
// Units of the inputs:
//   candidate blocks (segment_results data): start/end_progress in 0-1.
//   reference blocks (the user's selection): progress in percent (0-100);
//     bar chart sends startProgress/endProgress, line chart sends start_progress/end_progress.

export const RANKED_FEATURES = ["s", "p", "sem", "tr"];

// Typed specs compare one normalized descriptor per attribute, not legacy vectors.
const delta = (end, start) => Number.isFinite(end) && Number.isFinite(start) ? end - start : NaN;
export const specSessionSpan = (blocks) => delta(blocks?.at(-1)?.end_time, blocks?.[0]?.start_time);
const lookup = (entries, key) => entries instanceof Map ? entries.get(key) : entries?.[key];

// Only features present in the reference participate in a manual search.
export function initialWeights(currentVector) {
  const active = RANKED_FEATURES.filter((key) =>
    Array.isArray(currentVector?.[key]) && currentVector[key].length > 0,
  );
  return Object.fromEntries([
    ["t", 0],
    ...RANKED_FEATURES.map((key) => [key, active.includes(key) ? 1 / active.length : 0]),
  ]);
}

// Re-apply saved (feedback-updated) weights to a new search. Features absent from the
// reference stay at 0 and the rest are renormalized; falls back to the equal start weights.
export function restoreWeights(saved, currentVector) {
  const base = initialWeights(currentVector);
  if (!saved || typeof saved !== "object") return base;
  const active = RANKED_FEATURES.filter((key) => base[key] > 0);
  const value = (key) => (Number.isFinite(Number(saved[key])) ? Math.max(0, Number(saved[key])) : 0);
  const total = active.reduce((sum, key) => sum + value(key), 0);
  if (!(total > 0)) return base;
  return Object.fromEntries([
    ["t", 0],
    ...RANKED_FEATURES.map((key) => [key, active.includes(key) ? value(key) / total : 0]),
  ]);
}

// Appendix C.3: only explicitly kept examples and the reference are positives.
// Inactive features remain at zero instead of receiving the epsilon floor.
export function updateWeights(weights, reference, rejected, kept = []) {
  if (!rejected.length) return { ...weights };
  const next = { ...weights, t: 0 };
  const active = RANKED_FEATURES.filter((key) =>
    weights[key] > 0 && Array.isArray(reference[key]) && reference[key].length > 0,
  );
  for (const key of RANKED_FEATURES) {
    if (!active.includes(key)) {
      next[key] = 0;
      continue;
    }
    const distances = (examples) => examples
      .filter((example) => Array.isArray(example[key]))
      .map((example) => featureDistance(example[key], reference[key]))
      .sort((a, b) => a - b);
    const negatives = distances(rejected);
    if (!negatives.length) continue;
    const positives = distances([reference, ...kept]);
    const separation = Math.max(0,
      quantileSorted(negatives, 0.5) - quantileSorted(positives, 0.5),
    );
    next[key] = 0.75 * weights[key] + 0.25 * (separation + 1e-6);
  }
  const total = active.reduce((sum, key) => sum + next[key], 0);
  for (const key of active) next[key] /= total;
  return next;
}

// Preserve every item preceding the rejected candidate, then rank the entire tail
// (including candidates not loaded into the UI yet). Previously rejected IDs stay out.
export function rerankCandidates(orderedIds, rejectedId, vectors, reference, weights, excludedIds = new Set()) {
  const index = orderedIds.indexOf(rejectedId);
  if (index < 0) return orderedIds.filter((id) => !excludedIds.has(id));
  const excluded = new Set([...excludedIds, rejectedId]);
  const prefix = orderedIds.slice(0, index).filter((id) => !excluded.has(id));
  const byId = new Map(vectors.map((vector) => [vector.segmentId, vector]));
  const tail = orderedIds.slice(index + 1).filter((id) => !excluded.has(id));
  const scored = tail.map((id, order) => ({
    id,
    order,
    score: byId.has(id) ? rankingDistance(byId.get(id), reference, weights) : Infinity,
  }));
  scored.sort((a, b) => (a.score - b.score) || (a.order - b.order));
  return [...prefix, ...scored.map(({ id }) => id)];
}

const BUILT_IN_FEATURES = ["source", "progress", "semantic_change", "time"];
const isCustomFeature = ({ id, value_type, normalization }) =>
  !BUILT_IN_FEATURES.includes(id) && value_type === "number" && normalization === "robust_iqr";

// A custom feature is read from the block column named by its id.
const customValue = (block, id) => typeof block?.[id] === "number" ? block[id] : NaN;

/** @param {any[][]} sessions @param {any[]} [catalog] */
export function computeSpecStats(sessions, catalog = []) {
  const progress = [], semantic = [];
  const custom = catalog.filter(isCustomFeature).map(({ id }) => ({ id, values: /** @type {number[]} */ ([]) }));
  for (const blocks of sessions) {
    for (const b of blocks) {
      progress.push(delta(b?.end_progress, b?.start_progress));
      semantic.push(b?.residual_vector_norm);
      for (const { id, values } of custom) values.push(customValue(b, id));
    }
  }
  return {
    progress: medianIqr(progress),
    semantic_change: medianIqr(semantic),
    ...Object.fromEntries(custom.map(({ id, values }) => [id, medianIqr(values)])),
  };
}

/** @param {string} featureId @param {any} block @param {any} [ctx] */
export function normalizeBlockValue(featureId, block, ctx = {}) {
  if (featureId === "time") {
    const duration = delta(block?.end_time, block?.start_time);
    if (!Number.isFinite(duration)) return null;
    const span = ctx.sessionSpan ?? specSessionSpan(ctx.sessionBlocks);
    return Number.isFinite(span) && span > 0 ? clamp01(duration / span) : 0;
  }
  const raw = featureId === "progress" ? delta(block?.end_progress, block?.start_progress)
    : featureId === "semantic_change" ? block?.residual_vector_norm : customValue(block, featureId);
  const scaled = Number.isFinite(raw) ? robustScale(raw, ctx.stats?.[featureId]) : null;
  return Number.isFinite(scaled) ? scaled : null;
}

function writerOrderDistance(blocks, referenceSources) {
  const known = (writer) => writer === "user" || writer === "api";
  if (!referenceSources?.every(known) || !blocks.every((block) => known(block?.source))) return null;
  const row = [0, ...referenceSources.map((_, i) => i + 1)];
  // Keep one Levenshtein row; the saved diagonal is used for substitution.
  for (const { source } of blocks) {
    let diagonal = row[0]++;
    for (let j = 1; j < row.length; j++) {
      const above = row[j];
      row[j] = Math.min(above + 1, row[j - 1] + 1, diagonal + Number(source !== referenceSources[j - 1]));
      diagonal = above;
    }
  }
  return row.at(-1) / (Math.max(blocks.length, referenceSources.length) || 1);
}

/** @param {any} attr @param {any[]} blocks @param {any} [ctx] */
export function attributeDescriptor(attr, blocks, ctx = {}) {
  if (isSourceOrderAttribute(attr)) return writerOrderDistance(blocks, ctx.referenceSources);
  const { scope, feature_id: feature } = attr;
  const trend = attr.expected?.trend;
  if (!trend && !scope.window) {
    const offset = scope.offset ?? lookup(ctx.anchorOffsets, scope.anchor_id);
    return normalizeBlockValue(feature, blocks[offset], ctx);
  }
  const values = [];
  for (const block of blocks) {
    if (scope.source && block?.source !== scope.source) continue;
    const value = normalizeBlockValue(feature, block, ctx);
    if (Number.isFinite(value)) values.push(value);
  }
  if (trend) return values.length < 2 ? null : clamp01(0.5 + slope(values) * (values.length - 1) / 2);
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

const isNumericDescriptor = (catalog, feature) => catalog.some(({ id, role, value_type }) =>
  id === feature && role === "descriptor" && value_type === "number");

export function fallbackAttributes(n, catalog = loadFeatureCatalog(undefined).catalog) {
  if (!(n > 0)) return [];
  const make = (id, feature_id, scope, expected) => ({
    id, feature_id, scope, expected, priority: "secondary", provenance: "system-default",
  });
  const enabled = (feature) => isNumericDescriptor(catalog, feature);
  const perBlock = (feature) => enabled(feature) ? Array.from({ length: n }, (_, offset) =>
    make(`${feature}_${offset}`, feature, { offset }, { value: 0 })) : [];
  const trend = enabled("semantic_change")
    ? [make("semantic_trend", "semantic_change", { window: true }, { trend: "increasing" })] : [];
  return [...perBlock("progress"), ...perBlock("semantic_change"), ...trend, ...perBlock("time")];
}

export function specWeights(spec, catalog = loadFeatureCatalog(undefined).catalog, referenceLength = 1) {
  const attributes = (spec?.attributes ?? []).filter((attr) =>
    (attr.priority === "primary" || attr.priority === "secondary") &&
    (attr.feature_id === "source" ? isSourceOrderAttribute(attr) : isNumericDescriptor(catalog, attr.feature_id)));
  if (attributes.length) {
    // Priority is set per feature (the interface shows one row per feature): a Primary feature gets
    // twice the share of a Secondary one however many attributes describe it, and that share is split
    // evenly among the feature's attributes.
    const unitOf = ({ priority }) => priority === "primary" ? 2 : 1;
    const byFeature = new Map();
    for (const attr of attributes) {
      const group = byFeature.get(attr.feature_id) ?? [];
      group.push(attr);
      byFeature.set(attr.feature_id, group);
    }
    const raw = attributes.map((attr) => {
      const group = byFeature.get(attr.feature_id);
      const groupUnits = group.some((entry) => entry.priority === "primary") ? 2 : 1;
      const groupRaw = group.reduce((sum, entry) => sum + unitOf(entry), 0);
      return unitOf(attr) / groupRaw * groupUnits;
    });
    const total = raw.reduce((a, b) => a + b, 0);
    return { attributes, weights: raw.map((w) => w / total), isFallback: false };
  }
  const fallback = fallbackAttributes(referenceLength, catalog);
  const isTrend = ({ expected }) => "trend" in expected;
  const groupWeight = 1 / (fallback.filter((attr) => isTrend(attr) || attr.scope.offset === 0).length || 1);
  return { attributes: fallback, weights: fallback.map((attr) =>
    isTrend(attr) ? groupWeight : groupWeight / referenceLength), isFallback: true };
}

export function specAttributeDistances(candDesc, refDesc) {
  if (!Array.isArray(refDesc)) return [];
  return refDesc.map((refVal, i) =>
    Number.isFinite(refVal) ? (Number.isFinite(candDesc?.[i]) ? Math.abs(candDesc[i] - refVal) : 1) : 0,
  );
}

export function specDistance(candDesc, refDesc, weights) {
  return weights.reduce((sum, weight, i) => sum + (Number.isFinite(refDesc[i]) ? weight *
    (Number.isFinite(candDesc[i]) ? Math.abs(candDesc[i] - refDesc[i]) : 1) : 0), 0);
}

const isLockedIndex = (locked, i) => {
  if (!locked) return false;
  if (locked instanceof Set) return locked.has(i);
  return Boolean(locked[i]);
};

// Paper App. C.3: K = kept results + reference (0 distance), N = rejected results.
export function updateFeedbackWeights(
  weights,
  keptDistances = [],
  rejectedDistances = [],
  { eta = 0.25, eps = 1e-6, locked = undefined } = {},
) {
  if (!Array.isArray(weights) || weights.length === 0) return [];
  if (!Array.isArray(rejectedDistances) || rejectedDistances.length === 0) return weights.slice();
  const m = weights.length;
  const raw = new Array(m);
  const out = new Array(m);
  let lockedSum = 0;
  const unlocked = [];

  for (let i = 0; i < m; i++) {
    const w = Math.max(0, Number(weights[i]) || 0);
    if (isLockedIndex(locked, i)) {
      out[i] = w;
      lockedSum += w;
      continue;
    }
    const kVals = [0];
    for (const d of keptDistances) {
      if (Number.isFinite(d?.[i])) kVals.push(d[i]);
    }
    kVals.sort((a, b) => a - b);
    const medK = quantileSorted(kVals, 0.5);

    const nVals = [];
    for (const d of rejectedDistances) {
      if (Number.isFinite(d?.[i])) nVals.push(d[i]);
    }
    nVals.sort((a, b) => a - b);
    const medN = nVals.length ? quantileSorted(nVals, 0.5) : 0;

    const s = Math.max(0, medN - medK);
    raw[i] = (1 - eta) * w + eta * (s + eps);
    unlocked.push(i);
  }

  if (unlocked.length === 0) return out;
  const remaining = Math.max(0, 1 - lockedSum);
  const unlockedSum = unlocked.reduce((sum, i) => sum + raw[i], 0);
  for (const i of unlocked) {
    out[i] = unlockedSum > 0 ? raw[i] * (remaining / unlockedSum) : remaining / unlocked.length;
  }
  return out;
}

export function applyGroupManualWeight(weights, groupIndices, newGroupWeight, locked) {
  if (!Array.isArray(weights) || weights.length === 0) return [];
  const m = weights.length;
  const groupSet = new Set(groupIndices);
  const editableInGroup = [];
  const otherUnlocked = [];
  let otherLockedSum = 0;

  for (let i = 0; i < m; i++) {
    const w = Math.max(0, Number(weights[i]) || 0);
    if (isLockedIndex(locked, i)) {
      otherLockedSum += w;
    } else if (groupSet.has(i)) {
      editableInGroup.push(i);
    } else {
      otherUnlocked.push(i);
    }
  }
  if (editableInGroup.length === 0) return weights.slice();

  const maxAllowed = Math.max(0, 1 - otherLockedSum);
  const requested = Math.min(maxAllowed, Math.max(0, Number(newGroupWeight) || 0));
  const targetGroupSum = otherUnlocked.length === 0 ? maxAllowed : requested;
  const remaining = Math.max(0, maxAllowed - targetGroupSum);

  const out = weights.map((w) => Math.max(0, Number(w) || 0));
  const groupCurSum = editableInGroup.reduce((sum, i) => sum + out[i], 0);
  for (const i of editableInGroup) {
    out[i] = groupCurSum > 0 ? out[i] * (targetGroupSum / groupCurSum) : targetGroupSum / editableInGroup.length;
  }
  const otherCurSum = otherUnlocked.reduce((sum, i) => sum + out[i], 0);
  for (const i of otherUnlocked) {
    out[i] = otherCurSum > 0 ? out[i] * (remaining / otherCurSum) : remaining / otherUnlocked.length;
  }
  return out;
}

export function pushWeightHistory(history, weights) {
  return [...(history ?? []), [...weights]];
}

export function popWeightHistory(history) {
  if (!Array.isArray(history) || history.length === 0) {
    return { previous: null, history: [] };
  }
  return {
    previous: [...history[history.length - 1]],
    history: history.slice(0, -1),
  };
}

/** @param {any[]} candidates @param {any[]} referenceBlocks @param {any} spec @param {any} [options] @returns {[any, number][]} */
export function rankSpecCandidates(candidates, referenceBlocks, spec, options = {}) {
  const { catalog, stats, referenceSessionSpan, referenceSessionBlocks, sessionSpans, descriptorCache } = options;
  const { attributes, weights: defaultWeights } = specWeights(spec, catalog, referenceBlocks.length);
  const weights = Array.isArray(options.weights) && options.weights.length === attributes.length
    ? options.weights
    : defaultWeights;
  if (!weights.length) return candidates.map(({ segmentId }) => /** @type {[any, number]} */ ([segmentId, 0]));
  const refAnchors = options.anchorOffsets ?? new Map((spec?.span?.anchors ?? []).map(({ id, offset }) => [id, offset]));
  const referenceSources = referenceBlocks.map((block) => block?.source);
  const describe = (blocks, sessionSpan, anchorOffsets = refAnchors) =>
    attributes.map((attr) => attributeDescriptor(attr, blocks, { stats, anchorOffsets, sessionSpan, referenceSources }));
  // The page owns this cache per search; only priorities change when it is reused.
  const ref = descriptorCache?.ref ?? describe(referenceBlocks, referenceSessionSpan ?? specSessionSpan(referenceSessionBlocks));
  if (ref.some((value) => value == null)) console.warn("Missing reference ranking descriptor; its distance term is zero.");
  const rows = descriptorCache?.rows ?? candidates.map((candidate) => describe(candidate.blocks,
    candidate.sessionSpan ?? lookup(sessionSpans, candidate.sessionId),
    candidate.anchorOffsets ?? lookup(options.candidateAnchorOffsets, candidate.segmentId)));
  if (descriptorCache) Object.assign(descriptorCache, { ref, rows });
  // Stable sort preserves the original candidate enumeration on exact ties.
  return candidates.map(({ segmentId }, i) => /** @type {[any, number]} */ ([segmentId, specDistance(rows[i], ref, weights)]))
    .sort((a, b) => a[1] - b[1]);
}

export function hasActiveWeights(weights = {}) {
  return RANKED_FEATURES.some((key) => (weights?.[key] ?? 1) > 0);
}

// x' = clamp(0.5 + (x - median) / (IQR_SPAN * IQR), 0, 1):
// the median maps to 0.5 and median +/- 2 IQR map to 1 / 0; values further out are clipped.
const IQR_SPAN = 4;

const clamp01 = (x) => Math.min(1, Math.max(0, x));

// ---------- statistics ----------

// Linear-interpolated quantile of an already sorted numeric array.
function quantileSorted(sorted, q) {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function medianIqr(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const q1 = quantileSorted(sorted, 0.25);
  const q3 = quantileSorted(sorted, 0.75);
  return { median: quantileSorted(sorted, 0.5), iqr: q3 - q1 };
}

// Robust scaling into [0, 1]. If the IQR is 0 (no spread), every value maps to 0.5,
// so the feature cannot separate candidates and adds nothing to the distance.
export function robustScale(x, stat) {
  const v = Number(x);
  if (!Number.isFinite(v) || !stat || !(stat.iqr > 0)) return 0.5;
  return clamp01(0.5 + (v - stat.median) / (IQR_SPAN * stat.iqr));
}

// Least-squares slope of values against their index (0, 1, 2, ...). 0 for < 2 values.
export function slope(values) {
  const ys = values.map(Number);
  const n = ys.length;
  if (n < 2 || ys.some((y) => !Number.isFinite(y))) return 0;
  const meanX = (n - 1) / 2;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (i - meanX) * (ys[i] - meanY);
    den += (i - meanX) ** 2;
  }
  return num / den;
}

// A session's block array, whatever shape the stored JSON has (same rule as +page.svelte).
export function blocksOf(data) {
  if (Array.isArray(data)) return data;
  return data?.chartData || data?.totalSimilarityData || [];
}

// Dataset statistics used for robust scaling.
// sessions: array of block arrays (one per session, segment_results format).
// windowSize: number of blocks in the searched pattern (trend slopes depend on it).
export function computeRankingStats(sessions, windowSize) {
  const progress = [];
  const semantic = [];
  const slopes = [];
  for (const blocks of sessions) {
    for (const b of blocks) {
      progress.push(b.end_progress - b.start_progress);
      semantic.push(Number(b.residual_vector_norm));
    }
    for (let i = 0; i + windowSize <= blocks.length; i++) {
      slopes.push(
        slope(blocks.slice(i, i + windowSize).map((b) => b.residual_vector_norm)),
      );
    }
  }
  return { p: medianIqr(progress), sem: medianIqr(semantic), tr: medianIqr(slopes) };
}

// ---------- distance ----------

// Mean squared difference of two [0, 1] arrays. Positions present in only one array,
// or with a non-numeric value, count as the maximum difference (1).
export function featureDistance(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return 0;
  const n = Math.max(a.length, b.length);
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    if (i >= a.length || i >= b.length) {
      sum += 1;
      continue;
    }
    const d = Number(a[i]) - Number(b[i]);
    sum += Number.isFinite(d) ? d * d : 1;
  }
  return sum / n;
}

// Only RANKED_FEATURES count; other keys on the vector (id, segmentId) are ignored.
export function rankingDistance(item, ref, weights = {}) {
  let score = 0;
  for (const key of RANKED_FEATURES) {
    if (!(key in item) || !(key in ref)) continue;
    score += (weights[key] ?? 1) * featureDistance(item[key], ref[key]);
  }
  return score;
}

// Returns [[segmentId, score], ...] sorted by ascending distance (most similar first).
export function rankVectors(patternVectors, currentVector, weights = {}) {
  if (!hasActiveWeights(weights)) {
    return patternVectors.map((item) => [item.segmentId, 0]);
  }
  const result = patternVectors.map((item) => [
    item.segmentId,
    rankingDistance(item, currentVector, weights),
  ]);
  result.sort((a, b) => a[1] - b[1]);
  return result;
}

// Ranks candidates across worker chunks. Typed-spec searches merge by chunk index for
// deterministic tie-breaking; manual and legacy SQL searches append in completion order.
export function rankVectorsInWorkers(
  patternVectors,
  currentVector,
  weights,
  createWorker,
  { threadCount = 4, deterministic = false } = {},
) {
  const chunkSize = Math.ceil(patternVectors.length / threadCount);
  let completed = 0;
  const allResults = [];
  const chunkResults = deterministic ? Array.from({ length: threadCount }, () => []) : null;

  return new Promise((resolve, reject) => {
    for (let i = 0; i < threadCount; i++) {
      const chunk = patternVectors.slice(i * chunkSize, (i + 1) * chunkSize);
      if (chunk.length === 0) {
        completed++;
        if (completed === threadCount) {
          const merged = deterministic ? chunkResults.flat() : allResults;
          merged.sort((a, b) => a[1] - b[1]);
          resolve(merged);
        }
        continue;
      }
      const worker = createWorker();
      worker.postMessage({
        patternVectors: chunk,
        currentVector,
        weights,
      });
      worker.onmessage = (e) => {
        if (deterministic) {
          chunkResults[i] = e.data;
        } else {
          allResults.push(...e.data);
        }
        completed++;
        worker.terminate();
        if (completed === threadCount) {
          const merged = deterministic ? chunkResults.flat() : allResults;
          merged.sort((a, b) => a[1] - b[1]);
          resolve(merged);
        }
      };
      worker.onerror = (err) => {
        reject(err);
      };
    }
  });
}

// ---------- vectors ----------
// checks: the same object as in +page.svelte, e.g. checks.source = [isOn, expectedSources].
// stats:  output of computeRankingStats() for the searched dataset.

// Vector for a candidate window (segment_results blocks, progress in 0-1).
export function buildCandidateVector(segment, checks, stats) {
  const vector = {};
  if (checks.source[0]) {
    vector.s = segment.map((b) => (b.source?.toLowerCase() === "user" ? 1 : 0));
  }
  if (checks.progress[0]) {
    vector.p = segment.map((b) =>
      robustScale(b.end_progress - b.start_progress, stats.p),
    );
  }
  if (checks.semantic[0]) {
    vector.sem = segment.map((b) => robustScale(b.residual_vector_norm, stats.sem));
  }
  if (checks.trend[0]) {
    vector.tr = [robustScale(slope(segment.map((b) => b.residual_vector_norm)), stats.tr)];
  }
  return vector;
}

// Vector for the user's selected reference blocks (progress in percent, see top).
export function buildReferenceVector(items, checks, stats) {
  const vector = {};
  if (checks.source[0]) {
    // Expected sources come from the selection (checks.source[1]), as before.
    vector.s = items.map((_, i) => (checks.source[1][i] === "user" ? 1 : 0));
  }
  if (checks.progress[0]) {
    vector.p = items.map((b) => {
      const start = b.startProgress ?? b.start_progress;
      const end = b.endProgress ?? b.end_progress;
      return robustScale((end - start) / 100, stats.p);
    });
  }
  if (checks.semantic[0]) {
    vector.sem = items.map((b) => robustScale(b.residual_vector_norm, stats.sem));
  }
  if (checks.trend[0]) {
    vector.tr = [robustScale(slope(items.map((b) => b.residual_vector_norm)), stats.tr)];
  }
  return vector;
}
