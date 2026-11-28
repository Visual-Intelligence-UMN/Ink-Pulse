<script lang="ts">
  import { createEventDispatcher } from "svelte";
  import SessionCell from "./sessionCell.svelte";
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
  export let userInputStore;

  const init = searchPatternSet.find(
    (p) => p.id === "pattern_0" && p.dataset === pattern.dataset,
  );
  let featureData = init?.featuredata || [];

  $: featureKeys =
    featureData.length > 0
      ? Object.keys(featureData[0]).filter((k) => k !== "session_id")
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
  let patternData = featureData;
  let flag = "overall";
  // Feature rows of the dataset the compared pattern belongs to (its sessions are looked up here).
  let compareFeatureData = featureData;
  // `init` is missing when this pattern's dataset has not been opened yet.
  let selectedIdDataset = init ? `${init.id}::${init.dataset}` : "";
  $: title = [
    pattern?.name,
    normalizeName(findPatternByKey(selectedIdDataset)?.name),
  ] as [string, string];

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

  function handleRowClick(sessionData) {
    dispatch("row-click", { sessionData });
  }

  function getPromptCode(sessionId) {
    const found = sessions.find((s) => s.session_id === sessionId);
    return found?.prompt_code ?? "";
  }

  function getCategoryIcon(promptCode) {
    return getCategoryIconBase(promptCode, selectedDataset);
  }

  function findPatternByKey(key) {
    if (!key) return;
    const [id, dataset] = key.split("::");
    return searchPatternSet.find((p) => p.id === id && p.dataset === dataset);
  }

  function handleSelectChange(event) {
    const selectedKey = event.target.value;
    selectedIdDataset = selectedKey;
    const select = findPatternByKey(selectedKey);
    if (!select) return;
    compareFeatureData =
      searchPatternSet.find((p) => p.id === "pattern_0" && p.dataset === select.dataset)
        ?.featuredata || [];

    const [selectedValue, _] = selectedKey.split("::");

    if (selectedValue === "pattern_0") {
      flag = "overall";
      title = [pattern.name, normalizeName(select?.name)];
      patternData = select?.featuredata;
      // scoreSummary = select?.scoreSummary;
      // percentageSummaryData = select?.percentageSummaryData;
      // percentageData = select?.percentageData;
      // lengthData = select?.lengthData;
      // lengthSummaryData = select?.lengthSummaryData;
      // overallSemScoreData = select?.overallSemScoreData;
      // overallSemScoreSummaryData = select?.overallSemScoreSummaryData;
    } else {
      flag = selectedValue;
      title = [pattern.name, normalizeName(select?.name)];
      const selectData = select?.pattern || [];
      patternData = selectData.map((item) => item.sessionId);
      // const patternSessions = select.pattern || [];
      // const temp = {};
      // for (const session of patternSessions) {
      //   const score = Number(session.llmScore);
      //   temp[score] = (temp[score] || 0) + 1;
      // }
      // scoreSummary = Object.fromEntries(
      //   Object.entries(temp).map(([k, v]) => [Number(k), v])
      // );
      // percentageSummaryData = select.pattern;
      // lengthSummaryData = select.pattern;
      // overallSemScoreSummaryData = select.pattern;
    }
  }

  $: patternSessions = pattern?.pattern || [];
  $: savedThreshold = pattern?.reproducibility?.threshold ?? pattern?.threshold ?? pattern?.artifact?.threshold;
  $: savedSessionDistances = pattern?.reproducibility?.sessionBestDistances ?? pattern?.artifact?.sessionBestDistances ?? null;
  const sessionBestDistance = (sessionData) =>
    Number.isFinite(sessionData?.bestDistance)
      ? sessionData.bestDistance
      : savedSessionDistances?.[sessionData?.sessionId];
  $: hasSessionDistances = patternSessions.some((s) => Number.isFinite(sessionBestDistance(s)));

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

  // Patterns from every dataset can be compared; this pattern's own dataset comes first.
  $: filteredPatterns = [...searchPatternSet].sort(
    (a, b) => Number(b.dataset === pattern.dataset) - Number(a.dataset === pattern.dataset),
  );
  const optionLabel = (p) =>
    normalizeName(p.name) + (p.dataset !== pattern.dataset ? ` (${p.dataset})` : "");
  $: {
    if (
      selectedIdDataset &&
      !filteredPatterns.find(
        (p) => `${p.id}::${p.dataset}` === selectedIdDataset,
      )
    ) {
      const defaultPattern =
        filteredPatterns.find((p) => p.id === "pattern_0" && p.dataset === pattern.dataset) ||
        filteredPatterns[0];
      if (defaultPattern) {
        const dataset = defaultPattern.dataset.startsWith("Others-")
          ? "Others"
          : defaultPattern.dataset;

        selectedIdDataset = `${defaultPattern.id}::${dataset}`;
        handleSelectChange({ target: { value: selectedIdDataset } });
      }
    }
  }
