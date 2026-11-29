<script>
  import { createEventDispatcher } from "svelte";
  import "../components/styles.css";
  import { formatDistance, summarizeThresholdSelection } from "../lib/specSearch.js";

  export let name = "";
  export let color = "#66ccff";
  export let displayedCount = 0;
  export let maxCount = 0;
  export let busy = false;
  export let error = "";
  export let isSpecSearch = false;
  export let specCandidates = [];
  // A spec search starts with both inputs empty; whichever the analyst edited last decides the cutoff.
  let count = isSpecSearch ? null : displayedCount;
  let threshold = null;
  let lastEdited = null;
  $: countValid = Number.isInteger(count) && count >= 1 && count <= maxCount;
  $: thresholdValid = Number.isFinite(threshold) && threshold >= 0;
  $: countCutoff = countValid ? specCandidates[count - 1]?.distance : Number.NaN;
  $: activeThreshold = (() => {
    const fromThreshold = thresholdValid ? threshold : Number.NaN;
    const first = lastEdited === "count" ? countCutoff : fromThreshold;
    const second = lastEdited === "count" ? fromThreshold : countCutoff;
    return Number.isFinite(first) ? first : second;
  })();
  $: thresholdSummary = isSpecSearch && Number.isFinite(activeThreshold)
    ? summarizeThresholdSelection(specCandidates, activeThreshold)
    : null;
  $: finiteScores = specCandidates.map((c) => c?.distance).filter(Number.isFinite);
  $: scoreRange = finiteScores.length
    ? `scores run from ${formatDistance(Math.min(...finiteScores))} to ${formatDistance(Math.max(...finiteScores))}`
    : "";
  $: validCount = isSpecSearch ? Boolean(thresholdSummary?.valid) : countValid;

  const dispatch = createEventDispatcher();
  let nameInput = name;
  let colorInput = color;

  function save() {
    if (busy || !validCount) return;
    dispatch("save", isSpecSearch
      ? { name: nameInput || "Default", color: colorInput, threshold: activeThreshold }
      : { name: nameInput || "Default", color: colorInput, count });
  }

  function close() {
    dispatch("close");
  }
</script>

<div class="save-panel">
  <div class="save-panel-content">
    <h3 style="text-align: center; margin-top: 0;">Save Pattern</h3>
    <div style="display: flex; flex-direction: column; gap: 1rem;">
      {#if isSpecSearch}
        <label>
          Results to save:
          <input type="number" min="1" max={maxCount} step="1" bind:value={count} disabled={busy}
            on:input={() => (lastEdited = "count")} />
          <small>(max {maxCount})</small>
        </label>
        <label>
          Score threshold (D ≤):
          <input type="number" min="0" step="any" bind:value={threshold} disabled={busy}
            on:input={() => (lastEdited = "threshold")} />
        </label>
        <p role="status" style="margin: 0; font-size: 0.85rem; color: #555;">
          {#if thresholdSummary?.valid}
            Saves {thresholdSummary.resultCount} {thresholdSummary.resultCount === 1 ? "result" : "results"} across {thresholdSummary.sessionCount} {thresholdSummary.sessionCount === 1 ? "session" : "sessions"} (D ≤ {formatDistance(activeThreshold)})
          {:else if Number.isFinite(activeThreshold)}
            No results have a score at or below {formatDistance(activeThreshold)} ({scoreRange}). Raise the threshold.
          {:else}
            Enter a number of results or a score threshold ({scoreRange}). If you fill in both, the one you edited last is used.
          {/if}
        </p>
        {#if thresholdSummary?.valid && thresholdSummary.resultCount > displayedCount}
          <p role="status">Includes results not yet displayed.</p>
        {/if}
      {:else}
        <label>
          Results to save:
          <input type="number" min="1" max={maxCount} step="1" bind:value={count} disabled={busy} />
          <small>(max {maxCount})</small>
        </label>
        {#if count > displayedCount}
          <p role="status">Includes results not yet displayed.</p>
        {/if}
      {/if}
      {#if error}<p role="alert">{error}</p>{/if}
      <label>
        Pattern Name:
        <input type="text" bind:value={nameInput} placeholder="Name" />
      </label>
      <div style="display: flex; align-items: center; gap: 1rem;">
        <span>Color:</span>
        <label class="color-wrapper">
          <div
            class="color-circle"
            style="background-color: {colorInput}"
          ></div>
          <input type="color" bind:value={colorInput} class="color-overlay" />
        </label>
      </div>
    </div>
    <div style="text-align: center;">
      <button class="search-pattern-button" on:click={save} disabled={busy || !validCount}>{busy ? "Loading…" : "Save"}</button>
      <button class="delete-pattern-button" on:click={close} disabled={busy}>Exit</button>
    </div>
  </div>
</div>

<style>
  .save-panel {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    bottom: 0;
    background: rgba(0, 0, 0, 0.3);
    display: flex;
    justify-content: center;
    align-items: center;
    z-index: 700;
  }

  .save-panel-content {
    background: white;
    padding: 1.5rem;
    border-radius: 8px;
    width: 360px;
    max-width: calc(100vw - 32px);
    box-sizing: border-box;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
    z-index: 700;
  }

  .color-wrapper {
    position: relative;
    width: 20px;
    height: 20px;
  }

  .color-circle {
    width: 100%;
    height: 100%;
    border-radius: 50%;
    box-shadow: 0 0 2px rgba(0, 0, 0, 0.3);
  }

  .color-overlay {
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    border-radius: 50%;
    opacity: 0;
    cursor: pointer;
  }
</style>
