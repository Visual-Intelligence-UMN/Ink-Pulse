<script lang="ts">
  import { createEventDispatcher } from "svelte";
  import SessionCell from "./sessionCell.svelte";
  import { scoreMaxOf } from "$lib/scoreScale.js";
  import { getCategoryIcon as getCategoryIconBase } from "./topicIcons.js";
  // import ScoreSummaryChart from './scoreSummaryChart.svelte';
  // import PercentageChart from './percentageChart.svelte'
  // import LengthChart from './lengthChart.svelte';
  // import OverallSemScoreChart from './overallSemScoreChart.svelte';
  import FeatureChart from "./featureChart.svelte";
  import PatternChartPreview from "./patternChartPreview.svelte";
  import { formatDistance } from "../lib/specSearch.js";

  export let pattern;
  export let sessions;
  export let chartRefs = {};
  export let searchPatternSet;
  export let selectedDataset;

  // Derived from the props so the view stays correct when another pattern is opened or the
  // saved patterns change (a dataset's baseline row may appear after this view first rendered).
  $: init = searchPatternSet.find(
    (p) => p.id === "pattern_0" && p.dataset === pattern.dataset,
  );
  $: featureData = init?.featuredata || [];

  $: featureRows = featureData.length > 0 ? featureData : compareFeatureData;
  $: featureKeys =
    featureRows.length > 0
      ? Object.keys(featureRows[0]).filter((k) => k !== "session_id")
      : [];
  function getFeatureValues(feature, sessionIds) {
    return featureData
      .filter((d) => sessionIds.includes(d.session_id))
      .map((d) => ({ session_id: d.session_id, value: d[feature] }));
  }

  $: patternSessionIds = patternSessions.map((s) => s.sessionId);

  // const NOWColor = "#999999";
  const GRAY = "#d1d5db";
  const PURPLE = "#c4b5fd";
  // let scoreSummary = init.scoreSummary;
  // let percentageSummaryData = init.percentageSummaryData;
  // let percentageData = init.percentageData;
  // let lengthData = init.lengthData;
  // let lengthSummaryData = init.lengthSummaryData;
  // let overallSemScoreData = init.overallSemScoreData;
  // let overallSemScoreSummaryData = init.overallSemScoreSummaryData;
  // The pattern this one is compared with, as "id::dataset". Empty means "use the default".
  let selectedIdDataset = "";
  let lastPatternKey = "";
  $: selected = findPatternByKey(selectedIdDataset);
  // Feature rows of the dataset the compared pattern belongs to (its sessions are looked up here).
  $: compareFeatureData = selected
    ? searchPatternSet.find((p) => p.id === "pattern_0" && p.dataset === selected.dataset)?.featuredata || []
    : [];
  $: flag = !selected || selected.id === "pattern_0" ? "overall" : selected.id;
  $: patternData = !selected
    ? []
    : selected.id === "pattern_0"
      ? // "Others" is the whole dataset minus this pattern's saved sessions, so the two groups do not overlap.
        (selected.featuredata || []).filter(
          (row) => selected.dataset !== pattern.dataset || !patternSessionIds.includes(row.session_id),
        )
      : (selected.pattern || []).map((item) => item.sessionId);
  $: title = [pattern?.name, normalizeName(selected?.name)] as [string, string];

  const dispatch = createEventDispatcher();

  function handleBack() {
    dispatch("back");
  }

  function handleEditPattern() {
    dispatch("edit-pattern", { pattern });
  }

  function handleDeletePattern() {
    dispatch("delete-pattern", { pattern });
  }

  // One click reaches both the session cell and its table row, so both report it; act on it once.
  let lastRowClick = { id: "", at: 0 };
  function handleRowClick(sessionData) {
    const now = Date.now();
    if (lastRowClick.id === sessionData?.sessionId && now - lastRowClick.at < 400) return;
    lastRowClick = { id: sessionData?.sessionId, at: now };
    dispatch("row-click", { sessionData });
    // The handler may block (an alert), so stamp again once it returns; the second report of the same click
    // arrives only after that.
    lastRowClick = { id: sessionData?.sessionId, at: Date.now() };
  }

  function getPromptCode(sessionId) {
    // prefer the topic saved with the pattern; the current dataset may be a different one
    const saved = patternSessions.find((s) => s.sessionId === sessionId)?.promptCode;
    if (saved) return saved;
    const found = sessions.find((s) => s.session_id === sessionId);
    return found?.prompt_code ?? "";
  }

  function getCategoryIcon(promptCode) {
    // viewing a pattern from another dataset: two-letter badge; in its own dataset: that dataset's icons
    const foreign = pattern?.dataset && pattern.dataset !== selectedDataset;
    return getCategoryIconBase(promptCode, foreign ? "other" : selectedDataset);
  }

  function findPatternByKey(key) {
    if (!key) return;
    const [id, dataset] = key.split("::");
    return searchPatternSet.find((p) => p.id === id && p.dataset === dataset);
  }

  $: patternSessions = pattern?.pattern || [];
  $: savedThreshold = pattern?.reproducibility?.threshold ?? pattern?.threshold ?? pattern?.artifact?.threshold;

  // Where the selected region comes from; older patterns have one dataset for both.
  $: referenceDataset =
    pattern?.searchDetail?.referenceDataset ?? pattern?.referenceDataset ?? pattern?.dataset;

  // The natural-language input the pattern was searched with.
  $: specInput = pattern?.searchSpec?.userInput || "";
  let activityPage = 1;
  let activityPatternKey = "";
  $: if (activityPatternKey !== `${pattern?.dataset}::${pattern?.id}`) {
    activityPatternKey = `${pattern?.dataset}::${pattern?.id}`;
    activityPage = 1;
  }
  $: activityPageCount = Math.max(1, Math.ceil(patternSessions.length / 10));
  $: if (activityPage > activityPageCount) activityPage = activityPageCount;
  $: activitySessions = patternSessions.slice((activityPage - 1) * 10, activityPage * 10);
  // let scoreCount = {};
  // $: {
  //   const temp = {};
  //   for (const session of patternSessions) {
  //     const score = Number(session.llmScore);
  //     temp[score] = (temp[score] || 0) + 1;
  //   }
  //   scoreCount = Object.fromEntries(
  //     Object.entries(temp).map(([k, v]) => [Number(k), v])
  //   );
  // }

  function normalizeName(s) {
    return s?.startsWith("Others-") ? "Others" : s;
  }

  // Saved patterns from every dataset can be compared, this pattern's own dataset first. The "Others"
  // baseline of a different dataset is hidden: only this dataset's own baseline makes sense here.
  $: filteredPatterns = searchPatternSet
    .filter((p) => p.id !== "pattern_0" || p.dataset === pattern.dataset)
    .sort(
    (a, b) => Number(b.dataset === pattern.dataset) - Number(a.dataset === pattern.dataset),
  );
  const optionLabel = (p) =>
    normalizeName(p.name) + (p.dataset !== pattern.dataset ? ` (${p.dataset})` : "");
  const keyOf = (p) => `${p.id}::${p.dataset}`;
  // Start from this pattern's own dataset baseline whenever a different pattern is opened or the choice disappears.
  $: {
    const patternKey = `${pattern?.dataset}::${pattern?.id}`;
    const fallback =
      filteredPatterns.find((p) => p.id === "pattern_0" && p.dataset === pattern.dataset) || filteredPatterns[0];
    if (patternKey !== lastPatternKey) {
      lastPatternKey = patternKey;
      selectedIdDataset = fallback ? keyOf(fallback) : "";
    } else if (fallback && !filteredPatterns.some((p) => keyOf(p) === selectedIdDataset)) {
      selectedIdDataset = keyOf(fallback);
    }
  }
