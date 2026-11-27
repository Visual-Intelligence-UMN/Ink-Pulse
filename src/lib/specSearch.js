import { bindAnchors, evaluateSpec, validateSpec } from "./patternSpec.js";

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