</script>

<div>
  <div class="pattern-detail-header">
    <button class="back-button" on:click={handleBack}> ← Back </button>
    <h2>Pattern "{pattern?.name}" Details</h2>
    <button class="close-button" on:click={handleBack}>✕</button>
  </div>

  <div class="pattern-info">
    <div class="pattern-icon-large" style="background-color: {pattern?.color}">
      {pattern?.name?.slice(0, 2).toUpperCase() || "?"}
    </div>
    <div class="pattern-stats">
      <span> {patternSessions.length} sessions</span>
      {#if pattern?.searchSpec?.mode === "spec" || Number.isFinite(savedThreshold)}
        <span>
          Distance threshold τ: {Number.isFinite(savedThreshold)
            ? formatDistance(savedThreshold)
            : "not recorded (saved without a threshold)"}
        </span>
      {/if}
      <span
        >📅 Created: {pattern?.metadata?.createdAt
          ? new Date(pattern.metadata.createdAt).toLocaleDateString()
          : "Recently"}</span
      >
      <div style="display: flex; align-items: center; gap: 10px;">
        <span
          >⚖️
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
          on:change={handleSelectChange}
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
      <h5 style="margin: 0 0 4px 0;">Dataset: {pattern?.dataset}</h5>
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
      <div
        class="pattern-chart-preview small-preview"
        style="
          border: none;
          background: transparent;
          box-shadow: none;
          padding: 0;
        "
      >
        <div
          style="
            font-size: 13px;
            color: #5f6368;
            overflow-wrap: anywhere;
            word-break: break-word;
            white-space: normal;
          "
        >
          <!-- Saved user input; falls back to the live input for patterns that have none. -->
          {specInput || $userInputStore}
        </div>
      </div>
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
          <th style="width: 100%">Activity</th>
          {#if hasSessionDistances}
            <th style="white-space: nowrap;">Best Distance</th>
          {/if}
        </tr>
        <tr> </tr>
      </thead>
      <tbody>
        {#each activitySessions as sessionData, _ (sessionData.sessionId)}
          <tr class="session-row" on:click={() => handleRowClick(sessionData)}>
            <td class="activity-cell">
              <SessionCell
                {sessionData}
                {chartRefs}
                onRowClick={handleRowClick}
                onCategoryIconClick={() => {}}
                {getPromptCode}
                {getCategoryIcon}
                highlightPatterns={sessionData.pattern_indices || null}
              />
            </td>
            {#if hasSessionDistances}
              <td class="distance-cell">
                {#if Number.isFinite(sessionBestDistance(sessionData))}
                  d = {formatDistance(sessionBestDistance(sessionData))}
                {/if}
              </td>
            {/if}
          </tr>
        {/each}

        {#if patternSessions.length === 0}
          <tr>
            <td colspan={hasSessionDistances ? 2 : 1} class="empty-state">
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
  .activity-page-button:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  .pattern-detail-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 20px;
    padding-bottom: 15px;
    border-bottom: 2px solid #e0e0e0;
  }

  .pattern-detail-header h2 {
    margin: 0;
    font-size: 24px;
    color: #333;
  }

  .back-button,
  .close-button {
    background: none;
    border: none;
    font-size: 16px;
    cursor: pointer;
    padding: 8px 12px;
    border-radius: 4px;
    transition: background-color 0.2s ease;
  }

  .back-button:hover,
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
    font-size: 14px;
    color: #666;
  }

  .table-container {
    background: white;
    border-radius: 8px;
    overflow: visible;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.1);
    margin-bottom: 25px;
    max-height: none;
  }

  .pattern-sessions-table {
    width: 100%;
    border-collapse: collapse;
  }

  .pattern-sessions-table thead {
    background-color: #f8f9fa;
  }

  .pattern-sessions-table th {
    padding: 15px;
    text-align: left;
    font-weight: 600;
    color: #333;
    border-bottom: 2px solid #e0e0e0;
  }

  .pattern-sessions-table tbody {
    max-height: none;
    overflow: visible;
  }

  .session-row {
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

  .distance-cell {
    vertical-align: middle;
    white-space: nowrap;
    padding: 0 16px;
    font-size: 13px;
    color: #5f6368;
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