</script>

<div>
  <div class="pattern-detail-header">
    <h2>Pattern "{pattern?.name}" Details</h2>
    <button class="close-button" aria-label="Close" on:click={handleBack}>✕</button>
  </div>

  <div class="pattern-info">
    <div class="pattern-icon-large" style="background-color: {pattern?.color}">
      {pattern?.name?.slice(0, 2).toUpperCase() || "?"}
    </div>
    <div class="pattern-stats">
      <h5 style="margin: 0;">Sessions dataset: {pattern?.dataset}</h5>
      <span> {patternSessions.length} sessions</span>
      {#if pattern?.searchSpec?.mode === "spec" || Number.isFinite(savedThreshold)}
        <span>
          Distance threshold τ: {Number.isFinite(savedThreshold)
            ? formatDistance(savedThreshold)
            : "not recorded (saved without a threshold)"}
        </span>
      {/if}
      <span
        >Created: {pattern?.metadata?.createdAt
          ? new Date(pattern.metadata.createdAt).toLocaleDateString()
          : "Recently"}</span
      >
      <div style="display: flex; align-items: center; gap: 10px;">
        <span
          >
          <span
            style="width: 10px; height: 10px; background-color: {pattern.color}; border-radius: 50%; display: inline-block;"
            aria-label="color dot"
          ></span>
          {pattern.name}</span
        >
        <span>VS</span>
        <select
          id="pattern-select"
          bind:value={selectedIdDataset}
        >
          {#each filteredPatterns as filteredPattern}
            <option value={`${filteredPattern.id}::${filteredPattern.dataset}`}>
              {optionLabel(filteredPattern)}
            </option>
          {/each}
        </select>
      </div>
      <span></span>
    </div>
  </div>

  <div class="pattern-item">
    {#if pattern?.searchDetail}
    <div class="pattern-header">
      <h5 style="margin: 0 0 4px 0;">Selection dataset: {referenceDataset}</h5>
    </div>
    <div class="pattern-header">
      <h5 style="margin: 0 0 4px 0;">Session: {pattern.searchDetail.sessionId?.slice(0, 4) ?? ""}</h5>
    </div>
    <div class="pattern-details">
      <div>
        Semantic Change: {pattern.searchDetail.dataRange?.scRange?.min?.toFixed(2) ?? "—"}
        - {pattern.searchDetail.dataRange?.scRange?.max?.toFixed(2) ?? "—"}
      </div>
      <div>
        Progress Range: {pattern.searchDetail.dataRange?.progressRange?.min?.toFixed(
          2,
        ) ?? "—"}% - {pattern.searchDetail.dataRange?.progressRange?.max?.toFixed(2) ?? "—"}%
      </div>
      <div>
        Counts: {pattern.searchDetail.count ?? "—"}
      </div>
    </div>
    <div style="display: flex; gap: 10px; align-items: flex-start;">
      <!-- Left: Bar Chart (Semantic Change) -->
      <div class="pattern-chart-preview small-preview" style="">
        <PatternChartPreview
          sessionId={pattern.searchDetail.sessionId}
          data={pattern.searchDetail.data}
          wholeData={pattern.searchDetail.wholeData}
          selectedRange={pattern.searchDetail.range}
          bind:this={chartRefs[pattern.searchDetail.sessionId]}
        />
      </div>
      <!-- Same look as the search panel's interpretation box, but read-only. Shows the saved user input and is
           left out when the pattern has none (no title, no empty box). -->
      {#if specInput.trim()}
        <div
          class="pattern-chart-preview small-preview"
          style="
            border: none;
            background: transparent;
            box-shadow: none;
            padding: 0;
          "
        >
          <div class="readonly-interpretation">
            <h3>Interpretation</h3>
            <textarea readonly rows="4" tabindex="-1" aria-label="Interpretation (read-only)" value={specInput}></textarea>
          </div>
        </div>
      {/if}
      <!-- <div style="margin-top: 15px; margin-left:10px; width: 40%">
        <div
          style="display: flex; align-items: center; font-size: 13px; color: #5f6368;"
        >
          <input
            type="checkbox"
            class="readonly"
            checked={pattern.searchDetail.flag.isProgressChecked}
            disabled
          />
          Writing Progress
          <div></div>
          <label class="switch" style="transform: translateY(1px);">
            <input
              type="checkbox"
              class="readonly"
              checked={pattern.searchDetail.flag.isExactSearchProgress}
              disabled
              hidden
            />
            <span class="slider readonly"></span>
          </label>
        </div>
        <div
          style="display: flex; align-items: center; font-size: 13px; color: #5f6368;"
        >
          <input
            type="checkbox"
            class="readonly"
            checked={pattern.searchDetail.flag.isTimeChecked}
            disabled
          />
          Time
          <div></div>
          <label class="switch" style="transform: translateY(1px);">
            <input
              type="checkbox"
              class="readonly"
              checked={pattern.searchDetail.flag.isExactSearchTime}
              disabled
              hidden
            />
            <span class="slider readonly"></span>
          </label>
        </div>
        <div style="font-size: 13px; color: #5f6368;">
          <input
            type="checkbox"
            class="readonly"
            checked={pattern.searchDetail.flag.isSourceChecked}
            disabled
          />
          Source(human/AI)
        </div>
        <div style="font-size: 13px; color: #5f6368;">
          <div>
            <input
              type="checkbox"
              class="readonly"
              checked={pattern.searchDetail.flag.isSemanticChecked}
              disabled
            />
            Semantic Expansion
          </div>
          <div style="margin-left: 20px; color: #5f6368;">
            <div>
              <input
                type="checkbox"
                class="readonly"
                checked={pattern.searchDetail.flag.isValueRangeChecked}
                disabled
              />
              Value Range
            </div>
            <div>
              <input
                type="checkbox"
                class="readonly"
                checked={pattern.searchDetail.flag.isValueTrendChecked}
                disabled
              />
              Value Trend
            </div>
          </div>
        </div>
      </div> -->
    </div>
    {:else}
      <div class="pattern-details">Detail unavailable</div>
    {/if}
    <slot name="refine" />
  </div>

  <div class="chart-legend">
    <div class="legend-item">
      <div
        class="color-box"
        style="background-color: {PURPLE}; border-color: {PURPLE}"
      ></div>
      <span>{title[0]}</span>
    </div>
    <div class="legend-item">
      <!-- <div
        class="color-box striped"
        style="
          border-color: {NOWColor};
          background-image: repeating-linear-gradient(
            -45deg,
            #999999 0 2px,
            transparent 1px 6px
          );
        "
      ></div> -->
      <div
        class="color-box"
        style="background-color: {GRAY}; border-color: {GRAY}"
      ></div>
      <span>{title[1]}</span>
    </div>
  </div>

  <div class="charts-grid">
    {#each featureKeys as key}
      <FeatureChart
        featureName={key}
        data={getFeatureValues(key, patternSessionIds)}
        {patternData}
        featureData={compareFeatureData}
        {flag}
        {title}
      />
    {/each}

    <!-- <ScoreSummaryChart
    rawData={scoreSummary}
    nowData={scoreCount}
    {flag}
    {title}
  />
  <OverallSemScoreChart
    {patternSessions}
    {overallSemScoreData}
    {overallSemScoreSummaryData}
    {flag}
    {title}
  />
  <PercentageChart
    {patternSessions}
    {percentageSummaryData}
    {percentageData}
    {flag}
    {title}
  />
  <LengthChart
    {patternSessions}
    {lengthData}
    {lengthSummaryData}
    {flag}
    {title}
  /> -->
  </div>

  <div class="table-container">
    <table class="pattern-sessions-table">
      <thead>
        <tr>
          <th class="center-col" style="min-width: 56px;">Topic</th>
          <th class="center-col" style="min-width: 56px;">Score</th>
          <th>Activity</th>
        </tr>
        <tr> </tr>
      </thead>
      <tbody>
        {#each activitySessions as sessionData, _ (sessionData.sessionId)}
          <tr class="session-row" on:click={() => handleRowClick(sessionData)}>
            <SessionCell
              {sessionData}
              {chartRefs}
              onRowClick={handleRowClick}
              onCategoryIconClick={() => {}}
              {getPromptCode}
              {getCategoryIcon}
              scoreMax={scoreMaxOf(pattern?.dataset ?? selectedDataset)}
              highlightPatterns={sessionData.pattern_indices || null}
            />
          </tr>
        {/each}

        {#if patternSessions.length === 0}
          <tr>
            <td class="empty-state">
              No sessions found in this pattern
            </td>
          </tr>
        {/if}
      </tbody>
    </table>
  </div>
  {#if activityPageCount > 1}
      <nav aria-label="Activity pages" style="display: flex; justify-content: center; align-items: center; gap: 12px; margin-top: 12px; margin-bottom: 12px;">
        <button class="search-pattern-button activity-page-button" disabled={activityPage === 1} on:click={() => activityPage -= 1}>Previous</button>
        <span>Page {activityPage} of {activityPageCount}</span>
        <button class="search-pattern-button activity-page-button" disabled={activityPage === activityPageCount} on:click={() => activityPage += 1}>Next</button>
      </nav>
    {/if}

  <div class="action-buttons">
    <!-- <button class="btn btn-secondary" on:click={handleEditPattern}>
      Edit Pattern
    </button> -->
    <button class="btn btn-danger" on:click={handleDeletePattern}>
      Delete Pattern
    </button>
  </div>
</div>

<style>
  .readonly-interpretation h3 {
    margin: 0 0 4px 0;
  }
  .readonly-interpretation textarea {
    width: 220px;
    height: 100px;
    padding: 0.5rem;
    border-radius: 4px;
    resize: none;
    line-height: 1.4;
    box-sizing: border-box;
    background: #fff;
    color: #333;
    cursor: default;
  }
  .readonly-interpretation textarea:focus {
    outline: none;
  }

  .activity-page-button:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  .pattern-detail-header {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    margin-bottom: 20px;
    padding-bottom: 15px;
    border-bottom: 2px solid #e0e0e0;
  }

  .pattern-detail-header h2 {
    margin: 0;
    font-size: 16px;
    font-weight: 600;
    color: #333;
  }

  .close-button {
    position: absolute;
    top: 0;
    right: 0;
    background: none;
    border: none;
    font-size: 16px;
    cursor: pointer;
    padding: 8px 12px;
    border-radius: 4px;
    transition: background-color 0.2s ease;
  }

  .close-button:hover {
    background-color: #f0f0f0;
  }

  .pattern-info {
    display: flex;
    align-items: center;
    gap: 15px;
    padding: 15px;
    background-color: #f8f9fa;
    border-radius: 8px;
  }

  .pattern-icon-large {
    width: 48px;
    height: 48px;
    border-radius: 8px;
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: bold;
    font-size: 18px;
    color: white;
  }

  .pattern-stats {
    display: flex;
    flex-direction: column;
    gap: 5px;
    font-size: 13px;
    color: #5f6368;
  }

  .table-container {
    background: white;
    border-radius: 8px;
    overflow: visible;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.1);
    margin: 0 auto 25px; /* centred in the panel */
    max-height: none;
    /* about as wide as the two chart columns above (2 x 250px), not the whole panel */
    width: 520px;
    max-width: 100%;
  }

  .pattern-sessions-table {
    width: 100%;
    border-collapse: collapse;
  }

  .pattern-sessions-table thead {
    background-color: #f8f9fa;
  }

  .pattern-sessions-table th {
    padding: 10px 15px;
    font-size: 13px;
    text-align: left;
    font-weight: 600;
    color: #333;
    border-bottom: 2px solid #e0e0e0;
  }

  .pattern-sessions-table th.center-col {
    text-align: center;
  }

  .pattern-sessions-table tbody {
    max-height: none;
    overflow: visible;
  }

  .session-row {
    /* the global .session-row (styles.css) is display:block, which pulls the topic/score/activity cells
       out of the table columns and stacks them under the first header */
    display: table-row;
    cursor: pointer;
    transition: background-color 0.2s ease;
    margin-bottom: 0px;
  }

  .session-row:hover {
    background-color: #f8f9fa;
  }

  .session-row:not(:last-child) {
    border-bottom: 1px solid #e0e0e0;
  }

  .activity-cell {
    vertical-align: top;
  }

  .empty-state {
    padding: 40px;
    text-align: center;
    color: #666;
    font-style: italic;
  }

  .action-buttons {
    display: flex;
    gap: 12px;
    justify-content: center;
    padding-top: 20px;
  }

  .btn {
    padding: 12px 24px;
    border: none;
    border-radius: 6px;
    font-size: 14px;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .btn-danger {
    background-color: #dc3545;
    color: white;
  }

  .btn-danger:hover {
    background-color: #c82333;
    transform: translateY(-1px);
  }

  .pattern-item {
    background-color: #f8f9fa;
    border-radius: 6px;
    padding: 20px;
    margin-bottom: 12px;
  }

  .pattern-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
  }

  .pattern-details {
    font-size: 13px;
    color: #5f6368;
    margin-bottom: 10px;
  }

  .pattern-chart-preview {
    width: 240px;
    height: 192px;
    border: 1px solid #e0e0e0;
    border-radius: 4px;
    margin-top: 10px;
    background-color: white;
  }

  .charts-grid {
    display: grid;
    grid-template-columns: repeat(2, 1fr);
  }

  .chart-legend {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
  }

  .legend-item {
    display: flex;
    align-items: center;
    gap: 5px;
    margin-bottom: 5px;
    font-size: 10px;
  }

  .color-box {
    width: 12px;
    height: 12px;
    border: 0.3px solid #000;
  }
</style>
