<script>
  import { createEventDispatcher, tick } from "svelte";
  import { confirmRatio } from "../lib/specSearch.js";
  import { specWeights } from "../lib/ranking.js";
  import { setNearbyLengths } from "../lib/patternSpec.js";

  /** @type {any} */
  export let interpretation = null;
  export let disabled = false;
  export let featureCatalog;
  export let isEdited = false;
  /** @type {any} */
  export let weightState = null;
  const dispatch = createEventDispatcher();
  $: draft = interpretation?.draft;
  $: pendingIds = interpretation?.pendingIds ?? [];
  $: explanations = new Map((draft?.explanations ?? []).map(({ target_id, text }) => [target_id, text]));
  $: anchorsById = new Map((draft?.span?.anchors ?? []).map((anchor, i) => [anchor.id, i + 1]));

  let customRatioId = null;
  let customRatioValue = undefined;
  let lastDraftSource = null;

  $: {
    const sourceKey = interpretation ? `${interpretation.llmResponse ?? ""}::${interpretation.userInput ?? ""}` : null;
    if (sourceKey !== lastDraftSource) {
      lastDraftSource = sourceKey;
      customRatioId = null;
    }
  }
  $: if (!draft) customRatioId = null;

  function update(nextDraft, nextPendingIds = interpretation.pendingIds, editedLengths = false) {
    dispatch("specState", { ...interpretation, draft: nextDraft, pendingIds: nextPendingIds, editedLengths });
  }

  function changeLengths(event) {
    if (disabled) return;
    update(setNearbyLengths(draft, interpretation.reference.length, event.currentTarget.checked), pendingIds, true);
  }

  function removeConstraints(ids) {
    if (disabled) return;
    const idSet = new Set(Array.isArray(ids) ? ids : [ids]);
    if (customRatioId && idSet.has(customRatioId)) customRatioId = null;
    update({
      ...draft,
      constraints: draft.constraints.filter((clause) => !idSet.has(clause.id)),
      explanations: draft.explanations.filter(({ target_id }) => !idSet.has(target_id)),
    }, pendingIds.filter((pendingId) => !idSet.has(pendingId)));
  }

  // Dropping the required events also drops the rules and ranking attributes that point at them.
  const mentionsAnchor = (value, ids) => Boolean(value) && typeof value === "object" &&
    Object.entries(value).some(([key, inner]) => (key === "anchor_id" && ids.has(inner)) || mentionsAnchor(inner, ids));

  function removeEvents() {
    if (disabled) return;
    const ids = new Set(draft.span.anchors.map(({ id }) => id));
    const constraints = draft.constraints.filter((clause) => !mentionsAnchor(clause, ids));
    const attributes = draft.attributes.filter((attr) => !mentionsAnchor(attr, ids));
    const kept = new Set([...constraints, ...attributes].map(({ id }) => id));
    update({
      ...draft,
      span: { ...draft.span, anchors: [], gaps: [] },
      constraints,
      attributes,
      explanations: draft.explanations.filter(({ target_id }) => kept.has(target_id)),
    }, pendingIds.filter((pendingId) => kept.has(pendingId)));
  }

  function setGroupPriority(group, nextPriority) {
    if (disabled || (!group.mixed && group.priority === nextPriority)) return;
    update({
      ...draft,
      attributes: draft.attributes.map((entry) =>
        group.ids.includes(entry.id) ? { ...entry, priority: nextPriority } : entry,
      ),
    });
  }

  // Drops every ranking attribute of this feature, with its explanation. The remaining weights are rebuilt.
  function removeRanking(group) {
    if (disabled) return;
    const idSet = new Set(group.ids);
    update({
      ...draft,
      attributes: draft.attributes.filter((entry) => !idSet.has(entry.id)),
      explanations: draft.explanations.filter(({ target_id }) => !idSet.has(target_id)),
    }, pendingIds.filter((pendingId) => !idSet.has(pendingId)));
  }

  function changeMultiplier(id, value) {
    if (disabled || !Number.isFinite(value)) return;
    update(confirmRatio(draft, id, value), pendingIds.filter((pendingId) => pendingId !== id));
  }

  function handleRatioSelect(id, event) {
    if (disabled) return;
    const raw = event.currentTarget.value;
    if (raw === "__custom__") {
      customRatioValue = undefined;
      customRatioId = id;
      return;
    }
    customRatioId = null;
    changeMultiplier(id, Number(raw));
  }

  function applyCustomRatio(id) {
    if (disabled || !Number.isFinite(customRatioValue) || customRatioValue <= 0) return;
    changeMultiplier(id, customRatioValue);
    customRatioId = null;
  }

  const OP_SYMBOL = { "=": "=", "<": "<", "<=": "≤", ">": ">", ">=": "≥" };
  const FEATURE_LABELS = {
    source: "Author",
    progress: "Writing progress",
    semantic_change: "Semantic change",
    time: "Duration",
  };

  function sourceLabel(value) {
    if (value === "user") return "Human";
    if (value === "api") return "AI";
    return String(value ?? "");
  }

  function formatOp(op) {
    return OP_SYMBOL[op] ?? op;
  }

  const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumSignificantDigits: 21, useGrouping: false });
  function formatValue(featureId, value) {
    if (featureId === "source") return sourceLabel(value);
    if (!Number.isFinite(value)) return String(value ?? "");
    if (featureId === "progress" && value >= 0 && value <= 1) return percent.format(value);
    return featureId === "time" ? `${value}s` : String(value);
  }

  function formatEvent(event, eventMap, label) {
    const ordinal = event.selector === "last-matching" ? "Last" : "First";
    const pred = event.predicate;
    const match = formatPredicate(pred, label);
    const previous = eventMap.get(event.after);
    const after = previous ? ` after event ${previous}` : "";
    return `Event ${eventMap.get(event.id)}: ${ordinal} ${pred.feature_id === "source" && pred.operator === "=" ? match : `block with ${match}`}${after}`;
  }

  function formatBlockRef(ref, anchorMap, lineStart = false) {
    if (Number.isInteger(ref?.offset)) return `Block ${ref.offset + 1}`;
    const event = anchorMap.get(ref?.anchor_id);
    return event ? `${lineStart ? "Event" : "event"} ${event}` : "block";
  }

  $: featureLabel = (id) => featureCatalog?.find((entry) => entry.id === id)?.label?.trim() || FEATURE_LABELS[id] || "Feature";

  function formatFeatureRef(ref, defaultFeature, anchorMap, label) {
    const blockText = formatBlockRef(ref, anchorMap);
    const featureId = ref?.feature_id ?? defaultFeature;
    if (featureId !== defaultFeature) {
      return `${label(featureId)} at ${blockText}`;
    }
    return blockText;
  }

  function formatPredicate(pred, label) {
    if (!pred) return "";
    if (pred.feature_id === "source" && pred.operator === "=") {
      return `${sourceLabel(pred.value)} block`;
    }
    return `${label(pred.feature_id)} ${formatOp(pred.operator)} ${formatValue(pred.feature_id, pred.value)}`;
  }

  function formatConstraint(clause, anchorMap, label) {
    const feat = label(clause.feature_id);
    const op = formatOp(clause.operator);
    switch (clause.type) {
      case "source": {
        if (clause.left?.sequence) {
          const seq = Array.isArray(clause.right?.sources)
            ? clause.right.sources.map(sourceLabel).join(" → ")
            : "matches reference";
          return `Author order: ${seq}`;
        }
        return `${formatBlockRef(clause.left, anchorMap, true)} ${clause.operator === "=" ? "is" : op} ${sourceLabel(clause.right?.value)}`;
      }
      case "scalar":
        return `${feat} at ${formatBlockRef(clause.left, anchorMap)} ${op} ${formatValue(clause.feature_id, clause.right?.value)}`;
      case "pairwise": {
        const leftText = formatBlockRef(clause.left, anchorMap);
        const rightText = formatFeatureRef(clause.right, clause.feature_id, anchorMap, label);
        return `${feat}: ${leftText} ${op} ${rightText}`;
      }
      case "trend": {
        const who = clause.left?.source ? `${sourceLabel(clause.left.source)} ` : "";
        const dir = clause.operator === ">" ? "increasing" : "decreasing";
        return `${who}${feat.toLowerCase()} trend: ${dir}`;
      }
      case "count":
        return `Count of (${formatPredicate(clause.left?.predicate, label)}) ${op} ${clause.right?.value}`;
      case "aggregate": {
        const agg = clause.left?.aggregate ?? "value";
        const who = clause.left?.source ? `${sourceLabel(clause.left.source)} ` : "";
        let rightText;
        if (clause.right && "aggregate" in clause.right) {
          const rFeatId = clause.right.feature_id ?? clause.feature_id;
          const rFeat = label(rFeatId);
          const rWho = clause.right.source ? `${sourceLabel(clause.right.source)} ` : "";
          rightText = `${clause.right.aggregate} ${rWho}${rFeat.toLowerCase()}`;
        } else {
          rightText = formatValue(clause.feature_id, clause.right?.value);
        }
        return `${agg} ${who}${feat.toLowerCase()} ${op} ${rightText}`;
      }
      case "session-position": {
        const when = { "=": "at", "<": "before", "<=": "at or before", ">": "after", ">=": "at or after" }[clause.operator];
        const axis = clause.feature_id === "time" ? "session time" : "session's writing progress";
        return `${formatBlockRef(clause.left, anchorMap, true)} starts ${when} ${percent.format(clause.right.value)} of the ${axis}`;
      }
      default:
        return feat;
    }
  }

  $: filterView = (() => {
    if (!draft) return [];
    const singleSourceClauses = [];
    const otherClauses = [];
    for (const clause of draft.constraints ?? []) {
      if (clause.type === "source" && !clause.left?.sequence && clause.operator === "=") {
        singleSourceClauses.push({ clause, off: clause.left.offset });
      } else {
        otherClauses.push(clause);
      }
    }

    const rows = [];
    // Anchors are hard requirements too: every result must contain these events in this order.
    const anchors = draft.span?.anchors ?? [];
    if (anchors.length) {
      const isWriter = (a) => a.predicate?.feature_id === "source" && a.predicate.operator === "=";
      const maxGap = Math.max(0, ...(draft.span.gaps ?? []).map((gap) => gap.max_blocks ?? 0));
      rows.push({
        key: "anchors",
        kind: "anchors",
        feature: "source",
        badge: anchors.every(isWriter) ? featureLabel("source") : "Events",
        ids: [],
        text: `Must contain, in order: ${anchors.map((a) => isWriter(a) ? sourceLabel(a.predicate.value) : formatPredicate(a.predicate, featureLabel)).join(" → ")}`,
        details: maxGap > 0 ? [`Up to ${maxGap} other ${maxGap === 1 ? "block" : "blocks"} may appear between them.`] : [],
      });
    }
    if (singleSourceClauses.length > 0) {
      singleSourceClauses.sort((a, b) => (a.off ?? 999) - (b.off ?? 999));
      const parts = singleSourceClauses.map(({ clause }) => formatConstraint(clause, anchorsById, featureLabel));
      rows.push({
        key: `group:source:${singleSourceClauses.map((x) => x.clause.id).join(",")}`,
        kind: "source-group",
        feature: "source",
        badge: featureLabel("source"),
        ids: singleSourceClauses.map((x) => x.clause.id),
        text: `Required writer for ${blockCount(parts.length)}`, details: parts,
      });
    }

    for (const clause of otherClauses) {
      rows.push({
        key: `clause:${clause.id}`,
        kind: clause.type === "ratio" ? "ratio" : "constraint",
        feature: clause.feature_id,
        badge: clause.type === "session-position" && clause.feature_id === "time" ? "Start time" : featureLabel(clause.feature_id),
        clause,
        ids: [clause.id],
        text: clause.type === "ratio" ? "" : formatConstraint(clause, anchorsById, featureLabel),
        details: clause.type === "ratio" ? [] : [explanations.get(clause.id)].filter(Boolean),
      });
    }

    return rows;
  })();

  $: hasWholePatternFilter = (draft?.constraints ?? []).some(
    (c) => c.type === "count" || c.type === "aggregate" || c.type === "trend",
  );

  function blockCount(min, max = min) {
    return min === max ? `${min} ${min === 1 ? "block" : "blocks"}` : `${min}–${max} blocks`;
  }

  $: ranking = specWeights(draft, featureCatalog, 1);
  const rankingSuffix = (attr) => attr.expected?.trend ? " trend" : attr.scope.window ? " (whole pattern)" : "";
  $: canUndoWeights = Boolean(weightState?.canUndo);
  $: rankingGroups = (() => {
    const useOverride = Boolean(weightState?.weights?.length && (!ranking.isFallback || weightState.isFeedbackActive));
    const attributes = useOverride && weightState.attributes?.length === weightState.weights.length
      ? weightState.attributes
      : ranking.attributes;
    const isFallback = ranking.isFallback && !(useOverride && weightState.isFeedbackActive);
    if (isFallback) return [];
    const activeWeights = useOverride && weightState.weights.length === attributes.length
      ? weightState.weights
      : ranking.weights;
    const activeLocked = weightState?.locked ?? [];
    const grouped = new Map();
    attributes.forEach((attr, idx) => {
      const feature = attr.feature_id;
      // One weight per feature: block-level, whole-pattern and trend attributes of the same
      // feature share a row (their individual descriptions stay in `details`).
      const key = feature;
      const label = featureLabel(feature);
      const group = grouped.get(key) ?? {
        key, feature, label,
        ids: [], indices: [], priorities: new Set(), units: 0, weight: 0, lockedCount: 0, details: [],
      };
      group.ids.push(attr.id);
      group.indices.push(idx);
      group.priorities.add(attr.priority);
      // specWeights normalizes 2:1 priority units; use integers for exact ties.
      group.units += attr.priority === "primary" ? 2 : 1;
      group.weight += Number(activeWeights[idx]) || 0;
      if (activeLocked[idx]) group.lockedCount++;
      const where = attr.expected?.trend || attr.scope.window ? "Whole pattern" : formatBlockRef(attr.scope, anchorsById, true);
      const metric = label + (attr.expected?.trend ? " trend" : attr.scope.window ? " average" : "");
      const who = attr.scope.source ? ` (${sourceLabel(attr.scope.source)} blocks only)` : "";
      group.details.push(feature === "source" ? "Writer order close to your selection" : `${where}: ${metric} close to your selection${who}`);
      grouped.set(key, group);
    });
    const totalWeight = [...grouped.values()].reduce((sum, group) => sum + group.weight, 0);
    const totalUnits = [...grouped.values()].reduce((sum, group) => sum + group.units, 0);
    const rows = [...grouped.values()].map(({ priorities, units, lockedCount, ...group }) => {
      const exactPct = totalWeight > 0 ? (group.weight * 100) / totalWeight : (units * 100) / (totalUnits || 1);
      const weightPct = Math.floor(exactPct + 1e-9);
      return {
        ...group,
        priority: priorities.has("primary") ? "primary" : "secondary",
        mixed: priorities.size > 1,
        locked: group.indices.length > 0 && lockedCount === group.indices.length,
        weightPct,
        remainder: exactPct - weightPct,
      };
    }).sort((a, b) => Number(b.priority === "primary") - Number(a.priority === "primary"));
    const remaining = 100 - rows.reduce((sum, row) => sum + row.weightPct, 0);
    for (const row of [...rows].sort((a, b) => b.remainder - a.remainder).slice(0, Math.max(0, remaining))) row.weightPct++;
    return rows;
  })();

  $: rankingNote = (() => {
    const names = ranking.attributes.map((attr) => featureLabel(attr.feature_id) + rankingSuffix(attr));
    if (!names.length) return "No ranking rules: results are shown in their original order.";
    return `No ranking rules: results are ranked by ${names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`}, equally.`;
  })();

  function handleManualWeightInput(group, event) {
    if (disabled || group.locked) return;
    const input = event.currentTarget;
    const raw = input.value.trim();
    const pct = Number(raw);
    if (raw === "" || !Number.isFinite(pct) || pct < 0 || pct > 100) {
      input.value = String(group.weightPct);
      return;
    }
    dispatch("weightEdit", { indices: group.indices, value: pct / 100 });
    tick().then(() => {
      const updated = rankingGroups.find((g) => g.key === group.key);
      if (updated) input.value = String(updated.weightPct);
    });
  }

  export let exp_result = {
    explanations: [],
    filters: []
  };

  let editingRatioIndex = null;
  let ratioInputValue = "";
  let ratioSelections = {};

  const featureStyleMap = {
    source: {
      label: "Source",
      bg: "#e3f2fd",
      color: "#1565c0",
    },
    progress: {
      label: "Progress",
      bg: "#fff3e0",
      color: "#ef6c00",
    },
    semantic_change: {
      label: "Semantic",
      bg: "#e8f5e9",
      color: "#2e7d32",
    },
    time: {
      label: "Time",
      bg: "#f3e5f5",
      color: "#6a1b9a",
    },
  };

  const ratioRegex = /\[([^\]]+)\]|\(([^)]+)\)/g;

  function parseRatioText(text) {
    const parts = [];
    let lastIndex = 0;
    let currentRatio = null;
    let nextId = 0;

    for (const match of text.matchAll(ratioRegex)) {
      if (match.index > lastIndex) {
        parts.push({
          type: "text",
          value: text.slice(lastIndex, match.index),
          id: nextId++,
        });
      }

      if (match[1]) {
        currentRatio = {
          type: "ratio",
          selected: match[1],
          options: [match[1]],
          id: nextId++,
        };
        parts.push(currentRatio);
      } else if (match[2] && currentRatio) {
        const opts = match[2].split(",").map((o) => o.trim());
        currentRatio.options.push(...opts);
      }

      lastIndex = match.index + match[0].length;
    }

    if (lastIndex < text.length) {
      parts.push({
        type: "text",
        value: text.slice(lastIndex),
        id: nextId++,
      });
    }

    return parts;
  }

  function getUniqueDropdownId(expIndex, partId) {
    return `${expIndex}-${partId}`;
  }

  function startEditingRatio(expIndex, partId, currentValue) {
    const key = getUniqueDropdownId(expIndex, partId);
    editingRatioIndex = key;
    const match = currentValue.match(/^(\d+(?:\.\d+)?)x?$/);
    ratioInputValue = match ? match[1] : currentValue.replace("x", "");
  }

  function handleRatioInput(expIndex, partId, event) {
    if (event.key === "Enter") {
      confirmRatioInput(expIndex, partId);
    } else if (event.key === "Escape") {
      cancelRatioInput();
    }
  }

  function confirmRatioInput(expIndex, partId) {
    const inputNum = parseFloat(ratioInputValue);
    if (isNaN(inputNum) || inputNum <= 0) {
      alert("Please enter a valid positive number");
      return;
    }

    const newValue = `${ratioInputValue}x`;
    const key = getUniqueDropdownId(expIndex, partId);
    ratioSelections = {
      ...ratioSelections,
      [key]: newValue
    };

    editingRatioIndex = null;
    ratioInputValue = "";
  }

  function cancelRatioInput() {
    editingRatioIndex = null;
    ratioInputValue = "";
  }

  function removeExplanation(index) {
    const parts = parseRatioText(exp_result.explanations[index].text);
    parts.forEach((part) => {
      if (part.type === "ratio") {
        const key = getUniqueDropdownId(index, part.id);
        delete ratioSelections[key];
      }
    });

    exp_result.explanations.splice(index, 1);
    if (exp_result.filters && exp_result.filters.length > index) {
      exp_result.filters.splice(index, 1);
    }

    exp_result = { ...exp_result };
    ratioSelections = { ...ratioSelections };
  }

  $: if (exp_result?.explanations) {
    const nextSelections = {};
    exp_result.explanations.forEach((exp, expIndex) => {
      const parts = parseRatioText(exp.text);
      parts.forEach((part) => {
        if (part.type === "ratio") {
          const key = getUniqueDropdownId(expIndex, part.id);
          nextSelections[key] = ratioSelections[key] || part.selected;
        }
      });
    });
    ratioSelections = nextSelections;
  }
</script>

{#if draft}
  <div class="spec-panel" aria-label="Pattern specification">
    <div class="spec-header">
      <span class="spec-title">
        Pattern rules ({blockCount(draft.span.min_blocks, draft.span.max_blocks)})
      </span>
      <label class="nearby-lengths" title="Also match windows one block shorter or longer than your selection.">
        <input type="checkbox" checked={draft.span.min_blocks !== draft.span.max_blocks} {disabled}
          on:change={changeLengths} />
        Allow nearby lengths
      </label>
    </div>

    {#if interpretation?.originalUserInput}
      <div class="prompt-context">
        <div><strong>Original:</strong> {interpretation.originalUserInput}</div>
        {#if interpretation?.userInput}
          <div><strong>Refined:</strong> {interpretation.userInput}</div>
        {/if}
      </div>
    {/if}

    <div class="spec-section">
      <div class="section-header">
        <div class="section-label">Filters</div>
      </div>
      {#if filterView.length === 0}
        <div class="empty-note">No filters applied.</div>
      {:else}
        {#each filterView as row (row.key)}
          <div class="spec-row" data-constraint-type={row.clause?.type ?? "source"}>
            <span
              class="feature-badge"
              style="background: {featureStyleMap[row.feature]?.bg ?? '#eef2f5'}; color: {featureStyleMap[row.feature]?.color ?? '#334155'};"
            >
              {row.badge}
            </span>
            <div class="spec-body">
              {#if row.kind === "ratio"}
                {@const clause = row.clause}
                {@const pending = pendingIds.includes(clause.id)}
                {@const options = [...new Set([clause.right?.value, ...(clause.right?.alternatives ?? [])].filter(Number.isFinite))]}
                <span class="ratio-line">
                  <span>{formatBlockRef(clause.left?.numerator, anchorsById, true)}
                  {pending && clause.operator === "=" ? "compared with" : formatOp(clause.operator)}
                  {pending ? formatFeatureRef(clause.left?.denominator, clause.feature_id, anchorsById, featureLabel) : ""}</span>
                  {#if customRatioId === clause.id}
                    <form class="inline-ratio-form" on:submit|preventDefault={() => applyCustomRatio(clause.id)}>
                      <input
                        class="ratio-input"
                        aria-label="Custom multiplier"
                        type="number"
                        min="0"
                        step="any"
                        required
                        disabled={disabled}
                        bind:value={customRatioValue}
                      />
                      <span class="ratio-unit">×</span>
                      <button type="submit" class="teal-mini-btn" disabled={disabled || !(Number.isFinite(customRatioValue) && customRatioValue > 0)}>Apply</button>
                      <button type="button" class="ghost-mini-btn" disabled={disabled} on:click={() => (customRatioId = null)}>Cancel</button>
                    </form>
                  {:else}
                    <select
                      class="teal-select"
                      class:pending-select={pending}
                      aria-label="Multiplier"
                      disabled={disabled}
                      value={pending ? "" : String(clause.right?.value ?? "")}
                      on:change={(event) => handleRatioSelect(clause.id, event)}
                    >
                      {#if pending}
                        <option value="" disabled>Pick ×</option>
                      {/if}
                      {#each options as option}
                        <option value={String(option)}>{option}×</option>
                      {/each}
                      <option value="__custom__">Custom…</option>
                    </select>
                  {/if}
                  {pending ? "" : formatFeatureRef(clause.left?.denominator, clause.feature_id, anchorsById, featureLabel)}
                </span>
                {#if pending && clause.operator === "="}
                  <div class="spec-details"><span class="pending-pill">Not applied until you pick a multiplier</span></div>
                {/if}
              {:else}
                {row.text}
              {/if}
              {#each row.details as detail}<div class="spec-details">{detail}</div>{/each}
            </div>
            {#if row.ids?.length || row.kind === "anchors"}
              <button
                type="button"
                class="remove-chip"
                disabled={disabled}
                aria-label="Remove filter"
                title={row.kind === "anchors" ? "Remove the required events (and any rules or ranking that refer to them)" : "Remove filter"}
                on:click={() => (row.kind === "anchors" ? removeEvents() : removeConstraints(row.ids))}
              >
                ×
              </button>
            {/if}
          </div>
        {/each}
      {/if}
    </div>

    <div class="spec-section">
      <div class="section-header">
        <div class="section-label">Ranking</div>
        {#if canUndoWeights}
          <button type="button" class="ghost-mini-btn" {disabled} title="Restore previous ranking weights" on:click={() => dispatch("weightUndo")}>Undo</button>
        {/if}
      </div>
      {#if rankingGroups.length === 0}
        <div class="empty-note">{rankingNote}</div>
      {:else}
        {#each rankingGroups as group (group.key)}
          <div class="spec-row rank-row">
            <span class="feature-badge" title={group.feature === "time" ? "Share of writing time" : undefined} style="background: {featureStyleMap[group.feature]?.bg ?? '#eef2f5'}; color: {featureStyleMap[group.feature]?.color ?? '#334155'};">{group.label}</span>
            <div class="rank-meta">
              {#if rankingGroups.length === 1}
                <span class="weight-pct">{group.weightPct}%</span>
              {:else}
                <span class="weight-pct">
                  <input
                    type="number"
                    class="weight-input"
                    aria-label={`Weight for ${group.label}`}
                    title="Share of the ranking score; edit to change it"
                    min="0"
                    max="100"
                    step="1"
                    disabled={disabled || group.locked}
                    value={group.weightPct}
                    on:change={(e) => handleManualWeightInput(group, e)}
                  />%
                </span>
                <label
                  class="weight-lock-label"
                  title="Keep this weight fixed when results are marked ✓/× or other weights are edited"
                >
                  <input
                    type="checkbox"
                    class="weight-lock-checkbox"
                    aria-label={`Lock weight for ${group.label}`}
                    title="Keep this weight fixed when results are marked ✓/× or other weights are edited"
                    checked={group.locked}
                    {disabled}
                    on:change={(e) => dispatch("weightLock", { indices: group.indices, locked: e.currentTarget.checked })}
                  />
                  <svg class="lock-icon" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                    {#if group.locked}
                      <path fill="currentColor" d="M4.5 7V5a3.5 3.5 0 1 1 7 0v2h.5A1.5 1.5 0 0 1 13.5 8.5v5A1.5 1.5 0 0 1 12 15H4a1.5 1.5 0 0 1-1.5-1.5v-5A1.5 1.5 0 0 1 4 7h.5Zm1.5 0h4V5a2 2 0 1 0-4 0v2Z"/>
                    {:else}
                      <path fill="currentColor" d="M10.5 5a2 2 0 0 0-4 0v2H12a1.5 1.5 0 0 1 1.5 1.5v5A1.5 1.5 0 0 1 12 15H4a1.5 1.5 0 0 1-1.5-1.5v-5A1.5 1.5 0 0 1 4 7h1V5a3.5 3.5 0 0 1 6.9-.8l-1.4.35A2 2 0 0 0 10.5 5Z"/>
                    {/if}
                  </svg>
                </label>
              {/if}
            </div>
            {#if !ranking.isFallback}
              <div class="priority-segment" role="group" aria-label={`Priority for ${group.label}`}>
                <button
                  type="button"
                  class="seg-btn"
                  class:active={group.priority === "primary"}
                  disabled={disabled}
                  aria-pressed={group.priority === "primary"}
                  title="Set Primary ranking priority (2× weight)"
                  on:click={() => setGroupPriority(group, "primary")}
                >
                  Primary
                </button>
                <button
                  type="button"
                  class="seg-btn"
                  class:active={group.priority === "secondary"}
                  disabled={disabled}
                  aria-pressed={group.priority === "secondary"}
                  title="Set Secondary ranking priority (1× weight)"
                  on:click={() => setGroupPriority(group, "secondary")}
                >
                  Secondary
                </button>
              </div>
            {/if}
            <button
              type="button"
              class="remove-chip"
              disabled={disabled}
              aria-label={`Remove ranking for ${group.label}`}
              title="Remove this ranking rule"
              on:click={() => removeRanking(group)}
            >
              ×
            </button>
          </div>
        {/each}
      {/if}
    </div>

    {#if draft.unresolved?.length}
      <div class="unresolved-box">
        <div class="unresolved-title">Unresolved</div>
        {#each draft.unresolved as item}
          <div class="unresolved-item"><strong>{item.term}:</strong> {item.message}</div>
        {/each}
      </div>
    {/if}

    {#if draft.assumptions?.length}
      <div class="notes-box">
        <div class="details-heading">Notes</div>
        <ul class="details-body">
          {#each draft.assumptions as note}
            <li>{note}</li>
          {/each}
        </ul>
      </div>
    {/if}
  </div>
{:else if exp_result?.explanations?.length}
  <div class="explanation-container">
    {#each exp_result.explanations as exp, expIndex}
      <span class="explanation-text">
        {#if featureStyleMap[exp.feature]}
          <span
            class="feature-badge"
            style="
              background: {featureStyleMap[exp.feature].bg};
              color: {featureStyleMap[exp.feature].color};
            "
          >
            {featureStyleMap[exp.feature].label}
          </span>
        {/if}

        <span class="explanation-body">
          {#each parseRatioText(exp.text) as part (part.id)}
            {#if part.type === "text"}
              {part.value}
            {:else if part.type === "ratio"}
              <span class="ratio-wrapper">
                {#if editingRatioIndex === getUniqueDropdownId(expIndex, part.id)}
                  <input
                    type="text"
                    class="ratio-input"
                    bind:value={ratioInputValue}
                    on:keydown={(e) => handleRatioInput(expIndex, part.id, e)}
                    on:blur={() => confirmRatioInput(expIndex, part.id)}
                  />
                  <span class="ratio-input-hint">x</span>
                {:else}
                  <button
                    type="button"
                    class="ratio-selected"
                    aria-haspopup="true"
                    on:click={() =>
                      startEditingRatio(
                        expIndex,
                        part.id,
                        ratioSelections[getUniqueDropdownId(expIndex, part.id)] || part.selected
                      )}
                  >
                    {ratioSelections[getUniqueDropdownId(expIndex, part.id)] || part.selected} ✎
                  </button>
                {/if}
              </span>
            {/if}
          {/each}

          <span
            class="close-button"
            on:click={() => removeExplanation(expIndex)}
          >
            ×
          </span>
        </span>
      </span>
    {/each}
  </div>
{/if}

<style>
  .spec-panel {
    width: 100%;
    max-width: 430px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    font-size: 13px;
    color: #1f2937;
    line-height: 1.45;
  }

  .spec-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 2px 2px 0;
  }

  .spec-title {
    font-size: 12px;
    font-weight: 600;
    color: #137a7f;
    letter-spacing: 0.01em;
  }

  .nearby-lengths {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 12px;
  }

  .nearby-lengths input { accent-color: #137a7f; }

  .prompt-context {
    background: #f3f9f9;
    border: 1px solid #cce3e4;
    border-radius: 6px;
    padding: 6px 8px;
    font-size: 12px;
    color: #334155;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .spec-section {
    background: #ffffff;
    border: 1px solid #e2e8f0;
    border-radius: 8px;
    padding: 8px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .section-label {
    font-size: 12px;
    font-weight: 600;
    color: #334155;
  }

  .empty-note {
    font-size: 12px;
    color: #64748b;
    padding: 2px 0;
  }

  .spec-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 6px;
    border-radius: 6px;
    background: #f8fafc;
  }

  .spec-row:hover {
    background: #f1f5f9;
  }

  .spec-body {
    flex: 1;
    min-width: 0;
    word-wrap: break-word;
  }

  .ratio-line {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px;
  }

  .teal-select {
    font-size: 12px;
    font-weight: 600;
    color: #137a7f;
    background: #e6f4f4;
    border: 1px solid #137a7f;
    border-radius: 999px;
    padding: 1px 8px;
    cursor: pointer;
    font-family: inherit;
    outline: none;
  }

  .teal-select:hover {
    background: #d3eded;
  }

  .pending-select {
    color: #92400e;
    background: #fef3c7;
    border-color: #d97706;
  }

  .inline-ratio-form {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }

  .ratio-unit {
    font-size: 12px;
    color: #475569;
    font-weight: 600;
  }

  .teal-mini-btn {
    font-size: 11px;
    font-weight: 600;
    background: #137a7f;
    color: #fff;
    border: 1px solid #137a7f;
    border-radius: 999px;
    padding: 2px 8px;
    cursor: pointer;
  }

  .teal-mini-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .ghost-mini-btn {
    font-size: 11px;
    font-weight: 600;
    background: transparent;
    color: #475569;
    border: 1px solid #cbd5e1;
    border-radius: 999px;
    padding: 2px 8px;
    cursor: pointer;
  }

  .pending-pill {
    display: inline-block;
    margin-top: 3px;
    font-size: 11px;
    font-weight: 600;
    color: #92400e;
    background: #fef3c7;
    border-radius: 4px;
    padding: 1px 6px;
  }

  .remove-chip {
    background: transparent;
    border: none;
    color: #64748b;
    font-size: 15px;
    line-height: 1;
    padding: 2px 6px;
    border-radius: 4px;
    cursor: pointer;
  }

  .remove-chip:hover {
    background: #fee2e2;
    color: #b91c1c;
  }

  .section-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .rank-meta {
    flex: 1;
    display: flex;
    align-items: center;
    gap: 5px;
  }

  .weight-pct {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    font-size: 12px;
    font-weight: 600;
    color: #334155;
  }

  .weight-input {
    width: 50px;
    font-size: 12px;
    font-weight: 600;
    padding: 1px 4px;
    border: 1px solid #cbd5e1;
    border-radius: 4px;
    color: #334155;
    background: #ffffff;
    font-family: inherit;
    text-align: right;
  }

  .weight-input:focus {
    border-color: #137a7f;
    outline: none;
  }

  .weight-input:disabled {
    background: #f1f5f9;
    color: #94a3b8;
  }

  .weight-lock-label {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    cursor: pointer;
    color: #64748b;
  }

  .weight-lock-checkbox {
    margin: 0;
    accent-color: #137a7f;
    cursor: pointer;
  }

  .lock-icon {
    display: block;
  }

  .priority-segment {
    display: inline-flex;
    border: 1px solid #137a7f;
    border-radius: 999px;
    overflow: hidden;
    background: #ffffff;
  }

  .seg-btn {
    border: none;
    background: transparent;
    color: #137a7f;
    font-size: 11px;
    font-weight: 600;
    padding: 3px 9px;
    cursor: pointer;
    font-family: inherit;
    transition: background-color 0.15s ease, color 0.15s ease;
  }

  .seg-btn.active {
    background: #137a7f;
    color: #ffffff;
  }

  .seg-btn:not(.active):hover:not(:disabled) {
    background: #e6f4f4;
  }

  .seg-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .unresolved-box {
    background: #fffbeb;
    border: 1px solid #fcd34d;
    border-radius: 8px;
    padding: 7px 9px;
    font-size: 12px;
    color: #78350f;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .unresolved-title {
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #92400e;
  }

  .notes-box {
    font-size: 12px;
    color: #475569;
    background: #f8fafc;
    border: 1px solid #e2e8f0;
    border-radius: 8px;
    padding: 6px 8px;
  }

  .details-body {
    margin: 6px 0 0;
    padding-left: 20px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    border-top: 1px solid #e2e8f0;
    padding-top: 6px;
  }

  .details-heading {
    font-size: 11px;
    font-weight: 700;
    color: #334155;
    margin-top: 4px;
  }

  .spec-details {
    font-size: 11.5px;
    color: #475569;
    word-wrap: break-word;
  }

  .explanation-container {
    width: 100%;
    word-wrap: break-word;
    line-height: 1.5;
  }

  .explanation-text {
    display: flex;
    align-items: baseline;
    gap: 6px;
    width: 420px;
    margin-bottom: 6px;
    background-color: white;
    border-radius: 8px;
    padding: 4px;
  }

  .explanation-body {
    flex: 1;
    line-height: 1.6;
  }

  .explanation-text:has(.close-button:hover) {
    background-color: #f0f0f0;
  }

  .close-button {
    cursor: pointer;
    display: inline;
    font-size: 0.8em;
    margin-left: 2px;
  }

  .close-button:hover {
    opacity: 0.9;
  }

  .feature-badge {
    font-size: 12px;
    font-weight: 600;
    padding: 2px 8px;
    border-radius: 999px;
    line-height: 1.4;
    white-space: nowrap;
  }

  .ratio-wrapper {
    position: relative;
    display: inline-block;
    margin: 0 4px;
  }

  .ratio-selected {
    font-size: 12px;
    font-weight: 600;
    padding: 2px 8px;
    border-radius: 999px;
    line-height: 1.4;
    white-space: nowrap;
    background: #e0e0e0;
    color: #333;
    border: none;
    cursor: pointer;
    transition: background-color 0.15s ease;
  }

  .ratio-selected:hover {
    background: #d0d0d0;
  }

  .ratio-input {
    font-size: 12px;
    font-weight: 600;
    padding: 2px 8px;
    border-radius: 999px;
    line-height: 1.4;
    width: 50px;
    background: #fff;
    color: #333;
    border: 2px solid #137a7f;
    outline: none;
    text-align: center;
    font-family: inherit;
  }

  .ratio-input-hint {
    font-size: 12px;
    color: #666;
    margin-left: 2px;
  }
</style>
