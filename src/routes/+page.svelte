<script>
  import { onMount, onDestroy } from "svelte";
  import "chartjs-adapter-date-fns";
  import { writable } from "svelte/store";
  import { tick } from "svelte";
  import { base } from "$app/paths";
  import tippy from "tippy.js";
  import "tippy.js/dist/tippy.css";
  import { get } from "svelte/store";
  import LineChart from "../components/lineChart.svelte";
  import BarChartY from "../components/barChartY.svelte";
  import * as d3 from "d3";
  // import PatternChartPreview from "../components/patternChartPreview.svelte";
  // import PatternChartPreviewSerach from "../components/patternChartPreviewSerach.svelte";
  import SkeletonLoading from "../components/skeletonLoading.svelte";
  import { getCategoryIcon as getCategoryIconBase } from "../components/topicIcons.js";
  import "../components/styles.css";
  import LineChartPreview from "../components/lineChartPreview.svelte";
  import SessionCell from "../components/sessionCell.svelte";
  import SavePanel from "../components/savePanel.svelte";
  import PatternDetailView from "../components/PatternDetailView.svelte";
  import SavedPatternsBar from "../components/SavedPatternsBar.svelte";
  import ConfirmDialog from "../components/ConfirmDialog.svelte";
  import EditPatternDialog from "../components/EditPatternDialog.svelte";
  import {
    searchPatternSet,
    exportDB,
    exportSinglePattern,
    triggerImport,
    loadPattern,
  } from "../components/cache.js";
  import RankWorker from "../workers/rankWorker.js?worker";
  import {
    rankVectors,
    rankVectorsInWorkers,
    buildCandidateVector,
    buildReferenceVector,
    computeRankingStats,
    blocksOf,
    hasActiveWeights,
    computeSpecStats,
    rankSpecCandidates,
    specSessionSpan,
    specAttributeDistances,
    specWeights,
    updateFeedbackWeights,
    applyGroupManualWeight,
    pushWeightHistory,
    popWeightHistory,
    initialWeights,
    restoreWeights,
    updateWeights,
    rerankCandidates,
  } from "$lib/ranking.js";
  // import WeightPanel from "../components/weightPanel.svelte";
  import Papa from "papaparse";
  import JSZip from "jszip";
  import initSqlJs from "sql.js";
  import { getDB } from "$lib/dbLoader";
  import { scoreMaxOf } from "$lib/scoreScale.js";
  import { readSegmentResults } from "$lib/db/read";
  import { browser } from "$app/environment";
  import Interpreter from "../components/interpreter.svelte";
  import sourceColorManager from "../components/sourceColorManager.js";
  import ColorSettingsPanel from "../components/ColorSettingsPanel.svelte";
  import ExplanationList from "../components/explanationList.svelte";
  import {
    REFINE_SYSTEM_PROMPT,
    SPEC_PROMPT_HASH,
    DEFAULT_FEATURE_CATALOG_CSV,
    buildRefineInput,
    convertChartBlocksToCatalogBlocks,
    describeSpecChanges,
    hashPrompt,
    loadFeatureCatalog,
    refineWithRepair,
    validateRefineSpec,
  } from "$lib/interpreterPrompt.js";
  import { bindAnchors, buildSegmentTable, dropConstraintOnlyAttributes, estimateSpecSearchCost, mergeOverlappingWindows, requiredTurnOrder, runSpecSql, specCompatibility, specSearchValidationMessage } from "$lib/patternSpec.js";
  import { loadApiKey, loadProvider, sendChat, BEDROCK_MODEL } from "$lib/chat.js";
  import {
    createSpecRerankRunner,
    DEFAULT_SEGMENTATION,
    makeSpecSearchRecord,
    prioritySignature,
    attributeIdsSignature,
    buildReproducibility,
    checkSpecCompatibility,
    missingFeatureData,
    selectSearchMode,
    formatDistance,
    shouldRerankSpec,
    USE_SPEC_INTERPRETER,
  } from "$lib/specSearch.js";

  let specInterpretation = null;
  let specRankState = null;
  let feedbackRankState = null;
  let lastSearchedFilterSig = null;
  const tooManyWindows = "This pattern allows too many window lengths to search. Narrow the length range.";
  const filterSignature = (interp) => {
    if (!interp?.draft) return null;
    const { constraints, span } = interp.draft;
    return JSON.stringify({ constraints, pending: interp.pendingIds ?? [], span: {
      ...span, anchors: span.anchors.map(({ id, selector, after, predicate }) => ({ id, selector, after, predicate })),
    } });
  };
  let isReranking = false;
  $: isRankingBusy = isSearch === 1 || isReranking;
  const specRerankRunner = createSpecRerankRunner((draft, { candidates, referenceBlocks, options, weightsOverride }) =>
    rankSpecCandidates(candidates, referenceBlocks, draft, weightsOverride ? { ...options, weights: weightsOverride } : options),
  );
  $: specEnabled = USE_SPEC_INTERPRETER && !isTest;

  let exp_result = {
    explanations: [],
    filters: []
  };

  let isTest = false;

  let chartRefs = {};
  // Keep one visible batch live and freeze prior visible batches as SVG previews.
  let searchResultBarContainersBySegmentId = {};
  let searchResultLineContainersBySegmentId = {};
  let frozenSegmentIds = new Set();
  let pendingFreezeSegmentIds = [];
  let barPreviewImageBySegmentId = {};
  let linePreviewImageBySegmentId = {};
  let isFreezingBatch = false;
  let filterButton;
  let collapseButton;
  let selectionMode = false;
  let brushIsX = false;
  let selectedPatterns = {};

  // Color settings panel
  let showColorSettings = false;
  let knownSources = [];
  let colorSourcesFor = null;

  // Chart axis selection
  let barChartXAxis = "progress";
  let barChartYAxis = "semantic_change";

  // LineChart axis selection
  let lineChartXAxis = "time";
  let lineChartYAxis = "progress";

  // Dynamic attribute configuration (for auto-adaptation)
  let barChartAttributeConfig = {
    progress: {
      label: "Writing length",
      getValue: (item) => ((item.start_progress + item.end_progress) / 2) * 100,
      getStart: (item) => item.start_progress * 100,
      getEnd: (item) => item.end_progress * 100,
      hasRange: true,
      domain: [0, 100],
    },
    time: {
      label: "Time (min)",
      getValue: (item) => (item.start_time + item.end_time) / 2 / 60,
      getStart: (item) => item.start_time / 60,
      getEnd: (item) => item.end_time / 60,
      hasRange: true,
      domain: null,
    },
    semantic_change: {
      label: "Semantic Change",
      getValue: (item) => item.residual_vector_norm,
      hasRange: false,
      domain: [0, 1],
    },
  };

  let availableBarChartFields = [
    { key: "progress", label: "Progress" },
    { key: "time", label: "Time" },
    { key: "semantic_change", label: "Semantic Change" },
  ];

  let lineChartAttributeConfig = {
    time: {
      label: "Time (min)",
      getValue: (item) => item.time,
      domain: null,
    },
    progress: {
      label: "Writing Length",
      getValue: (item) => item.percentage,
      domain: [0, 100],
    },
  };

  let availableLineChartFields = [
    { key: "time", label: "Time" },
    { key: "progress", label: "Progress" },
  ];
  let showPatternSearch = false;
  let exactSourceButton;
  let exactTrendButton;
  let searchDetail = null;
  let sharedSelection;
  let exactProgressButton;
  let exactTimeButton;

  let lastSharedSelection = null;
  $: if (sharedSelection) {
    // console.log("selectedPatterns", selectedPatterns);
    // console.log("sharedSelection", sharedSelection);
    if (sharedSelection !== lastSharedSelection) {
      isSearch = 0; // reset search state; 0: not searching, 1: searching, 2: search done
      lastSharedSelection = sharedSelection;
    }
  }

  function initTippy(el, content) {
    if (!el._tippy) {
      tippy(el, {
        content,
        placement: "top",
      });
    }
  }
  $: filterButton && initTippy(filterButton, "Filter based on prompt type");
  $: collapseButton && initTippy(collapseButton, "Collapse/Expand table view");

  onMount(() => {
    loadPattern("patterns/load");
  });

  let dataDict = {
    init_text: "", // Initial text
    init_time: "", // Start time
    json: [], // all operation
    text: "", // final text
    action: [], // insert, delete and suggestion-open operation
    end_time: "",
  };
  let chartData = []; // chart data
  let currentTime = 0;
  let paragraphTime = [];
  let paragraphColor = [];
  let selectedSession = [];
  let sessions = [];
  let time0 = null; // process bar's start time
  let time100 = null; // process bar's end time
  let endTime = null; // last paragraph time
  let isOpen = false;
  export const selectedTags = writable([]);
  let filterOptions = [];
  let showMulti = false;
  export const storeSessionData = writable(new Map());
  export const storeSessionSummaryData = writable(new Map());
  let tableData = [];
  let firstSession = true;
  export const filterTableData = writable([]);
  // store to track filter states
  const promptFilterStatus = writable({});
  const margin = { top: 20, right: 0, bottom: 30, left: 50 };
  const height = 150;
  let yScale = d3
    .scaleLinear()
    .domain([0, 100])
    .range([height - margin.top - margin.bottom, 0]);
  let yScaleFactor = (height - margin.top - margin.bottom) / 100;
  let xScaleBarChartFactor;
  let xScaleLineChartFactor;

  let zoomTransforms = {};
  export const clickSession = writable(null);
  let patternData = [];
  let RangeSlider = null;
  let writingProgressRange = [];
  let timeRange = [];
  let sourceRange = [];
  let semanticRange = [];
  let semanticData = [];
  let semanticTrend = [];
  onMount(async () => {
    const mod = await import("svelte-range-slider-pips");
    RangeSlider = mod.default;
  });
  let currentView = "landing";
  let selectedPatternForDetail = null;
  let refineText = "";
  let refineMessage = "";
  let refineError = "";
  let refineRequest = null;
  let refineApply = null;
  let refinePreview = null;
  let refineNumber = 0;
  $: discardStaleRefine(selectedPatternForDetail, selectedDataset, refineText, catalogToken, refineNumber, currentView);
  let activePatternId = null;

  // Loading state for pattern import
  let isImporting = false;

  // Confirm dialog state
  let showDeleteConfirm = false;
  let patternToDelete = null;

  // Edit pattern dialog state
  let showEditDialog = false;
  let patternToEdit = null;

  // Search functionality
  let searchQuery = "";
  let searchResults = [];
  let showSearchResults = false;

  // Export functionality
  let showExportMenu = false;
  // Menu is position: fixed so it is not clipped by the panel; placed under the Download button.
  let exportMenuStyle = "";
  let isProgressChecked = false;
  let isTimeChecked = false;
  let isSourceChecked = true;
  let isSemanticChecked = true;
  let isValueRangeChecked = true;
  let isValueTrendChecked = true;

  // Playback control variables
  let isPlaying = false;
  let playbackIndex = 0;
  let playbackTimer = null;
  let playbackSpeed = 1; // Default 1x speed (real-time)
  const SPEED_OPTIONS = [10, 50, 100]; // Available speed options
  const icons = [
    `${base}/play.svg`,
    `${base}/doubleplay.svg`,
    `${base}/tripleplay.svg`,
  ];
  $: TIME_PER_MIN_MS = 60000 / playbackSpeed; // 1 real minute -> calculated ms based on speed

  $: if (!isSemanticChecked) {
    isValueRangeChecked = false;
    isValueTrendChecked = false;
  }
  let lastSession = null;
  let datasets = [];
  let selectedDataset = "creative";
  let catalogToken = null;
  $: featureCatalog = catalogToken?.catalog ?? [];
  const getCatalogToken = () => catalogToken;
  let interpretedQuery = null;
  // The last interpreted query (user text, LLM request and answer, explanations, filters, SQL).
  let lastInterpretation = null;
  // How the current search results were produced; set when a search starts, saved with the pattern.
  let searchSpec = null;
  const isVariableSpecSearch = (record) => record?.mode === "spec" &&
    record.spec.span.min_blocks !== record.spec.span.max_blocks;
  const displayedResultCount = (record, results, removed) =>
    isVariableSpecSearch(record) && removed.size
      ? results.filter((group) => !removed.has(group[0]?.segmentId)).length : results.length;

  // Reset playback state when session changes
  let lastPlaybackSessionId = null;
  $: if ($clickSession?.sessionId !== lastPlaybackSessionId) {
    lastPlaybackSessionId = $clickSession?.sessionId || null;
    if ($clickSession?.chartData?.length) {
      playbackIndex = findIndexFromTime(
        $clickSession.chartData,
        $clickSession.currentTime || 0,
      );
    } else {
      playbackIndex = 0;
    }
    clearPlaybackTimer();
    isPlaying = false;
  }

  export const patternDataList = writable([]);
  export const initData = writable([]);
  let currentResults = {};
  let isSearch = 0; // 0: not searching, 1: searching, 2: search done
  let searchCount = 5; // count of search results
  export const showResultCount = writable(searchCount); // count of results to show in the UI

  let isExactSearchSource = true;
  let isExactSearchTrend = true;
  let isExactSearchProgress = false;
  let isExactSearchTime = false;
  $: if (!isSemanticChecked || !isValueTrendChecked) {
    isExactSearchTrend = false;
  }
  $: if (isValueTrendChecked) {
    isExactSearchTrend = true;
  }
  $: if (isSourceChecked) {
    isExactSearchSource = true;
  }
  $: if (!isSourceChecked) {
    isExactSearchSource = false;
  }
  $: if (!isProgressChecked) {
    isExactSearchProgress = false;
  }
  $: if (!isTimeChecked) {
    isExactSearchTime = false;
  }

  export const displaySessions = writable([]);
  $: {
    let newDisplaySessions = [];
    if (selectedCategoryFilter) {
      newDisplaySessions = sessionsOfTopic(selectedCategoryFilter);
    } else if (!groupingMode) {
      newDisplaySessions = $initData;
    } else if (Object.keys(groupedSessions).length > 0) {
      newDisplaySessions = Object.values(groupedSessions).flat();
    } else if (sortedSessions.length > 0) {
      newDisplaySessions = sortedSessions;
    } else {
      newDisplaySessions = $initData;
    }

    displaySessions.set(newDisplaySessions);
  }

  let removedResultIds = new Set();
  let excludedExamples = [];
  let keptResultIds = new Set();
  let specWeightState = null;
  // Weights before any feedback plus one entry per deleted result (App. C.3/C.4), so a
  // saved pattern can replay the exact displayed order. Null once priorities/weights are edited.
  let rankHistory = null;
  let specRankHistory = null;

  function activeWeightStateFor(
    reference,
    rankState = specRankState,
    weightState = specWeightState,
    mode = searchSpec?.mode,
  ) {
    if (rankState && rankState.reference === reference && mode === "spec") {
      return {
        weights: rankState.weights,
        locked: rankState.locked,
        canUndo: (rankState.weightHistory?.length ?? 0) > 0,
        attributes: rankState.attributes,
        isFeedbackActive: Boolean(rankState.isFeedbackActive),
      };
    }
    if (weightState && weightState.reference === reference) {
      return {
        weights: weightState.weights,
        locked: weightState.locked,
        canUndo: (weightState.history?.length ?? 0) > 0,
        attributes: weightState.attributes,
        isFeedbackActive: Boolean(weightState.isFeedbackActive),
      };
    }
    return null;
  }

  function getFeedbackDistances(state, ids) {
    const cache = state?.options?.descriptorCache;
    if (!cache?.ref || !cache?.rows || !state?.candidateIndexById) return [];
    const out = [];
    for (const id of ids) {
      const idx = state.candidateIndexById.get(id);
      if (idx !== undefined && cache.rows[idx]) {
        out.push(specAttributeDistances(cache.rows[idx], cache.ref));
      }
    }
    return out;
  }

  async function rerankWithFeedbackWeights(nextWeights, restoredOrder = null) {
    const state = specRankState;
    if (!state || searchSpec?.mode !== "spec") return;
    const seq = specRerankRunner.nextSeq();
    const panel = typeof document !== "undefined" ? document.querySelector(".pattern-panel-content") : null;
    const savedScrollTop = panel ? panel.scrollTop : null;
    isReranking = true;
    isLoadingMore = false;
    try {
      const finalScore = rankSpecCandidates(
        state.candidates,
        state.referenceBlocks,
        state.spec,
        { ...state.options, weights: nextWeights },
      );
      if (!specRerankRunner.isCurrent(seq) || specRankState !== state) return;
      const variable = isVariableSpecSearch(searchSpec);
      const fullData = Array.isArray(restoredOrder)
        ? restoredOrder
            .filter((id) => !removedResultIds.has(id))
            .map((id) => state.idToData[id])
            .filter(Boolean)
        : variable
          ? mergeOverlappingWindows(finalScore.map(([id]) => state.metadata.get(id)), {
            spec: state.spec, removedIds: removedResultIds,
          }).map(({ segmentId }) => state.idToData[segmentId])
          : finalScore
            .filter(([segmentId]) => !removedResultIds.has(segmentId))
            .map(([segmentId]) => state.idToData[segmentId]);
      searchCount = fullData.length;
      specRankState = {
        ...state,
        distances: new Map(finalScore),
      };
      if (fullData.length && get(showResultCount) === 0) {
        showResultCount.set(Math.min(15, fullData.length));
      }
      await patternDataLoad(fullData, Math.max(30, get(showResultCount)), seq);
      if (panel && savedScrollTop !== null && specRerankRunner.isCurrent(seq)) {
        await tick();
        if (specRerankRunner.isCurrent(seq)) {
          panel.scrollTop = savedScrollTop;
        }
      }
    } finally {
      if (specRerankRunner.isCurrent(seq)) {
        isReranking = false;
      }
    }
  }

  function weightsEqual(a, b, eps = 1e-12) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!Number.isFinite(a[i]) || !Number.isFinite(b[i]) || Math.abs(a[i] - b[i]) > eps) {
        return false;
      }
    }
    return true;
  }

  function pushRankHistory(state) {
    return [
      ...(state.weightHistory ?? []),
      {
        weights: [...state.weights],
        isFeedbackActive: Boolean(state.isFeedbackActive),
        keptIds: new Set(state.keptIds ?? []),
        rejectedIds: new Set(state.rejectedIds ?? []),
        orderedIds: allSearchResults.map((group) => group[0]?.segmentId).filter(Boolean),
        showResultCount: get(showResultCount),
        specRankHistory: specRankHistory
          ? {
              initialWeights: [...specRankHistory.initialWeights],
              steps: specRankHistory.steps.map((s) => ({ ...s, weights: [...s.weights] })),
            }
          : null,
      },
    ];
  }

  function popRankHistory(history) {
    if (!Array.isArray(history) || history.length === 0) {
      return { snapshot: null, history: [] };
    }
    const entry = history[history.length - 1];
    const nextHistory = history.slice(0, -1);
    if (Array.isArray(entry)) {
      return {
        snapshot: {
          weights: [...entry],
          isFeedbackActive: nextHistory.length > 0,
          keptIds: new Set(),
          rejectedIds: new Set(),
          orderedIds: null,
          showResultCount: null,
          specRankHistory: null,
        },
        history: nextHistory,
      };
    }
    return {
      snapshot: {
        weights: [...entry.weights],
        isFeedbackActive: Boolean(entry.isFeedbackActive),
        keptIds: new Set(entry.keptIds ?? []),
        rejectedIds: new Set(entry.rejectedIds ?? []),
        orderedIds: Array.isArray(entry.orderedIds) ? [...entry.orderedIds] : null,
        showResultCount: Number.isFinite(entry.showResultCount) ? entry.showResultCount : null,
        specRankHistory: entry.specRankHistory ?? null,
      },
      history: nextHistory,
    };
  }

  function toggleKeepPattern(segmentId) {
    if (searchSpec?.mode !== "spec" || !specRankState || isRankingBusy) return;
    const nextKept = new Set(keptResultIds);
    if (nextKept.has(segmentId)) {
      nextKept.delete(segmentId);
      specRankState.keptIds.delete(segmentId);
    } else {
      nextKept.add(segmentId);
      specRankState.keptIds.add(segmentId);
    }
    keptResultIds = nextKept;
  }

  function ensurePreSearchWeightState() {
    if (!specInterpretation?.draft) return null;
    const ref = specInterpretation.reference;
    const sig = attributeIdsSignature(specInterpretation.draft.attributes);
    const prioSig = prioritySignature(specInterpretation.draft.attributes);
    if (
      specWeightState &&
      specWeightState.reference === ref &&
      specWeightState.attributeIdsSig === sig &&
      specWeightState.prioritiesSig === prioSig
    ) {
      return specWeightState;
    }
    const { attributes, weights } = specWeights(specInterpretation.draft, featureCatalog, 1);
    specWeightState = {
      reference: ref,
      attributeIdsSig: sig,
      prioritiesSig: prioSig,
      attributes,
      weights,
      locked: weights.map(() => false),
      history: [],
      isFeedbackActive: false,
    };
    return specWeightState;
  }

  function handleWeightEdit({ detail }) {
    const { indices, value } = detail;
    if (specRankState && searchSpec?.mode === "spec" && specRankState.reference === specInterpretation?.reference) {
      const nextWeights = applyGroupManualWeight(specRankState.weights, indices, value, specRankState.locked);
      const nextHistory = pushRankHistory(specRankState);
      specRankHistory = null;
      specRankState = {
        ...specRankState,
        weights: nextWeights,
        weightHistory: nextHistory,
        isFeedbackActive: true,
      };
      rerankWithFeedbackWeights(nextWeights);
      return;
    }
    const pre = ensurePreSearchWeightState();
    if (!pre) return;
    const nextWeights = applyGroupManualWeight(pre.weights, indices, value, pre.locked);
    specWeightState = {
      ...pre,
      weights: nextWeights,
      history: pushWeightHistory(pre.history, pre.weights),
      isFeedbackActive: true,
    };
  }

  function handleWeightLock({ detail }) {
    const { indices, locked } = detail;
    if (specRankState && searchSpec?.mode === "spec" && specRankState.reference === specInterpretation?.reference) {
      const nextLocked = [...specRankState.locked];
      for (const i of indices) nextLocked[i] = Boolean(locked);
      specRankState = { ...specRankState, locked: nextLocked };
      return;
    }
    const pre = ensurePreSearchWeightState();
    if (!pre) return;
    const nextLocked = [...pre.locked];
    for (const i of indices) nextLocked[i] = Boolean(locked);
    specWeightState = { ...pre, locked: nextLocked };
  }

  function handleWeightUndo() {
    if (specRankState && searchSpec?.mode === "spec" && specRankState.reference === specInterpretation?.reference) {
      const { snapshot, history } = popRankHistory(specRankState.weightHistory);
      if (!snapshot) return;
      keptResultIds = new Set(snapshot.keptIds);
      removedResultIds = new Set(snapshot.rejectedIds);
      excludedExamples = [...snapshot.rejectedIds];
      specRankHistory = snapshot.specRankHistory;
      if (Number.isFinite(snapshot.showResultCount)) {
        showResultCount.set(Math.max(get(showResultCount), snapshot.showResultCount));
      }
      specRankState = {
        ...specRankState,
        weights: snapshot.weights,
        weightHistory: history,
        isFeedbackActive: snapshot.isFeedbackActive,
        keptIds: new Set(snapshot.keptIds),
        rejectedIds: new Set(snapshot.rejectedIds),
      };
      rerankWithFeedbackWeights(snapshot.weights, snapshot.orderedIds);
      return;
    }
    if (specWeightState && specWeightState.reference === specInterpretation?.reference) {
      const { previous, history } = popWeightHistory(specWeightState.history);
      if (!previous) return;
      specWeightState = { ...specWeightState, weights: previous, history, isFeedbackActive: history.length > 0 };
    }
  }

  const removepattern = async (segmentId) => {
    if (isRankingBusy || isLoadingMore || isSaving) return;
    const orderedIds = allSearchResults.map((group) => group[0]?.segmentId);
    const rejectedIndex = orderedIds.indexOf(segmentId);
    const previousLoadedCount = loadedResultCount;
    removedResultIds = new Set([...removedResultIds, segmentId]);
    if (!excludedExamples.includes(segmentId)) {
      excludedExamples = [...excludedExamples, segmentId];
    }
    patternDataList.update((patternList) =>
      patternList.filter((pattern) => pattern.segmentId !== segmentId),
    );
    const nextFrozen = new Set(frozenSegmentIds);
    nextFrozen.delete(segmentId);
    frozenSegmentIds = nextFrozen;
    pendingFreezeSegmentIds = pendingFreezeSegmentIds.filter(
      (id) => id !== segmentId,
    );
    const nextBarImages = { ...barPreviewImageBySegmentId };
    const nextLineImages = { ...linePreviewImageBySegmentId };
    const nextBarContainers = { ...searchResultBarContainersBySegmentId };
    const nextLineContainers = { ...searchResultLineContainersBySegmentId };
    delete nextBarImages[segmentId];
    delete nextLineImages[segmentId];
    delete nextBarContainers[segmentId];
    delete nextLineContainers[segmentId];
    barPreviewImageBySegmentId = nextBarImages;
    linePreviewImageBySegmentId = nextLineImages;
    searchResultBarContainersBySegmentId = nextBarContainers;
    searchResultLineContainersBySegmentId = nextLineContainers;
    showResultCount.update((count) => Math.max(0, count - 1));

    if (searchSpec?.mode === "spec" && specRankState) {
      const state = specRankState;
      if (keptResultIds.has(segmentId)) {
        const nextKept = new Set(keptResultIds);
        nextKept.delete(segmentId);
        keptResultIds = nextKept;
        state.keptIds.delete(segmentId);
      }
      state.rejectedIds.add(segmentId);
      const nextHistory = pushRankHistory(state);
      const keptDistances = getFeedbackDistances(state, state.keptIds);
      const rejectedDistances = getFeedbackDistances(state, state.rejectedIds);
      const nextWeights = updateFeedbackWeights(state.weights, keptDistances, rejectedDistances, {
        locked: state.locked,
      });
      specRankHistory?.steps.push({ rejectedId: segmentId, weights: [...nextWeights] });
      const finalScore = rankSpecCandidates(
        state.candidates,
        state.referenceBlocks,
        state.spec,
        { ...state.options, weights: nextWeights },
      );
      const prefixIds = rejectedIndex >= 0
        ? orderedIds.slice(0, rejectedIndex).filter((id) => !removedResultIds.has(id))
        : [];
      const prefixSet = new Set(prefixIds);
      const prefixWindows = prefixIds.map((id) => state.metadata.get(id)).filter(Boolean);
      const tailWindows = finalScore
        .map(([id]) => id)
        .filter((id) => !removedResultIds.has(id) && !prefixSet.has(id))
        .map((id) => state.metadata.get(id))
        .filter(Boolean);
      const merged = mergeOverlappingWindows([...prefixWindows, ...tailWindows], {
        spec: state.spec,
        removedIds: removedResultIds,
      });
      const fullData = merged.map(({ segmentId: id }) => state.idToData[id]).filter(Boolean);
      specRankState = {
        ...state,
        weights: nextWeights,
        weightHistory: nextHistory,
        isFeedbackActive: true,
        distances: new Map(finalScore),
      };
      allSearchResults = fullData;
      searchCount = fullData.length;
      if (fullData.length && get(showResultCount) === 0) {
        showResultCount.set(Math.min(15, fullData.length));
      }
      patternDataList.update((rows) => rows.filter((row) => prefixSet.has(row.segmentId)));
      loadedResultCount = prefixIds.length;
      const seq = specRerankRunner.nextSeq();
      isReranking = true;
      try {
        await loadMoreResultsInternal(
          Math.max(0, previousLoadedCount - 1 - loadedResultCount), false, seq,
        );
        if (specRerankRunner.isCurrent(seq)) {
          pendingFreezeSegmentIds = getVisibleSegmentIds(get(showResultCount));
        }
      } finally {
        if (specRerankRunner.isCurrent(seq)) isReranking = false;
      }
      return;
    }

    const state = feedbackRankState;
    const rejected = state?.patternVectors.find((vector) => vector.segmentId === segmentId);
    if (!state || !rejected || rejectedIndex < 0) {
      allSearchResults = allSearchResults.filter((group) => group[0]?.segmentId !== segmentId);
      if (rejectedIndex >= 0 && rejectedIndex < loadedResultCount) loadedResultCount--;
      searchCount = allSearchResults.length;
      return;
    }

    state.rejected = [...state.rejected, rejected];
    const nextWeights = updateWeights(get(weights), state.currentVector, state.rejected);
    const nextIds = rerankCandidates(orderedIds, segmentId, state.patternVectors,
      state.currentVector, nextWeights, removedResultIds);
    weights.set(nextWeights);
    rankHistory?.steps.push({ rejectedId: segmentId, weights: { ...nextWeights } });
    const byId = new Map(allSearchResults.map((group) => [group[0]?.segmentId, group]));
    allSearchResults = nextIds.map((id) => byId.get(id));
    searchCount = allSearchResults.length;

    // Retain the existing prefix rows and previews. Reload only the reordered tail.
    const prefixIds = new Set(orderedIds.slice(0, rejectedIndex));
    patternDataList.update((rows) => rows.filter((row) => prefixIds.has(row.segmentId)));
    loadedResultCount = nextIds.filter((id) => prefixIds.has(id)).length;
    const seq = specRerankRunner.nextSeq();
    isReranking = true;
    try {
      await loadMoreResultsInternal(
        Math.max(0, previousLoadedCount - 1 - loadedResultCount), false, seq,
      );
      if (specRerankRunner.isCurrent(seq)) {
        pendingFreezeSegmentIds = getVisibleSegmentIds(get(showResultCount));
      }
    } finally {
      if (specRerankRunner.isCurrent(seq)) isReranking = false;
    }
  };

  function resetSearchResultSnapshotState() {
    // Run before new searches/session switches to avoid stale frozen previews.
    frozenSegmentIds = new Set();
    pendingFreezeSegmentIds = [];
    barPreviewImageBySegmentId = {};
    linePreviewImageBySegmentId = {};
    searchResultBarContainersBySegmentId = {};
    searchResultLineContainersBySegmentId = {};
    isFreezingBatch = false;
  }

  function getVisibleSegmentIds(limit = $showResultCount) {
    return $patternDataList
      .slice(0, Math.min(limit, $patternDataList.length))
      .map((item) => item?.segmentId)
      .filter((id) => id !== null && id !== undefined && id !== "");
  }

  function getSvgSize(svgElement) {
    const rect = svgElement.getBoundingClientRect();
    const width =
      Number.parseFloat(svgElement.getAttribute("width")) ||
      rect.width ||
      svgElement.clientWidth ||
      1;
    const height =
      Number.parseFloat(svgElement.getAttribute("height")) ||
      rect.height ||
      svgElement.clientHeight ||
      1;
    return {
      width: Math.max(1, Math.round(width)),
      height: Math.max(1, Math.round(height)),
    };
  }

  function applyFrozenAxisStyles(svgRoot) {
    // Mirror chart axis typography so frozen previews look like live charts.
    const axisTickTexts = svgRoot.querySelectorAll(".tick text");
    axisTickTexts.forEach((node) => {
      node.setAttribute("font-family", "Poppins, sans-serif");
      node.setAttribute("font-size", "10px");
      node.setAttribute("font-weight", "600");
      node.setAttribute("fill", "black");
    });

    const axisLabels = svgRoot.querySelectorAll(
      ".x-axis > text, .y-axis > text, .y-axis-label",
    );
    axisLabels.forEach((node) => {
      node.setAttribute("font-family", "Poppins, sans-serif");
      node.setAttribute("font-size", "10px");
      node.setAttribute("font-weight", "600");
      node.setAttribute("fill", "black");
    });

    const fallbackAxisLabels = svgRoot.querySelectorAll("g > text");
    fallbackAxisLabels.forEach((node) => {
      const parentClass = node.parentElement?.getAttribute("class") || "";
      if (parentClass.includes("tick") || parentClass.includes("brush")) return;
      if (node.closest("defs")) return;
      if (node.hasAttribute("font-weight")) return;
      node.setAttribute("font-family", "Poppins, sans-serif");
      node.setAttribute("font-size", node.getAttribute("font-size") || "10px");
      node.setAttribute("font-weight", "600");
      node.setAttribute("fill", node.getAttribute("fill") || "black");
    });

    const axisLines = svgRoot.querySelectorAll(".tick line, .domain");
    axisLines.forEach((node) => {
      node.setAttribute("stroke", "#000");
      node.setAttribute("stroke-width", "1");
      node.setAttribute("shape-rendering", "crispEdges");
    });
  }

  function svgToFrozenImage(svgElement) {
    const clone = svgElement.cloneNode(true);
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    clone.setAttribute("xmlns:xlink", "http://www.w3.org/1999/xlink");

    applyFrozenAxisStyles(clone);

    const { width, height } = getSvgSize(svgElement);
    clone.setAttribute("width", String(width));
    clone.setAttribute("height", String(height));

    const svgText = new XMLSerializer().serializeToString(clone);
    const encodedSvg = encodeURIComponent(svgText)
      .replace(/%0A/g, "")
      .replace(/%20/g, " ");
    return {
      src: `data:image/svg+xml;charset=utf-8,${encodedSvg}`,
      width,
      height,
    };
  }

  async function freezeSearchResultBatch(segmentIds) {
    if (
      isFreezingBatch ||
      !Array.isArray(segmentIds) ||
      segmentIds.length === 0
    ) {
      return;
    }

    isFreezingBatch = true;
    try {
      for (const segmentId of segmentIds) {
        if (frozenSegmentIds.has(segmentId)) continue;

        const barSvg =
          searchResultBarContainersBySegmentId[segmentId]?.querySelector("svg");
        const lineSvg =
          searchResultLineContainersBySegmentId[segmentId]?.querySelector(
            "svg",
          );
        if (!barSvg || !lineSvg) continue;

        const barImage = svgToFrozenImage(barSvg);
        const lineImage = svgToFrozenImage(lineSvg);

        // Freeze only when both previews are captured so the row keeps visual parity.
        if (!barImage || !lineImage) continue;

        barPreviewImageBySegmentId = {
          ...barPreviewImageBySegmentId,
          [segmentId]: barImage,
        };
        linePreviewImageBySegmentId = {
          ...linePreviewImageBySegmentId,
          [segmentId]: lineImage,
        };
        frozenSegmentIds = new Set([...frozenSegmentIds, segmentId]);
      }
    } finally {
      isFreezingBatch = false;
    }
  }

  let isSave = false;
  let nameInput = "";
  let colorInput = "#66ccff";
  let showSavedMessage = false;
  let isSaving = false;
  let saveError = "";
  let saveDefaultCount = 0;
  let saveMaxCount = 0;
  let saveIsSpec = false;
  let saveDefaultThreshold = 0;
  let saveSpecCandidates = [];
  // A search with no results says which rule is responsible: it reruns the query with each
  // constraint left out in turn and prints how many windows each version finds.
  function diagnoseEmptySpecSearch(db, spec, catalog, turns) {
    const count = (constraints, span = spec.span) => {
      try {
        return runSpecSql(db, { ...spec, span, constraints }, catalog, { turns }).length;
      } catch (error) {
        return `error: ${error.message}`;
      }
    };
    const { min_blocks: min, max_blocks: max } = spec.span;
    console.warn(`Search found no results (span ${min}-${max} blocks, ${spec.constraints.length} constraints).`);
    for (const clause of spec.constraints) {
      const without = spec.constraints.filter((other) => other.id !== clause.id);
      console.warn(`  without [${clause.id}] ${clause.type}/${clause.feature_id} ${JSON.stringify(clause.left)} ${clause.operator} ${JSON.stringify(clause.right)}: ${count(without)} windows`);
    }
    console.warn(`  no constraints at all: ${count([])} windows`);
    console.warn(`  all constraints, span ${min}-${max + 2}: ${count(spec.constraints, { ...spec.span, max_blocks: max + 2 })} windows`);
  }

  const getSpecResultDistance = (item) => {
    if (Number.isFinite(item?.distance)) return item.distance;
    const segmentId = Array.isArray(item) ? item[0]?.segmentId : item?.segmentId;
    return segmentId ? specRankState?.distances?.get(segmentId) ?? null : null;
  };
  async function openSavePanel() {
    if (isSearch === 1 || isReranking) return;
    isSave = false;
    await tick();
    nameInput = "";
    colorInput = "#66ccff";
    saveDefaultCount = Math.max(0, Math.min(get(showResultCount), get(patternDataList).length));
    saveMaxCount = allSearchResults.filter((group) => !removedResultIds.has(group[0]?.segmentId)).length;
    saveIsSpec = searchSpec?.mode === "spec";
    if (saveIsSpec) {
      saveSpecCandidates = allSearchResults
        .filter((group) => !removedResultIds.has(group[0]?.segmentId))
        .map((group) => ({
          segmentId: group[0]?.segmentId,
          sessionId: group[0]?.id,
          distance: getSpecResultDistance(group),
        }));
      const lastDisplayed = get(patternDataList).slice(0, saveDefaultCount).at(-1);
      const lastDist = lastDisplayed ? getSpecResultDistance(lastDisplayed) : 0;
      saveDefaultThreshold = Number.isFinite(lastDist) ? lastDist : 0;
    } else {
      saveSpecCandidates = [];
      saveDefaultThreshold = 0;
    }
    saveError = "";
    isSave = true;
  }

  async function handleSave(event) {
    if (isSaving || isLoadingMore || isSearch === 1 || isReranking) return;
    const isSpec = searchSpec?.mode === "spec";
    const { name, color, count, threshold } = event.detail;
    if (isSpec) {
      if (!Number.isFinite(threshold) || threshold < 0) return;
    } else if (!Number.isInteger(count) || count < 1 || count > saveMaxCount) {
      return;
    }
    isSaving = true;
    saveError = "";
    let allPatternData;
    try {
      if (isSpec) {
        const matchingGroups = allSearchResults.filter((group) => {
          const segId = group[0]?.segmentId;
          if (removedResultIds.has(segId)) return false;
          const dist = getSpecResultDistance(group);
          return Number.isFinite(dist) && dist <= threshold;
        });
        if (!matchingGroups.length) {
          throw new Error("No results fall at or below the distance threshold.");
        }
        let sessionDataMap = get(storeSessionSummaryData);
        const missingIds = Array.from(
          new Set(
            matchingGroups
              .map((group) => group[0]?.id)
              .filter((id) => id && !sessionDataMap.has(id)),
          ),
        );
        const BATCH_SIZE = 10;
        for (let i = 0; i < missingIds.length; i += BATCH_SIZE) {
          const chunk = missingIds.slice(i, i + BATCH_SIZE);
          await Promise.allSettled(chunk.map((id) => fetchDataSummary(id)));
        }
        sessionDataMap = get(storeSessionSummaryData);
        if (matchingGroups.some((group) => !group[0]?.id || !sessionDataMap.has(group[0].id))) {
          throw new Error("Some results could not be loaded. Nothing was saved; please choose a lower threshold or retry.");
        }
        const existingBySegmentId = new Map(
          get(patternDataList)
            .filter((row) => row?.segmentId)
            .map((row) => [row.segmentId, row]),
        );
        allPatternData = matchingGroups.map((group) => {
          const id = group[0]?.id;
          const segmentId = group[0]?.segmentId;
          const existing = segmentId ? existingBySegmentId.get(segmentId) : null;
          if (existing) return existing;
          const sessionData = sessionDataMap.get(id);
          return {
            ...sessionData,
            sessionId: id,
            segments: group,
            segmentId,
            distance: getSpecResultDistance(group),
          };
        });
        // The session the pattern was selected from is hidden from the results but belongs to the saved group.
        const refId = specRankState?.referenceId;
        if (refId && !allPatternData.some((row) => row.sessionId === refId)) {
          if (!sessionDataMap.has(refId)) await fetchDataSummary(refId).catch(() => {});
          const refSession = get(storeSessionSummaryData).get(refId);
          if (refSession) {
            const segmentId = `${refId}_reference`;
            allPatternData.push({
              ...refSession,
              sessionId: refId,
              segments: specRankState.referenceBlocks.map((block) => ({ ...block, id: refId, segmentId })),
              segmentId,
              distance: 0,
            });
          }
        }
      } else {
        // Load extra results without displaying additional cards.
        while (get(patternDataList).length < count && loadedResultCount < allSearchResults.length) {
          const previousCount = loadedResultCount;
          await loadMoreResultsInternal(Math.min(30, count - get(patternDataList).length), true);
          if (loadedResultCount === previousCount) throw new Error("Could not load results. Please retry.");
        }
        if (get(patternDataList).length < count) {
          throw new Error("Some results could not be loaded. Nothing was saved; please choose fewer results.");
        }
        allPatternData = get(patternDataList)
          .filter((row) => !removedResultIds.has(row.segmentId))
          .slice(0, count);
      }
    } catch (error) {
      saveError = error.message;
      isSaving = false;
      return;
    }

    // Group rows by sessionId so we can accumulate counts per session
    const sessionsById = new Map();

    const getOrInitSession = (row) => {
      if (!sessionsById.has(row.sessionId)) {
        const sim = Array.isArray(row.similarityData) ? row.similarityData : [];
        // Keep similarityData for chart rendering, but remove large arrays like chartData
        sessionsById.set(row.sessionId, {
          sessionId: row.sessionId,
          promptCode:
            sessions.find((x) => x.session_id === row.sessionId)?.prompt_code ??
            row.prompt_code ??
            "",
          scoreMax: scoreMaxOf(selectedDataset), // score scale of the dataset the pattern was saved from
          similarityData: sim, // Keep for chart display (small: ~5KB per session)
          pattern_indices: Array(sim.length).fill(0),
          llmScore: sim?.[0]?.score ?? 0,
          // Removed: chartData (~586KB), time0, time100, segments, etc.
        });
      }
      return sessionsById.get(row.sessionId);
    };

    const findIndex = (sim, time, field) =>
      sim.findIndex((x) => x?.[field] === time);

    // For each pattern occurrence (row), mark its segments into that session's counters
    for (const row of allPatternData) {
      const session = getOrInitSession(row);
      if (isSpec) {
        const rowDist = getSpecResultDistance(row);
        if (Number.isFinite(rowDist)) {
          session.bestDistance = Number.isFinite(session.bestDistance)
            ? Math.min(session.bestDistance, rowDist)
            : rowDist;
        }
      }
      const sim = Array.isArray(row.similarityData) ? row.similarityData : [];
      const segs = Array.isArray(row.segments) ? row.segments : [];

      for (const seg of segs) {
        const startIdx = findIndex(sim, seg?.start_time, "start_time");
        const endIdx = findIndex(sim, seg?.end_time, "end_time");
        if (startIdx === -1 || endIdx === -1) continue;

        const a = Math.min(startIdx, endIdx);
        const b = Math.max(startIdx, endIdx);
        for (let i = a; i <= b; i++) {
          session.pattern_indices[i] += 1; // increment covered indices
        }
      }
    }

    // Final list of sessions (unique by sessionId), with accumulated pattern_indices
    const processedSlice = Array.from(sessionsById.values());
    const sessionBestDistances = isSpec
      ? Object.fromEntries(
          processedSlice
            .filter((s) => Number.isFinite(s.bestDistance))
            .map((s) => [s.sessionId, s.bestDistance]),
        )
      : null;

    const itemToSave = {
      id: `pattern_${Date.now()}`,
      name,
      color,
      // `dataset`: where the saved sessions are from. `referenceDataset`: where the selected region is from.
      dataset: selectedDataset,
      referenceDataset: searchDetail?.referenceDataset ?? selectedDataset,
      pattern: processedSlice,
      metadata: {
        totalSessions: processedSlice.length, // unique sessions
        originalMatches: allPatternData.length, // raw rows
      },
      searchDetail,
      searchSpec,
      reproducibility: {
        ...buildReproducibility(
          [...removedResultIds],
          isSpec ? (specRankState?.weights ?? null) : get(weights),
          isSpec
            ? {
                spec: searchSpec.spec,
                catalog: featureCatalog,
                segmentation: DEFAULT_SEGMENTATION,
                excludedExamples,
                model: loadProvider() === "bedrock" ? BEDROCK_MODEL : "gpt-4o",
                promptHash: searchSpec.systemPromptHash ?? SPEC_PROMPT_HASH,
                promptVersion: searchSpec.spec?.schema_version ?? "1.0",
                threshold,
                sessionBestDistances,
              }
            : {
                segmentation: DEFAULT_SEGMENTATION,
                excludedExamples,
              },
        ),
        rankingHistory: isSpec
          ? (specRankHistory
              ? {
                  initialWeights: [...specRankHistory.initialWeights],
                  steps: specRankHistory.steps.map((s) => ({ ...s, weights: [...s.weights] })),
                }
              : null)
          : (rankHistory
              ? { initialWeights: rankHistory.initialWeights, steps: rankHistory.steps }
              : null),
      },
    };

    // Commit & refresh UI
    searchPatternSet.update((cur) => [...cur, itemToSave]);
    isSave = false;
    isSaving = false;

    tick().then(() => {
      initData.update((data) => [...data]); // poke reactivity
    });

    showSavedMessage = true;
    setTimeout(() => {
      showSavedMessage = false;
    }, 1000);
  }

  function handleClose() {
    if (isSaving) return;
    isSave = false;
  }

  // function handleWeightsClose() {
  //   isWeights = false;
  // }

  // function handleWeightsSave(event) {
  //   weights.set(event.detail.weights);
  //   isWeights = false;
  // }

  function getPromptCode(sessionId) {
    const found = sessions.find((s) => s.session_id === sessionId);
    return found?.prompt_code ?? "";
  }

  function getCategoryIcon(promptCode) {
    return getCategoryIconBase(promptCode, selectedDataset);
  }

  // Functions about tables
  function handleRowClick(sessionData) {
    handleContainerClick({ detail: { sessionId: sessionData.sessionId } });
  }
  // TOPIC ICONS
  let sortColumn = "";
  let sortDirection = "none";

  function handleSort(column) {
    if (column === "topic" && selectedCategoryFilter) {
      return;
    }

    if (column === "pattern") {
      // Special logic for pattern sorting: toggle between sorted and original order
      if (sortColumn === "pattern") {
        // If already sorting by pattern, revert to original order
        sortColumn = null;
        sortDirection = "none";
      } else {
        // First click: sort by pattern (show sessions with patterns first)
        sortColumn = "pattern";
        sortDirection = "asc";
      }
    } else {
      // Original logic for other columns
      if (sortColumn === column) {
        if (sortDirection === "none") {
          sortDirection = "asc";
        } else if (sortDirection === "asc") {
          sortDirection = "desc";
        } else {
          sortDirection = "none";
        }
      } else {
        sortColumn = column;
        sortDirection = "asc";
      }
    }
  }

  function getSortIcon(column) {
    if (column === "topic" && selectedCategoryFilter) {
      return "";
    }

    if (column === "pattern") {
      // Special icon for pattern column
      if (sortColumn === "pattern") {
        return "✓"; // Show checkmark when patterns are sorted to front
      } else {
        return "🔄"; // Show refresh icon when not sorted
      }
    } else {
      // Original logic for other columns
      if (sortColumn !== column || sortDirection === "none") {
        return "↕️";
      }
      return sortDirection === "asc" ? "↑" : "↓";
    }
  }

  async function getUploadedZipByName(name) {
    await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("uploadedZips", "readonly");
      const store = tx.objectStore("uploadedZips");
      const request = store.getAll();
      request.onsuccess = () => {
        const files = request.result;
        const zipFile = files.find(
          (f) => f.name.replace(/\.zip$/i, "") === name,
        );
        resolve(zipFile?.blob || null);
      };
      request.onerror = () => reject(request.error);
    });
  }

  async function readCatalogCSV(path) {
    const response = await fetch(path);
    if (!response.ok) return undefined;
    const text = await response.text();
    return text.trimStart().startsWith("<") ? undefined : text;
  }

  async function fetchFeatureCatalog(dataset, readOwnCSV) {
    let result;
    try {
      const text = await readOwnCSV() ?? await readCatalogCSV(`${base}/dataset/feature_catalog.csv`);
      result = loadFeatureCatalog(text ?? DEFAULT_FEATURE_CATALOG_CSV);
    } catch (error) {
      result = { catalog: loadFeatureCatalog(DEFAULT_FEATURE_CATALOG_CSV).catalog, errors: [String(error)] };
    }
    if (dataset !== selectedDataset) return;
    catalogToken = { dataset, ...result };
    if (result.errors.length) console.error("Could not read feature catalog:", dataset, result.errors);
  }

  const fetchCSVData = async () => {
    const dataset = selectedDataset;
    try {
      const datasetInfo = datasets.find((d) => d.name === selectedDataset);
      if (!datasetInfo) return [];
      if (datasetInfo.source === "repo") {
        const response = await fetch(
          `${base}/dataset/${selectedDataset}/session.csv`,
        );
        if (!response.ok) throw new Error("Failed to fetch CSV data");
        const text = await response.text();
        const parsedData = Papa.parse(text, { header: true, skipEmptyLines: true }).data;
        // Bundled datasets use the shared catalog unless the dataset entry declares its own (`catalog: true`),
        // which avoids a 404 request for a file that does not exist.
        await fetchFeatureCatalog(dataset, datasetInfo.catalog
          ? () => readCatalogCSV(`${base}/dataset/${dataset}/feature_catalog.csv`)
          : async () => undefined);

        return parsedData;
      }
      if (datasetInfo.source === "upload") {
        const zipBlob = await getUploadedZipByName(selectedDataset);
        const zip = await JSZip.loadAsync(zipBlob);
        const sessionFile = zip.file(`${selectedDataset}/session.csv`);
        if (!sessionFile) throw new Error("session.csv not found in zip");
        const text = await sessionFile.async("string");
        const parsedData = Papa.parse(text, { header: true, skipEmptyLines: true }).data;
        await fetchFeatureCatalog(dataset, () => zip.file(`${dataset}/feature_catalog.csv`)?.async("string"));

        return parsedData;
      }
    } catch (error) {
      console.error("Error fetching or parsing CSV:", error);
      return [];
    }
  };

  const fetchFeatureData = (data) => {
    return data.map((item) => {
      const filteredItem = Object.fromEntries(
        Object.entries(item).filter(([key]) => key !== "prompt_code"),
      );
      return filteredItem;
    });
  };

  const fetchLLMScore = async (sessionId, data) => {
    const item = data.find((item) => item.session_id === sessionId);
    return item ? item.judge_score : null;
  };

  function getColumnGroups() {
    let sessions = getDisplaySessions();
    // Topic
    if (sortColumn === "topic" && sortDirection !== "none") {
      sessions = [...sessions].sort((a, b) => {
        const aCode = getPromptCode(a.sessionId);
        const bCode = getPromptCode(b.sessionId);

        if (sortDirection === "asc") {
          return aCode.localeCompare(bCode);
        } else {
          return bCode.localeCompare(aCode);
        }
      });
    }
    // Score
    if (sortColumn === "score" && sortDirection !== "none") {
      sessions = [...sessions].sort((a, b) => {
        const aScore = a.llmScore || 0;
        const bScore = b.llmScore || 0;
        if (sortDirection === "asc") {
          return aScore - bScore;
        } else {
          return bScore - aScore;
        }
      });
    }
    // Pattern
    if (sortColumn === "pattern" && sortDirection !== "none") {
      sessions = [...sessions].sort((a, b) => {
        const aHasPattern = hasPattern(a.sessionId);
        const bHasPattern = hasPattern(b.sessionId);

        if (sortDirection === "asc") {
          // Show sessions with patterns first
          if (aHasPattern && !bHasPattern) return -1;
          if (!aHasPattern && bHasPattern) return 1;
          return 0;
        } else {
          // Show sessions without patterns first
          if (aHasPattern && !bHasPattern) return 1;
          if (!aHasPattern && bHasPattern) return -1;
          return 0;
        }
      });
    }
    const groups = [[], [], []];
    sessions.forEach((session, index) => {
      const columnIndex = index % 3;
      groups[columnIndex].push(session);
    });

    return groups;
  }

  $: if (sortColumn || sortDirection) {
  }

  // Topic page, sort filteredByCategory data
  $: sortedFilteredByCategory = (() => {
    if (!selectedCategoryFilter || !filteredByCategory.length) {
      return filteredByCategory;
    }

    let sorted = [...filteredByCategory];

    // Score sort
    if (sortColumn === "score" && sortDirection !== "none") {
      sorted = sorted.sort((a, b) => {
        const aScore = a.llmScore || 0;
        const bScore = b.llmScore || 0;
        if (sortDirection === "asc") {
          return aScore - bScore;
        } else {
          return bScore - aScore;
        }
      });
    }

    // Pattern sort
    if (sortColumn === "pattern" && sortDirection !== "none") {
      sorted = sorted.sort((a, b) => {
        const aHasPattern = hasPattern(a.sessionId);
        const bHasPattern = hasPattern(b.sessionId);

        if (sortDirection === "asc") {
          // Show sessions with patterns first
          if (aHasPattern && !bHasPattern) return -1;
          if (!aHasPattern && bHasPattern) return 1;
          return 0;
        } else {
          // Show sessions without patterns first
          if (aHasPattern && !bHasPattern) return 1;
          if (!aHasPattern && bHasPattern) return -1;
          return 0;
        }
      });
    }

    return sorted;
  })();

  function waitForSessionData(sessionId) {
    return new Promise((resolve) => {
      let _unsubscribe;
      const unsubscribe = storeSessionData.subscribe((sessionMap) => {
        const data = sessionMap.get(sessionId);
        if (data) {
          _unsubscribe?.();
          resolve(data);
        }
      });
      _unsubscribe = unsubscribe;
    });
  }

  let groupingMode = false;
  let selectedGroupAttribute = null;
  let selectedCategoryFilter = null;
  let groupedSessions = {};
  let sortedSessions = [];
  let filteredSessions = [];
  let filteredByCategory = [];
  function handleCategoryIconClick(category) {
    if (typeof window !== "undefined") window.scrollTo(0, 0); // the list changes length, start from the top
    if (selectedCategoryFilter === category) {
      selectedCategoryFilter = null;
      filteredByCategory = [];

      const originalFilteredData = tableData.filter((session) =>
        $selectedTags.includes(session.prompt_code),
      );
      const originalUpdatedData = originalFilteredData.map((row) => ({
        ...row,
        selected: true,
      }));
      filterTableData.set(originalUpdatedData);
    } else {
      selectedCategoryFilter = category;

      filteredByCategory = $initData.filter((sessionData) => {
        const sessionInfo = sessions.find(
          (s) => s.session_id === sessionData.sessionId,
        );
        return sessionInfo && sessionInfo.prompt_code === category;
      });

      const categoryTableRows = tableData.filter(
        (row) => row.prompt_code === category,
      );
      filterTableData.set(
        categoryTableRows.map((row) => ({
          ...row,
          selected: true,
        })),
      );

      categoryTableRows.forEach((row) => {
        fetchInitData(row.session_id, false);
      });
    }
  }

  // sessions of one topic, read live from initData (scores and similarity data arrive after the first render)
  function sessionsOfTopic(category) {
    return $initData.filter((sessionData) => getPromptCode(sessionData.sessionId) === category);
  }

  function getDisplaySessions() {
    if (selectedCategoryFilter) {
      return sessionsOfTopic(selectedCategoryFilter);
    }

    if (!groupingMode) {
      return $initData;
    }

    if (Object.keys(groupedSessions).length > 0) {
      return Object.values(groupedSessions).flat();
    }

    if (sortedSessions.length > 0) {
      return sortedSessions;
    }

    return $initData;
  }

  function hasPattern(sessionId) {
    if (!$searchPatternSet || $searchPatternSet.length === 0) return false;

    return $searchPatternSet.some((pattern) => {
      if (!pattern.pattern || pattern.pattern.length === 0) return false;
      return pattern.pattern.some((session) => session.sessionId === sessionId);
    });
  }

  let sessionNavSeq = 0;
  async function handleContainerClick(event) {
    const navSeq = ++sessionNavSeq;
    const sessionId = event.detail.sessionId;
    loadedMap = {
      ...loadedMap,
      [sessionId]: false,
    };
    showMulti = true;
    try {
      const fetched = await fetchData(sessionId, false);
      if (navSeq !== sessionNavSeq) return;
      const data = get(storeSessionData).get(sessionId) ?? (fetched ? await waitForSessionData(sessionId) : null);
      if (navSeq !== sessionNavSeq) return;
      if (!data) {
        loadedMap = { ...loadedMap, [sessionId]: true };
        if (!get(clickSession)?.sessionId) showMulti = false;
        return;
      }
      sharedSelection = null;
      lastSharedSelection = null;
      // The session charts signal "loaded" only on mount. When a session is already open they stay mounted and
      // re-render with the new data, so mark the new session as loaded here.
      const prevSession = get(clickSession);
      const prevId = prevSession?.sessionId;
      const chartsMounted =
        currentView !== "pattern-detail" &&
        Boolean(
          prevId &&
          prevSession?.similarityData &&
          Object.keys(barChartAttributeConfig).length > 0 &&
          chartRefs[prevId + "-barChart"],
        );
      clickSession.set(data);
      if (chartsMounted || !data?.similarityData || Object.keys(barChartAttributeConfig).length === 0) {
        loadedMap = { ...loadedMap, [sessionId]: true };
      }
    } catch (error) {
      console.error("Failed to fetch session data:", error);
      if (navSeq === sessionNavSeq) {
        loadedMap = { ...loadedMap, [sessionId]: true };
        if (!get(clickSession)?.sessionId) showMulti = false;
      }
    }
  }

  let loadedMap = {};
  function handleChartLoaded(event) {
    const sessionId = event.detail;
    loadedMap = {
      ...loadedMap,
      [sessionId]: true,
    };
    if (pendingReuseSelection?.sessionId === sessionId) setTimeout(applyPendingReuseSelection, 50);
  }

  function open2close() {
    isOpen = !isOpen;
  }

  function togglePatternSearch() {
    if (!showPatternSearch) {
      selectionMode = true;
      showPatternSearch = true;
    } else {
      closePatternSearch();
    }
  }

  function invalidatePendingRanking() {
    feedbackRankState = null;
    specRerankRunner.nextSeq();
    isReranking = false;
    isLoadingMore = false;
  }

  function deletePattern(sessionId) {
    isSearch = 0; // reset search state; 0: not searching, 1: searching, 2: search done
    specRankState = null;
    specWeightState = null;
    invalidatePendingRanking();
    const newSelectedPatterns = { ...selectedPatterns };
    delete newSelectedPatterns[sessionId];
    patternData = [];
    resetSearchResultSnapshotState();
    patternDataList.set([]);
    currentResults = {};

    selectedPatterns = newSelectedPatterns;
  }

  function buildWindowContext(selectedPatterns) {
    const patterns = Object.values(selectedPatterns);
    if (patterns.length === 0) return null;
    const pattern = patterns[0];
    if (!pattern || typeof pattern.count !== "number") return null;
    const WINDOW_SIZE = pattern.count;

    return {
      windowSize: WINDOW_SIZE,
      positionOffset: {
        first: 0,
        last: WINDOW_SIZE - 1,
        prev: WINDOW_SIZE - 2,
      },
    };
  }

  function toggleTestMode() {
    isTest = !isTest;
  }

  export const userInputStore = writable("");
  async function handleInterpreterFilters(event) {
    if (isTest) {
      let { sql } = event.detail;
      const sourceMatch = sql.match(/source\s*=\s*'(.*?)'/);
      if (sourceMatch) {
        const sources = sourceMatch[1].split(",");
        const sourceConditions = sources
          .map(
            (src, idx) =>
              `JSON_EXTRACT(d.content, '$[' || (n.n + ${idx}) || '].source') = '${src}'`,
          )
          .join(" AND ");
        sql = sql.replace(/source\s*=\s*'(.*?)'/, sourceConditions);
      }

      const ctx = buildWindowContext(selectedPatterns);
      if (!ctx) return console.warn("No valid selected pattern");
      const { windowSize } = ctx;

      const features = ["progress", "time", "semantic_change"];
      features.forEach((f) => {
        const match = sql.match(
          new RegExp(
            `${f}\\s+BETWEEN\\s+(\\d+(\\.\\d+)?)\\s+AND\\s+(\\d+(\\.\\d+)?)`,
          ),
        );
        if (match) {
          const minVal = parseFloat(match[1]);
          const maxVal = parseFloat(match[3]);
          const expr = Array.from(
            { length: windowSize },
            (_, i) =>
              `CASE WHEN JSON_EXTRACT(d.content, '$[' || (n.n + ${i}) || '].source') = 'user' THEN ${minVal} ELSE 0 END`,
          ).join(" + ");
          sql = sql.replace(
            match[0],
            `(${expr}) BETWEEN ${minVal} AND ${maxVal}`,
          );
        }
      });

      const elements = Array.from({ length: windowSize }, (_, i) => i);
      const whereClause = sql
        .replace(/^SELECT \* FROM sessions WHERE /i, "")
        .replace(/;$/, "");

      const windowSQL = `
      WITH RECURSIVE 
      numbers(n) AS (
        SELECT 0
        UNION ALL
        SELECT n + 1 FROM numbers 
        WHERE n < (SELECT MAX(json_array_length(content)) - ${windowSize} + 1 FROM data)
      )
      SELECT
        d.rowid AS original_rowid,
        d.content AS original_content,
        n.n AS window_start,
        json_array(${elements
          .map(
            (i) => `json_extract(json_set(
              json_extract(d.content, '$[' || (n.n + ${i}) || ']'),
              '$.id', d.id,
              '$.segmentId', d.id || '_' || (n.n + ${i})
            ), '$')`,
          )
          .join(", ")}) AS window_content
      FROM data d
      JOIN numbers n ON n.n + ${windowSize - 1} < json_array_length(d.content)
      WHERE json_array_length(d.content) >= ${windowSize}
        AND ${whereClause}
      ORDER BY original_rowid, window_start
    `;

      interpretedQuery = windowSQL;
      // console.log("Processed Test SQL:", windowSQL);
      return;
    }

    const ctx = buildWindowContext(selectedPatterns);
    if (!ctx) return console.warn("No valid selected pattern");
    const { windowSize } = ctx;
    const { explanations, filters, userInput } = event.detail;
    userInputStore.set(userInput);
    const windowSourcePattern =
      Object.values(selectedPatterns)[0]?.sources || []; // e.g. ["api","api","user","user"]
    // console.log("source", windowSourcePattern);

    function parseRelation(relationString) {
      if (!relationString) return null;
      const match = relationString.match(
        /^(\w+)\(([\w_]+)\)\s*(>|<|=)\s*(\w+)\(([\w_]+)\)$/,
      );
      if (!match) return null;

      return {
        l_source: match[1],
        l_feature: match[2],
        operator: match[3],
        r_source: match[4],
        r_feature: match[5],
      };
    }

    const getProgressExpr = (absIdx, ref, source) => {
      const baseExpr = `COALESCE(
      CAST(JSON_EXTRACT(${ref}, '$[' || (n.n + ${absIdx}) || '].end_progress') AS REAL),0
    ) - COALESCE(
      CAST(JSON_EXTRACT(${ref}, '$[' || (n.n + ${absIdx}) || '].start_progress') AS REAL),0
    )`;
      if (source) {
        return `CASE WHEN JSON_EXTRACT(${ref}, '$[' || (n.n + ${absIdx}) || '].source') = '${source}' THEN ${baseExpr} ELSE 0 END`;
      }
      return baseExpr;
    };

    const getTimeExpr = (absIdx, ref, source) => {
      const baseExpr = `COALESCE(
      CAST(JSON_EXTRACT(${ref}, '$[' || (n.n + ${absIdx}) || '].end_time') AS REAL),0
    ) - COALESCE(
      CAST(JSON_EXTRACT(${ref}, '$[' || (n.n + ${absIdx}) || '].start_time') AS REAL),0
    )`;
      if (source) {
        return `CASE WHEN JSON_EXTRACT(${ref}, '$[' || (n.n + ${absIdx}) || '].source') = '${source}' THEN ${baseExpr} ELSE 0 END`;
      }
      return baseExpr;
    };

    const getSemanticExpr = (absIdx, ref, source) => {
      const baseExpr = `COALESCE(
      CAST(JSON_EXTRACT(${ref}, '$[' || (n.n + ${absIdx}) || '].residual_vector_norm') AS REAL),0
    )`;
      if (source) {
        return `CASE WHEN JSON_EXTRACT(${ref}, '$[' || (n.n + ${absIdx}) || '].source') = '${source}' THEN ${baseExpr} ELSE 0 END`;
      }
      return baseExpr;
    };

    const featureMap = {
      progress: {
        point: (absIdx, ref, source) => getProgressExpr(absIdx, ref, source),
      },
      time: {
        point: (absIdx, ref, source) => getTimeExpr(absIdx, ref, source),
      },
      semantic_change: {
        point: (absIdx, ref, source) => getSemanticExpr(absIdx, ref, source),
      },
    };

    function mapSourceLabelToValue(label) {
      if (label === "Human") return "user";
      if (label === "AI") return "api";
      return null;
    }

    function buildPointExpr(feature, absIdx, sourceValue) {
      const featureDef = featureMap[feature];
      if (!featureDef) return null;
      if (absIdx < 0 || absIdx >= windowSize) return null;
      return featureDef.point(absIdx, "d.content", sourceValue);
    }

    function getPrefixBlockIndices(sourceValue, pattern) {
      const idxs = [];
      for (let i = 0; i < pattern.length; i++) {
        if (pattern[i] === sourceValue) idxs.push(i);
        else break;
      }
      return idxs;
    }

    function getSuffixBlockIndices(sourceValue, pattern) {
      const idxs = [];
      for (let i = pattern.length - 1; i >= 0; i--) {
        if (pattern[i] === sourceValue) idxs.push(i);
        else break;
      }
      idxs.reverse();
      return idxs;
    }

    function getFullIndices(sourceValue, pattern) {
      const idxs = [];
      for (let i = 0; i < pattern.length; i++) {
        if (pattern[i] === sourceValue) idxs.push(i);
      }
      return idxs;
    }

    function getSpanIndices(span, sourceValue, pattern) {
      if (!span) return null;
      if (span === "prefix") return getPrefixBlockIndices(sourceValue, pattern);
      if (span === "suffix") return getSuffixBlockIndices(sourceValue, pattern);
      if (span === "full") return getFullIndices(sourceValue, pattern);
      return null;
    }
    function findPrevPairIndex(
      leftSourceValue,
      rightSourceValue,
      pattern,
      prefer = "first",
    ) {
      const candidates = [];
      for (let i = 1; i < pattern.length; i++) {
        if (
          pattern[i] === leftSourceValue &&
          pattern[i - 1] === rightSourceValue
        ) {
          candidates.push(i);
        }
      }
      if (candidates.length === 0) return null;
      return prefer === "last"
        ? candidates[candidates.length - 1]
        : candidates[0];
    }

    function findNextPairIndex(
      leftSourceValue,
      rightSourceValue,
      pattern,
      prefer = "first",
    ) {
      const candidates = [];
      for (let i = 0; i < pattern.length - 1; i++) {
        if (
          pattern[i] === leftSourceValue &&
          pattern[i + 1] === rightSourceValue
        ) {
          candidates.push(i);
        }
      }
      if (candidates.length === 0) return null;
      return prefer === "last"
        ? candidates[candidates.length - 1]
        : candidates[0];
    }

    function applyRatio(operator, lExpr, rExpr, ratio) {
      if (ratio == null) return `(${lExpr}) ${operator} (${rExpr})`;
      if (operator === ">") return `(${lExpr}) > ((${rExpr}) * ${ratio})`;
      if (operator === "<") return `((${lExpr}) * ${ratio}) < (${rExpr})`;
      return `(${lExpr}) ${operator} ((${rExpr}) * ${ratio})`;
    }

    const comparisons = filters
      .map((filter, i) => {
        if (explanations[i]?.feature === "source") return null;

        const parsed = parseRelation(filter.relation);
        if (!parsed) {
          console.warn("Could not parse relation:", filter.relation);
          return null;
        }

        const lSourceValue = mapSourceLabelToValue(parsed.l_source);
        const rSourceValue = mapSourceLabelToValue(parsed.r_source);
        const operator = parsed.operator;
        const ratio = filter.ratio;
        if (filter.span && filter.l_position && filter.r_position) {
          const idxs = getSpanIndices(
            filter.span,
            lSourceValue,
            windowSourcePattern,
          );
          if (!idxs || idxs.length === 0) return null;

          const lIdx =
            filter.l_position === "first"
              ? idxs[0]
              : filter.l_position === "last"
                ? idxs[idxs.length - 1]
                : null;

          const rIdx =
            filter.r_position === "first"
              ? idxs[0]
              : filter.r_position === "last"
                ? idxs[idxs.length - 1]
                : null;

          if (lIdx == null || rIdx == null) return null;

          const lExpr = buildPointExpr(parsed.l_feature, lIdx, lSourceValue);
          const rExpr = buildPointExpr(parsed.r_feature, rIdx, rSourceValue);
          if (!lExpr || !rExpr) return null;

          return applyRatio(operator, lExpr, rExpr, ratio);
        }

        if (!filter.span && filter.r_position === "prev") {
          let leftIdx = findPrevPairIndex(
            lSourceValue,
            rSourceValue,
            windowSourcePattern,
            "first",
          );
          let rightIdx = leftIdx == null ? null : leftIdx - 1;

          // Fallback: if no "left compared to previous right" pair exists,
          // accept adjacent left->right order from the selected window.
          // This handles LLM outputs like "AI > Human" on an api,user pattern.
          if (leftIdx == null) {
            const nextLeftIdx = findNextPairIndex(
              lSourceValue,
              rSourceValue,
              windowSourcePattern,
              "first",
            );

            if (nextLeftIdx != null) {
              leftIdx = nextLeftIdx;
              rightIdx = nextLeftIdx + 1;
              // console.info(
                // "Interpreter filter resolved via adjacent fallback",
                // {
                  // index: i,
                  // relation: filter.relation,
                  // lSourceValue,
                  // rSourceValue,
                  // leftIdx,
                  // rightIdx,
                // },
              // );
            }
          }

          if (leftIdx == null) {
            return null;
          }

          const lExpr = buildPointExpr(parsed.l_feature, leftIdx, lSourceValue);
          const rExpr = buildPointExpr(
            parsed.r_feature,
            rightIdx,
            rSourceValue,
          );
          if (!lExpr || !rExpr) return null;

          return applyRatio(operator, lExpr, rExpr, ratio);
        }

        if (filter.span === "full" && filter.r_position === "prev") {
          const leftIdx = findPrevPairIndex(
            lSourceValue,
            rSourceValue,
            windowSourcePattern,
            "first",
          );
          if (leftIdx == null) return null;

          const lExpr = buildPointExpr(parsed.l_feature, leftIdx, lSourceValue);
          if (!lExpr) return null;

          const earlierRightIdxs = [];
          for (let j = 0; j < leftIdx; j++) {
            if (windowSourcePattern[j] === rSourceValue)
              earlierRightIdxs.push(j);
          }
          if (earlierRightIdxs.length === 0) return null;

          const conds = earlierRightIdxs
            .map((j) => {
              const rExpr = buildPointExpr(parsed.r_feature, j, rSourceValue);
              if (!rExpr) return null;
              return applyRatio(operator, lExpr, rExpr, ratio);
            })
            .filter(Boolean);

          if (conds.length === 0) return null;
          return "(" + conds.join(" AND ") + ")";
        }

        console.warn("Unrecognized filter structure:", filter);
        return null;
      })
      .filter(Boolean);
    const hasSourceConstraint = explanations.some(
      (exp) => exp.feature === "source",
    );
    const sourceConstraints = hasSourceConstraint
      ? windowSourcePattern.map(
          (src, i) =>
            `JSON_EXTRACT(d.content, '$[' || (n.n + ${i}) || '].source') = '${src.replace(/'/g, "''")}'`,
        )
      : [];

    const whereClause = [...comparisons, ...sourceConstraints].join(" AND ");

    const elements = Array(windowSize)
      .fill(0)
      .map((_, i) => i);

    const sqlQuery = `
    WITH RECURSIVE 
    numbers(n) AS (
      SELECT 0
      UNION ALL
      SELECT n + 1 FROM numbers 
      WHERE n < (SELECT MAX(json_array_length(content)) FROM data)
    )
    SELECT 
      d.rowid as original_rowid,
      d.content as original_content,
      n.n as window_start,
      json_array(${elements
        .map(
          (i) =>
            `json_extract(json_set(
              json_extract(d.content, '$[' || (n.n + ${i}) || ']'),
              '$.id', d.id,
              '$.segmentId', d.id || '_' || (n.n + ${i})
            ), '$')`,
        )
        .join(", ")}) as window_content
    FROM data d
    JOIN numbers n 
      ON n.n + ${windowSize - 1} < json_array_length(d.content)
    WHERE json_array_length(d.content) >= ${windowSize}
      ${elements
        .map(
          (i) =>
            `AND json_extract(d.content, '$[' || (n.n + ${i}) || ']') IS NOT NULL`,
        )
        .join(" ")}
      ${whereClause ? "AND (" + whereClause + ")" : ""}
    ORDER BY original_rowid, window_start
  `;

    // console.log("SQL:", sqlQuery);
    interpretedQuery = sqlQuery;
    lastInterpretation = {
      userInput,
      llmRequest: event.detail.llmRequest ?? null,
      llmResponse: event.detail.llmResponse ?? null,
      systemPromptHash: event.detail.systemPromptHash ?? null,
      explanations,
      filters,
      sql: sqlQuery,
    };
  }

  function getTrendPattern(values) {
    const pattern = [];
    for (let i = 1; i < values.length; i++) {
      if (values[i] > values[i - 1]) pattern.push(1);
      else if (values[i] < values[i - 1]) pattern.push(-1);
    }
    return pattern;
  }

  function matchesTrend(values, expectedTrend) {
    const actual = getTrendPattern(values);
    return actual.every((v, i) => v === expectedTrend[i]);
  }

  // function deriveTimeRangeFromProgress(progressRange, data) {
  //   // deprecated

  //   if (!progressRange || !data || !data.length) {
  //     return null;
  //   }

  //   const getClosestTime = (targetPercentage) => {
  //     let closestPoint = data[0];
  //     let smallestDelta = Infinity;

  //     for (const point of data) {
  //       const percentage = Number(point?.percentage ?? point?.progress ?? 0);
  //       const delta = Math.abs(percentage - targetPercentage);
  //       if (delta < smallestDelta) {
  //         smallestDelta = delta;
  //         closestPoint = point;
  //       }
  //     }

  //     return Number(closestPoint?.time ?? 0);
  //   };

  //   const start = getClosestTime(progressRange.min);
  //   const end = getClosestTime(progressRange.max);

  //   return {
  //     min: Math.min(start, end),
  //     max: Math.max(start, end),
  //   };
  // }

  function findSegments(data, checks, minCount) {
    const segments = [];
    const isSourceCheckRequired =
      isExactSearchSource && checks.source && checks.source[0];
    const isTrendCheckRequired =
      isExactSearchTrend && checks.trend && checks.trend[0] && minCount > 1;
    const isProgressCheckRequired =
      isExactSearchProgress && checks.progress && checks.progress[0];
    const isTimeCheckRequired =
      isExactSearchTime && checks.time && checks.time[0];

    for (let i = 1; i <= data.length - minCount; i++) {
      const window = data.slice(i, i + minCount);

      // Safety check
      if (!window || window.length === 0 || !window[0]) {
        // console.log("Invalid window at index", i, "window:", window);
        continue;
      }

      if (checks.progress && checks.progress[0]) {
        const [min, max] = checks.progress[1];
        const deltaTarget = max - min;
        const relax = deltaTarget * 0.1;

        // Check if required properties exist
        if (
          typeof window[0].start_progress !== "number" ||
          typeof window[window.length - 1].end_progress !== "number"
        ) {
          // console.log("Missing progress data in window:", window[0]);
          continue;
        }

        const start = window[0].start_progress * 100;
        const end = window[window.length - 1].end_progress * 100;
        const delta = end - start;
        const relaxedStartMin = min - relax;
        const relaxedStartMax = min + relax;
        const relaxedEndMin = max - relax;
        const relaxedEndMax = max + relax;
        const relaxedDeltaMin = deltaTarget - relax;
        const relaxedDeltaMax = deltaTarget + relax;
        if (isProgressCheckRequired) {
          if (
            start < relaxedStartMin ||
            start > relaxedStartMax ||
            end < relaxedEndMin ||
            end > relaxedEndMax ||
            delta < relaxedDeltaMin ||
            delta > relaxedDeltaMax
          ) {
            continue;
          }
        } else {
          if (delta < relaxedDeltaMin || delta > relaxedDeltaMax) continue;
        }
      }

      if (checks.time && checks.time[0]) {
        let [minTime, maxTime] = checks.time[1];
        // console.log("Time check - original range:", minTime, maxTime);

        // Check if required time properties exist
        if (
          typeof window[0].start_time !== "number" ||
          typeof window[window.length - 1].end_time !== "number"
        ) {
          // console.log("Missing time data in window:", window[0]);
          continue;
        }

        maxTime = maxTime * 60;
        minTime = minTime * 60;
        const deltaTarget = maxTime - minTime;
        const relax = deltaTarget * 0.3;
        const startTime = window[0].start_time;
        const endTime = window[window.length - 1].end_time;
        const deltaTime = endTime - startTime;
        const relaxedStartMin = minTime - relax;
        const relaxedStartMax = minTime + relax;
        const relaxedEndMin = maxTime - relax;
        const relaxedEndMax = maxTime + relax;
        const relaxedDeltaMin = deltaTarget - relax;
        const relaxedDeltaMax = deltaTarget + relax;
        if (isTimeCheckRequired) {
          if (
            startTime < relaxedStartMin ||
            startTime > relaxedStartMax ||
            endTime < relaxedEndMin ||
            endTime > relaxedEndMax ||
            deltaTime < relaxedDeltaMin ||
            deltaTime > relaxedDeltaMax
          ) {
            continue;
          }
        } else {
          if (deltaTime < relaxedDeltaMin || deltaTime > relaxedDeltaMax)
            continue;
        }
      }

      if (isSourceCheckRequired) {
        const expectedSources = checks.source[1];
        if (expectedSources.length !== minCount) continue;

        const actualSources = window.map((item) => item.source);
        if (!expectedSources.every((src, idx) => src === actualSources[idx]))
          continue;
      }

      if (checks.semantic && checks.semantic[0]) {
        const [minScore, maxScore] = checks.semantic[1];
        const relax = (maxScore - minScore) * 0.1;
        const relaxedMin = minScore - relax;
        const relaxedMax = maxScore + relax;
        const allScores = window.map((item) => item.residual_vector_norm);
        const isScoreValid = allScores.every(
          (score) => score >= relaxedMin && score <= relaxedMax,
        );
        if (!isScoreValid) continue;
      }

      if (isTrendCheckRequired) {
        const values = window.map((item) => item.residual_vector_norm);
        if (!matchesTrend(values, checks.trend[1])) continue;
      }
      segments.push(window);
    }
    return segments;
  }

  // Ranking vectors are built in src/lib/ranking.js: every ranked feature is scaled to
  // [0, 1] with dataset statistics (`stats`, from computeRankingStats). Time is not
  // ranked; it is only a hard constraint in findSegments above.
  function buildVectorForCurrentSegment(currentResults, checks, stats) {
    return buildReferenceVector(currentResults, checks, stats);
  }

  function buildVectorFromSegment(segment, checks, stats) {
    return buildCandidateVector(segment, checks, stats);
  }

  let specSegmentTable;
  let specSearchDestroyed = false;
  function releaseSpecSegmentTable(token, dataset, csv) {
    if (specSegmentTable && (specSegmentTable.token !== token ||
        specSegmentTable.dataset !== dataset || specSegmentTable.csv !== csv)) {
      specSegmentTable.db.close();
      specSegmentTable = undefined;
    }
  }
  $: releaseSpecSegmentTable(catalogToken, selectedDataset, CSVData);
  onDestroy(() => {
    specSearchDestroyed = true;
    releaseSpecSegmentTable(null, null, null);
  });

  async function searchPattern(sessionId) {
    const sessionData = selectedPatterns[sessionId];
    const interpretation = specInterpretation?.reference === sessionData.data ? specInterpretation : null;
    if (specEnabled && interpretation?.pending) return;
    const mode = selectSearchMode(specEnabled, Boolean(interpretation?.draft), interpretedQuery);
    const token = catalogToken;
    const catalog = featureCatalog;
    if (mode === "spec" && (!token || interpretation.catalogToken !== token)) return;
    const count = sessionData.count || Math.max(1, sessionData.data?.length || 1);
    let specRecord = null;
    if (mode === "spec") {
      try {
        specRecord = makeSpecSearchRecord(interpretation, count, catalog);
      } catch (error) {
        console.error("Search failed", error);
        alert(specSearchValidationMessage(error, interpretation.draft.span, count));
        return;
      }
    }
    specRankState = null;
    feedbackRankState = null;
    lastSearchedFilterSig = null;
    const seq = specRerankRunner.nextSeq();
    isReranking = false;
    isLoadingMore = false;
    isSearch = 1; // 0: not searching, 1: searching, 2: search done
    resetSearchResultSnapshotState();
    allSearchResults = []; // Reset search results
    // A re-used pattern carries the results its author removed (same dataset only).
    removedResultIds = new Set(interpretation?.excludedSegmentIds ?? []);
    excludedExamples = [...removedResultIds];
    keptResultIds = new Set();
    loadedResultCount = 0;

    // Get chartData from clickSession or sessionData
    const currentSession = get(clickSession);
    // Per-frame replay text/colours are by far the largest part (each frame repeats the whole document, ~99% of a
    // saved pattern) and the preview chart never reads them, so they are not saved.
    const chartData = (currentSession?.chartData || sessionData.wholeData || []).map(
      ({ currentText, currentColor, ...frame }) => frame,
    );

    searchDetail = {
      sessionId,
      // Where the selected region comes from. It differs from the dataset being searched when a
      // pattern saved elsewhere is re-used here.
      referenceDataset: sessionData.referenceDataset ?? selectedDataset,
      data: sessionData.data,
      dataRange: sessionData.dataRange,
      count,
      wholeData: sessionData.wholeData,
      chartData: chartData, // Save chartData for LineChartPreview
      range: sessionData.range,
      selectionSource: sessionData.selectionSource ?? null,
      // Save highlight information for displaying in detail page
      selectedTimeRange: sessionData.selectedTimeRange ?? null,
      highlightWindows: sessionData.highlightWindows ?? [],
      highlightMode: sessionData.highlightMode ?? null,
      selectionContext: sessionData.selectionContext ?? null,
      flag: {
        isProgressChecked,
        isTimeChecked,
        isSourceChecked,
        isSemanticChecked,
        isValueRangeChecked,
        isValueTrendChecked,
        isExactSearchSource,
        isExactSearchTrend,
        isExactSearchProgress,
        isExactSearchTime,
      },
    };
    let results = [];
    let patternVectors = [];
    const checks = {
      progress: [isProgressChecked, writingProgressRange],
      time: [isTimeChecked, timeRange],
      source: [isSourceChecked, sourceRange],
      semantic: [isValueRangeChecked, semanticRange],
      trend: [isValueTrendChecked, semanticTrend],
    };

    if (mode === "query") {
      specWeightState = null;
      searchSpec = { mode: "query", ...lastInterpretation };
      await segmentQuery(patternVectors, checks, seq);
      return;
    }
    try {
      searchSpec = specRecord ?? { mode: "manual" }; // manual settings are in searchDetail.flag
      const spec = specRecord?.spec;
      const searchedFilterSig = spec ? filterSignature(interpretation) : null;
      const reference = spec ? convertChartBlocksToCatalogBlocks(sessionData.data).blocks : null;
      // if (!spec) console.log("Search with manual checks...");
      const dataset = selectedDataset;
      const csv = CSVData;
      const datasetInfo = datasets.find((d) => d.name === selectedDataset);
      if (spec) releaseSpecSegmentTable(token, dataset, csv);
      const cached = spec ? specSegmentTable : undefined;
      let segmentSources = [];
      let useDB = cached?.useDB ?? false;
      let typedSQL;
      const loadTypedSql = async () => {
        const res = await fetch(`${base}/sql-wasm/sql-wasm.wasm`);
        if (!res.ok) throw new Error("SQLite WASM not found");
        return initSqlJs({ wasmBinary: await res.arrayBuffer() });
      };
      if (spec && !cached && window.location.hostname !== "localhost" && window.location.hostname !== "127.0.0.1") {
        typedSQL = await loadTypedSql();
      }
      try {
        const isLocalBrowser =
          browser &&
          (window.location.hostname === "localhost" ||
            window.location.hostname === "127.0.0.1");
        // console.log("Is local browser?", isLocalBrowser);
        if (!cached && isLocalBrowser) {
          const dbRes = await fetch(
            `${base}/api/getSegment?dataset=${selectedDataset}`,
          );
          if (dbRes.ok) {
            const json = await dbRes.json();
            if (
              Array.isArray(json.segmentData) &&
              json.segmentData.length > 0
            ) {
              segmentSources = json.segmentData.map((item) => ({
                sessionId: item.id.replace(/\.json$/, ""),
                data: JSON.parse(item.content),
              }));
              useDB = true;
            }
          }
        } else if (!cached) {
          const SQL = typedSQL ?? await initSqlJs({
            locateFile: (file) => `${base}/sql-wasm/${file}`,
          });
          const res = await fetch(
            `${base}/db/${selectedDataset}_segment_results.db`,
          );
          if (!res.ok) throw new Error("DB not found");
          const buf = await res.arrayBuffer();
          const db = new SQL.Database(new Uint8Array(buf));
          const result = (() => {
            try { return db.exec("SELECT id, content FROM data"); }
            finally { if (spec) db.close(); }
          })();
          if (!result.length) throw new Error("DB empty");
          const { columns, values } = result[0];
          const idIdx = columns.indexOf("id");
          const contentIdx = columns.indexOf("content");

          segmentSources = values.map((row) => {
            const sessionIdRaw = row[idIdx];
            const contentRaw = row[contentIdx];
            return {
              sessionId: String(sessionIdRaw ?? "").replace(/\.json$/, ""),
              data: JSON.parse(String(contentRaw ?? "")),
            };
          });
          useDB = true;
        }
      } catch (e) {
        // console.log("No .db file or .db file is empty.", e);
      }
      if (!useDB && !cached) {
        const fileList = CSVData.map((item) => item.session_id);
        for (const fileName of fileList) {
          let data;
          if (datasetInfo.source === "repo") {
            const dataResponse = await fetch(
              `${base}/dataset/${selectedDataset}/segment_results/${fileName}.json`,
            );
            data = await dataResponse.json();
          }
          if (datasetInfo.source === "upload") {
            const zipBlob = await getUploadedZipByName(selectedDataset);
            if (!zipBlob) throw new Error("Uploaded zip not found");
            const zip = await JSZip.loadAsync(zipBlob);
            const filePathRegex = new RegExp(
              `^${selectedDataset}/segment_results/${fileName}\\.json$`,
              "i",
            );
            const files = zip.file(filePathRegex);
            if (!files || files.length === 0)
              throw new Error(`${fileName}.json not found in zip`);
            const file = files[0];
            const text = await file.async("string");
            data = JSON.parse(text);
          }
          segmentSources.push({
            sessionId: fileName,
            data,
          });
        }
        console.log("Use json files for search");
      }
      if (mode === "spec" && token !== catalogToken) return;
      if (isVariableSpecSearch(specRecord)) {
        const lengths = cached ? cached.allSessionBlocks.map((blocks) => blocks.length)
          : segmentSources.map(({ data }) => blocksOf(data).length);
        const { windows, maxBlockCopies } = estimateSpecSearchCost(lengths, spec.span);
        if (windows > 200_000 || maxBlockCopies > 2_000_000) throw new Error(tooManyWindows);
      }
      const allSessionBlocks = cached?.allSessionBlocks ?? []; // every session's blocks, for the ranking statistics
      const candidates = [];
      const metadata = spec ? new Map() : null;
      const referenceId = sessionData.sessionId ?? sessionId;
      const specSessions = spec ? cached?.specSessions ?? [] : null;
      let referenceSessionBlocks = specSessions?.findLast((session) => session.sessionId === referenceId)?.blocks;
      for (const { sessionId, data } of segmentSources) {
        if (Array.isArray(data.chartData)) {
          data.chartData = data.chartData.map(
            ({ currentText, ...rest }) => rest,
          );
        }
        delete data.paragraphColor;
        delete data.textElements;
        const dataToProcess = blocksOf(data);
        allSessionBlocks.push(dataToProcess);
        if (spec) {
          if (sessionId === referenceId) referenceSessionBlocks = dataToProcess;
          specSessions.push({ sessionId, blocks: dataToProcess, sessionSpan: specSessionSpan(dataToProcess) });
          continue;
        }
        if (sessionId === referenceId) continue;
        const segments = findSegments(dataToProcess, checks, count);
        const taggedSegments = segments.map((segment, index) =>
          segment.map((item) => ({
            ...item,
            id: sessionId,
            segmentId: `${sessionId}_${index}`,
          })),
        );
        results.push(...taggedSegments);
      }
      let finalScore, rankInputs, orderedIds = null, manualFeedbackState = null;
      let referenceInDataset = false;
      const reuse = pendingReuseWeights;
      pendingReuseWeights = null;
      if (spec) {
        if (!specRerankRunner.isCurrent(seq)) return;
        let table = cached;
        if (!table) {
          typedSQL ??= await loadTypedSql();
          if (token !== catalogToken || dataset !== selectedDataset || csv !== CSVData ||
              specSearchDestroyed || !specRerankRunner.isCurrent(seq)) return;
          const db = buildSegmentTable(typedSQL, specSessions);
          table = { db, token, dataset, csv, useDB, allSessionBlocks, specSessions };
          // A repository JSON fallback is temporary; retry the primary path next time.
          if (useDB || datasetInfo.source === "upload") specSegmentTable = table;
        }
        let rows;
        try {
          const turns = requiredTurnOrder(spec, reference);
          rows = runSpecSql(table.db, spec, catalog, { anchorOffsets: true, rowNumbers: true, turns });
          if (!rows.length) diagnoseEmptySpecSearch(table.db, spec, catalog, turns);
        }
        finally { if (table !== specSegmentTable) table.db.close(); }
        for (const { sessionId, start, len, anchorOffsets, rowNumber } of rows) {
          // The session the analyst selected from would always match itself first.
          if (sessionId === referenceId) continue;
          const { blocks: session, sessionSpan } = specSessions[rowNumber - 1];
          const segmentId = `${sessionId}_${start}_${len}`;
          const blocks = session.slice(start, start + len).map((block) => ({ ...block, id: sessionId, segmentId }));
          const row = { segmentId, sessionId, start, len, anchorOffsets };
          metadata.set(segmentId, row);
          candidates.push({ ...row, blocks, sessionSpan });
          results.push(blocks);
        }
        // Only a reference from this dataset can be added back to the saved group.
        referenceInDataset = Boolean(referenceSessionBlocks);
        if (!referenceSessionBlocks) {
          console.warn("Reference session not found in segment results; using whole-session chart blocks.");
          referenceSessionBlocks = convertChartBlocksToCatalogBlocks(sessionData.wholeData).blocks;
        }
        const missingData = missingFeatureData(spec, catalog, allSessionBlocks);
        if (missingData.length) throw new Error(missingData.join(" "));
        const options = { catalog, stats: computeSpecStats(allSessionBlocks, catalog), referenceSessionBlocks, descriptorCache: {} };
        const { attributes: specAttrs, weights: defaultWeights } = specWeights(spec, catalog, reference.length);
        const attrSig = attributeIdsSignature(spec.attributes);
        const prioSig = prioritySignature(spec.attributes);
        const preWeights = specWeightState &&
          specWeightState.reference === sessionData.data &&
          specWeightState.attributeIdsSig === attrSig &&
          specWeightState.prioritiesSig === prioSig &&
          specWeightState.weights.length === defaultWeights.length
          ? specWeightState
          : null;
        const reuseOk = Boolean(
          reuse &&
          reuse.reference === sessionData.data &&
          reuse.prioritySig === prioSig &&
          Array.isArray(reuse.weights) &&
          reuse.weights.length === defaultWeights.length,
        );
        const replay = reuseOk ? reuse.history : null;
        let startWeights = preWeights
          ? [...preWeights.weights]
          : reuseOk
            ? (Array.isArray(replay?.initialWeights) && replay.initialWeights.length === defaultWeights.length
                ? [...replay.initialWeights]
                : [...reuse.weights])
            : defaultWeights;
        const initialLocked = preWeights ? [...preWeights.locked] : defaultWeights.map(() => false);
        const initialHistory = preWeights ? [...preWeights.history] : [];
        let startFeedbackActive = Boolean(preWeights?.isFeedbackActive) ||
          (reuseOk && !weightsEqual(startWeights, defaultWeights));
        patternData = results;
        finalScore = rankSpecCandidates(
          candidates,
          reference,
          spec,
          startFeedbackActive ? { ...options, weights: startWeights } : options,
        );
        orderedIds = mergeOverlappingWindows(finalScore.map(([id]) => metadata.get(id)), { spec })
          .map(({ segmentId }) => segmentId);
        specRankHistory = { initialWeights: [...startWeights], steps: [] };
        rankHistory = null;
        if (replay?.steps?.length && !preWeights) {
          const removedSoFar = new Set();
          for (const step of replay.steps) {
            const stepWeights = Array.isArray(step.weights) && step.weights.length === defaultWeights.length
              ? [...step.weights]
              : startWeights;
            const stepScore = rankSpecCandidates(candidates, reference, spec, { ...options, weights: stepWeights });
            const rejectedIndex = orderedIds.indexOf(step.rejectedId);
            removedSoFar.add(step.rejectedId);
            if (rejectedIndex >= 0) {
              const prefixIds = orderedIds.slice(0, rejectedIndex).filter((id) => !removedSoFar.has(id));
              const prefixSet = new Set(prefixIds);
              const prefixWindows = prefixIds.map((id) => metadata.get(id)).filter(Boolean);
              const tailWindows = stepScore
                .map(([id]) => id)
                .filter((id) => !removedSoFar.has(id) && !prefixSet.has(id))
                .map((id) => metadata.get(id))
                .filter(Boolean);
              orderedIds = mergeOverlappingWindows([...prefixWindows, ...tailWindows], {
                spec,
                removedIds: removedSoFar,
              }).map(({ segmentId }) => segmentId);
            } else {
              orderedIds = mergeOverlappingWindows(stepScore.map(([id]) => metadata.get(id)), {
                spec,
                removedIds: removedSoFar,
              }).map(({ segmentId }) => segmentId);
            }
            startWeights = stepWeights;
            finalScore = stepScore;
            startFeedbackActive = true;
            specRankHistory.steps.push({ rejectedId: step.rejectedId, weights: [...stepWeights] });
          }
        }
        orderedIds = orderedIds.filter((id) => !removedResultIds.has(id));
        console.log(`Pattern search: ${rows.length} windows matched the rules, ${candidates.length} candidates after leaving out the selected session, ${orderedIds.length} results after merging overlapping windows.`);
        const bySegment = new Map(candidates.map((c) => [c.segmentId, c]));
        console.log("Top results (writers H = human, A = AI):\n" + orderedIds.slice(0, 8).map((id, i) => {
          const c = bySegment.get(id);
          const writers = c.blocks.map((b) => (b.source === "user" ? "H" : "A")).join("");
          const d = finalScore.find(([sid]) => sid === id)?.[1];
          return `${i + 1}. ${id}  ${writers}  D=${formatDistance(d)}`;
        }).join("\n"));
        rankInputs = {
          candidates,
          referenceBlocks: reference,
          options,
          spec,
          attributes: specAttrs,
          weights: startWeights,
          locked: initialLocked,
          weightHistory: initialHistory,
          isFeedbackActive: startFeedbackActive,
          candidateIndexById: new Map(candidates.map((c, i) => [c.segmentId, i])),
          keptIds: new Set(),
          rejectedIds: new Set(removedResultIds),
        };
      } else {
        specWeightState = null;
        specRankHistory = null;
        // Legacy vectors scale over the whole dataset, not just the filtered candidates.
        const rankingStats = computeRankingStats(allSessionBlocks, count);
        for (const segment of results) {
          const vector = buildVectorFromSegment(segment, checks, rankingStats);
          vector.id = segment[0]?.id ?? null;
          vector.segmentId = segment[0]?.segmentId ?? null;
          patternVectors.push(vector);
        }
        if (!specRerankRunner.isCurrent(seq)) return;
        const currentVector = buildVectorForCurrentSegment(currentResults, checks, rankingStats);
        patternData = results;
        const rankWeights = initialWeights(currentVector);
        weights.set(rankWeights);
        finalScore = await calculateRankAuto(patternVectors, currentVector, 4, 100, rankWeights, false);
        if (!specRerankRunner.isCurrent(seq)) return;
        orderedIds = finalScore.map(([segmentId]) => segmentId).filter((id) => !removedResultIds.has(id));
        rankHistory = { initialWeights: { ...rankWeights }, steps: [] };
        manualFeedbackState = { patternVectors, currentVector, rejected: [] };
      }
      if (!specRerankRunner.isCurrent(seq)) return;
      const idToData = Object.fromEntries(
        patternData.map((d) => [d[0].segmentId, d]),
      );
      if (spec) {
        specWeightState = null;
        feedbackRankState = null;
        specRankState = {
          reference: sessionData.data,
          referenceId: referenceInDataset ? referenceId : null,
          filterSig: searchedFilterSig,
          ...rankInputs,
          metadata,
          idToData,
          distances: new Map(finalScore),
          attributeIdsSignature: attributeIdsSignature(spec.attributes),
          prioritiesSignature: prioritySignature(spec.attributes),
        };
        lastSearchedFilterSig = {
          reference: sessionData.data,
          sig: searchedFilterSig,
        };
      } else {
        feedbackRankState = manualFeedbackState;
      }
      const fullData = orderedIds.map((segmentId) => idToData[segmentId]).filter(Boolean);
      searchCount = fullData.length;
      patternDataLoad(fullData, 30, seq);
    } catch (error) {
      if (!specRerankRunner.isCurrent(seq)) return;
      isSearch = 0;
      console.error("Search failed", error);
      if (mode === "spec") alert(error.message === tooManyWindows
        ? tooManyWindows : "Pattern search failed. Please check the console for details.");
    }
  }

  async function segmentQuery(patternVectors, checks, seq = specRerankRunner.currentSeq()) {
    // Temporarily use checkboxes to build vector, later will be replaced by interpreter output
    // Function called when interpretedQuery is not empty
    // console.log("search with interpreted query...");

    if (!interpretedQuery || interpretedQuery.trim() === "") {
      console.warn("No query provided");
      return;
    }

    try {
      const wasmResponse = await fetch(`${base}/sql-wasm/sql-wasm.wasm`);
      const wasmBinary = await wasmResponse.arrayBuffer();
      const SQL = await initSqlJs({ wasmBinary });

      const isLineChart = selectionSrc.startsWith("lineChart");

      const dbResponse = await fetch(
        isLineChart
          ? `${base}/db/${selectedDataset}_json.db`
          : `${base}/db/${selectedDataset}_segment_results.db`,
      );

      const dbBuffer = await dbResponse.arrayBuffer();
      if (!specRerankRunner.isCurrent(seq)) return;
      const db = new SQL.Database(new Uint8Array(dbBuffer));
      const queryResults = db.exec(interpretedQuery);

      if (!queryResults || queryResults.length === 0) {
        if (!specRerankRunner.isCurrent(seq)) return;
        console.warn("Query returned no results");
        patternData = [];
        searchCount = 0;
        patternDataLoad([], 30, seq);
        return;
      }

      const stepStats = queryResults[0];
      if (!stepStats || !stepStats.values) {
        if (!specRerankRunner.isCurrent(seq)) return;
        console.warn("Invalid query results structure");
        patternData = [];
        searchCount = 0;
        patternDataLoad([], 30, seq);
        return;
      }

      const filteredWindows = stepStats.values.map((row) =>
        JSON.parse(String(row[3])),
      );
      patternData = filteredWindows;
      patternData = patternData.filter((arr) => {
        return arr.length > 0 && arr[0].residual_vector_norm !== 0;
      });

      //slicing for testing purposes
      // patternData = patternData.slice(0, 100);

      // Ranking statistics over every session in the same table the query searched
      // (the query result holds only the filtered windows).
      const allRows = db.exec("SELECT content FROM data")[0]?.values ?? [];
      const rankingStats = computeRankingStats(
        allRows.map((row) => blocksOf(JSON.parse(String(row[0])))),
        currentResults.length,
      );
      const currentVector = buildVectorForCurrentSegment(
        currentResults,
        checks,
        rankingStats,
      );

      patternVectors = [];
      for (const segment of patternData) {
        const vector = buildVectorFromSegment(segment, checks, rankingStats);
        vector.id = segment[0]?.id ?? null;
        vector.segmentId = segment[0]?.segmentId ?? null;
        patternVectors.push(vector);
      }

      const rankWeights = initialWeights(currentVector);
      weights.set(rankWeights);
      const finalScore = await calculateRankAuto(patternVectors, currentVector, 4, 100, rankWeights);
      if (!specRerankRunner.isCurrent(seq)) return;
      const idToData = Object.fromEntries(
        patternData.map((d) => [d[0].segmentId, d]),
      );
      const fullData = finalScore.map(([segmentId]) => idToData[segmentId]);
      feedbackRankState = { patternVectors, currentVector, rejected: [] };
      searchCount = fullData.length;
      // console.log("Full data", fullData);
      patternDataLoad(fullData, 30, seq);
    } catch (error) {
      if (!specRerankRunner.isCurrent(seq)) return;
      console.error("segmentQuery failed:", error);
      patternData = [];
      searchCount = 0;
      patternDataLoad([], 30, seq);
      alert("Search query failed. Please check the console for details.");
    }
  }

  // let isWeights = false;
  // function setWeight() {
  //   isWeights = !isWeights;
  // }
  let weights = writable({
    s: 1,
    t: 1,
    p: 1,
    tr: 1,
    sem: 1,
  });
  // let initialWeights = get(weights);

  // $: if (xScaleBarChartFactor || xScaleLineChartFactor) {
  //   initialWeights.p = Math.round((yScaleFactor + Number.EPSILON) * 100) / 100;
  //   initialWeights.sem =
  //     Math.round((xScaleBarChartFactor + Number.EPSILON) * 100) / 100;
  //   initialWeights.t =
  //     Math.round((xScaleLineChartFactor + Number.EPSILON) * 1e2) / 1e2;
  // }

  // $: if (zoomTransforms && $clickSession?.sessionId && initialWeights) {
  //   const scale = zoomTransforms[$clickSession.sessionId]?.k ?? 1;

  //   weights.update((w) => {
  //     const updated = {
  //       ...w,
  //       t: Math.round((initialWeights.t * scale + Number.EPSILON) * 1e2) / 1e2,
  //       p: Math.round((initialWeights.p * scale + Number.EPSILON) * 100) / 100,
  //       sem: initialWeights.sem,
  //     };
  //     return updated;
  //   });
  // }

  export async function calculateRankAuto(
    patternVectors,
    currentVector,
    threadCount = 4,
    threshold = 100,
    rankWeights = get(weights),
    deterministic = false,
  ) {
    if (!hasActiveWeights(rankWeights)) {
      return patternVectors.map((item) => [item.segmentId, 0]);
    }
    if (patternVectors.length <= threshold) {
      return calculateRank(patternVectors, currentVector, rankWeights);
    } else {
      return calculateRankWorkers(patternVectors, currentVector, threadCount, rankWeights, deterministic);
    }
  }

  function calculateRank(patternVectors, currentVector, rankWeights = get(weights)) {
    return rankVectors(patternVectors, currentVector, rankWeights);
  }

  async function calculateRankWorkers(
    patternVectors,
    currentVector,
    threadCount = 4,
    rankWeights = get(weights),
    deterministic = false,
  ) {
    return rankVectorsInWorkers(
      patternVectors,
      currentVector,
      rankWeights,
      () => new RankWorker(),
      { threadCount, deterministic },
    );
  }

  let fetchProgress = 0;
  let allSearchResults = []; // Store all search results for lazy loading
  let loadedResultCount = 0; // Track how many results have been loaded
  let isLoadingMore = false; // Track if we're loading more results

  function computeHighlightRangesFromSegments(segments) {
    if (!Array.isArray(segments) || segments.length === 0) {
      return { time: null, progress: null, windows: [] };
    }

    const toMinutes = (secondsValue, minutesValue, fallbackValue) => {
      if (Number.isFinite(secondsValue)) {
        return secondsValue / 60;
      }
      if (Number.isFinite(minutesValue)) {
        return minutesValue;
      }
      if (Number.isFinite(fallbackValue)) {
        return fallbackValue;
      }
      return null;
    };

    const toPercentage = (primaryValue, fallbackValue) => {
      if (Number.isFinite(primaryValue)) {
        const base =
          Math.abs(primaryValue) <= 1.0001 ? primaryValue * 100 : primaryValue;
        return base;
      }
      if (Number.isFinite(fallbackValue)) {
        const base =
          Math.abs(fallbackValue) <= 1.0001
            ? fallbackValue * 100
            : fallbackValue;
        return base;
      }
      return null;
    };

    const allTimes = [];
    const allProgresses = [];

    segments.forEach((item) => {
      const startTimeSeconds = Number(item.start_time);
      const endTimeSeconds = Number(item.end_time);
      const startTimeMinutes = Number(item.startTime ?? item.startTimeMinutes);
      const endTimeMinutes = Number(item.endTime ?? item.endTimeMinutes);
      const singleTime = Number(item.time);

      const startTime = toMinutes(
        startTimeSeconds,
        startTimeMinutes,
        singleTime,
      );
      const endTime = toMinutes(endTimeSeconds, endTimeMinutes, singleTime);

      if (startTime !== null) {
        allTimes.push(startTime);
      }
      if (endTime !== null) {
        allTimes.push(endTime);
      }

      const startProgress = toPercentage(
        Number(item.start_progress ?? item.startProgress ?? item.progressStart),
        Number(item.percentage),
      );
      const endProgress = toPercentage(
        Number(item.end_progress ?? item.endProgress ?? item.progressEnd),
        Number(item.percentage),
      );

      if (startProgress !== null) {
        allProgresses.push(startProgress);
      }
      if (endProgress !== null) {
        allProgresses.push(endProgress);
      }
    });

    let timeRange = null;
    if (allTimes.length) {
      const minTime = Math.min(...allTimes);
      const maxTime = Math.max(...allTimes);
      if (Number.isFinite(minTime) && Number.isFinite(maxTime)) {
        timeRange = {
          min: Math.min(minTime, maxTime),
          max: Math.max(minTime, maxTime),
        };
      }
    }

    let progressRange = null;
    if (allProgresses.length) {
      const rawMin = Math.min(...allProgresses);
      const rawMax = Math.max(...allProgresses);
      if (Number.isFinite(rawMin) && Number.isFinite(rawMax)) {
        const clampedMin = Math.min(Math.max(rawMin, 0), 100);
        const clampedMax = Math.min(Math.max(rawMax, clampedMin), 100);
        progressRange = {
          min: clampedMin,
          max: clampedMax,
        };
      }
    }

    const windows =
      timeRange || progressRange
        ? [
            {
              time: timeRange,
              progress: progressRange,
            },
          ]
        : [];

    const mode =
      timeRange && progressRange
        ? "both"
        : timeRange
          ? "time"
          : progressRange
            ? "progress"
            : null;

    const selectionContext =
      mode === "time"
        ? {
            selectionSource: "lineChart_x",
            timeMin: timeRange?.min ?? null,
            timeMax: timeRange?.max ?? null,
            progressMin: progressRange?.min ?? null,
            progressMax: progressRange?.max ?? null,
          }
        : mode === "progress"
          ? {
              selectionSource: "lineChart_y",
              timeMin: timeRange?.min ?? null,
              timeMax: timeRange?.max ?? null,
              progressMin: progressRange?.min ?? null,
              progressMax: progressRange?.max ?? null,
            }
          : mode === "both"
            ? {
                selectionSource: "lineChart_y",
                timeMin: timeRange?.min ?? null,
                timeMax: timeRange?.max ?? null,
                progressMin: progressRange?.min ?? null,
                progressMax: progressRange?.max ?? null,
              }
            : {
                selectionSource: null,
                timeMin: timeRange?.min ?? null,
                timeMax: timeRange?.max ?? null,
                progressMin: progressRange?.min ?? null,
                progressMax: progressRange?.max ?? null,
              };

    return {
      time: timeRange,
      progress: progressRange,
      windows,
      mode,
      selectionContext,
    };
  }

  async function patternDataLoad(results, initialLoadCount = 30, seq = specRerankRunner.currentSeq()) {
    if (!specRerankRunner.isCurrent(seq)) return;
    console.log(`Search complete: ${results.length} total results found`);
    console.time("Initial load time");

    // Store all results for lazy loading
    allSearchResults = results.filter((group) => !removedResultIds.has(group[0]?.segmentId));
    searchCount = allSearchResults.length;
    loadedResultCount = 0;

    // Clear existing data
    resetSearchResultSnapshotState();
    patternDataList.set([]);

    // Load initial batch
    await loadMoreResultsInternal(initialLoadCount, false, seq);
    if (!specRerankRunner.isCurrent(seq)) {
      console.timeEnd("Initial load time");
      return;
    }

    console.timeEnd("Initial load time");
    // console.log(
      // `Loaded ${loadedResultCount} of ${allSearchResults.length} results (showing first ${$showResultCount})`,
    // );

    // First visible batch starts as live charts and will be frozen on next load-more click.
    pendingFreezeSegmentIds = getVisibleSegmentIds($showResultCount);

    isSearch = 2; // reset search state; 0: not searching, 1: searching, 2: search done
    fetchProgress = 0;
  }

  async function loadMoreResultsInternal(count = 10, requireComplete = false, seq = specRerankRunner.currentSeq()) {
    if (!specRerankRunner.isCurrent(seq)) return;
    const startIndex = loadedResultCount;
    const endIndex = Math.min(startIndex + count, allSearchResults.length);

    if (startIndex >= allSearchResults.length) {
      return; // No more results to load
    }

    console.log(`Loading results ${startIndex + 1}-${endIndex}...`);
    isLoadingMore = true;

    try {
      const resultsToLoad = allSearchResults.slice(startIndex, endIndex);
      const ids = resultsToLoad.map((group) => group[0]?.id).filter(Boolean);

      // Load data in smaller batches for better UX
      const BATCH_SIZE = 10;
      for (let i = 0; i < ids.length; i += BATCH_SIZE) {
        if (!specRerankRunner.isCurrent(seq)) return;
        fetchProgress = Math.round(
          ((startIndex + i) / allSearchResults.length) * 100,
        );
        const chunk = ids.slice(i, i + BATCH_SIZE);
        await Promise.allSettled(chunk.map((id) => fetchDataSummary(id)));
        if (!specRerankRunner.isCurrent(seq)) return;
      }

      const sessionDataMap = get(storeSessionSummaryData);
      if (requireComplete && resultsToLoad.some((group) =>
        !removedResultIds.has(group[0]?.segmentId) && !sessionDataMap.has(group[0]?.id))) {
        throw new Error("Could not load all requested results.");
      }
      const newData = resultsToLoad
        .map((group) => {
          const id = group[0]?.id;
          const sessionData = sessionDataMap.get(id);
          if (!sessionData || removedResultIds.has(group[0]?.segmentId)) return null;
          const newSessionData = { ...sessionData };
          delete newSessionData.paragraphColor;
          delete newSessionData.summaryData;
          delete newSessionData.textElements;

          if (Array.isArray(newSessionData.chartData)) {
            newSessionData.chartData = newSessionData.chartData.map((item) => {
              const newItem = { ...item };
              delete newItem.currentText;
              delete newItem.currentColor;
              return newItem;
            });
          }
          const highlightRanges = computeHighlightRangesFromSegments(group);
          const fallbackMode = resolveHighlightModeFromSource(
            searchDetail?.selectionSource ?? null,
          );
          const highlightMode = fallbackMode ?? highlightRanges.mode ?? null;
          const selectionContext = highlightRanges.selectionContext ?? {
            selectionSource:
              highlightMode === "time"
                ? "lineChart_x"
                : highlightMode === "progress"
                  ? "lineChart_y"
                  : null,
            timeMin: highlightRanges.time?.min ?? null,
            timeMax: highlightRanges.time?.max ?? null,
            progressMin: highlightRanges.progress?.min ?? null,
            progressMax: highlightRanges.progress?.max ?? null,
          };
          return {
            ...newSessionData,
            chartData: Array.isArray(newSessionData.chartData)
              ? newSessionData.chartData
              : [],
            segments: group,
            segmentId: group[0]?.segmentId,
            distance: getSpecResultDistance(group),
            highlightRanges: {
              ...highlightRanges,
              mode: highlightMode,
              selectionContext,
            },
          };
        })
        .filter(Boolean);

      if (!specRerankRunner.isCurrent(seq)) return;
      // Append new data to existing list
      patternDataList.update((current) => [...current, ...newData]);
      loadedResultCount = endIndex;
      // console.log(
        // `Loaded ${newData.length} results (total loaded: ${loadedResultCount}/${allSearchResults.length})`,
      // );
    } catch (error) {
      console.error("Error loading more results:", error);
    } finally {
      if (specRerankRunner.isCurrent(seq)) {
        isLoadingMore = false;
      }
    }
  }

  function closePatternSearch() {
    showPatternSearch = false;
    selectionMode = false;
  }

  let selectionSrc = null;

  function resolveHighlightModeFromSource(source) {
    if (source === "lineChart_x") return "time";
    if (source === "lineChart_y" || source === "barChart_y") return "progress";
    return null;
  }

  function handleSelectionChanged(event) {
    pendingReuseSelection = null; // the user's own selection replaces a re-used one
    showResultCount.set(15);
    exp_result = {
      explanations: [],
      filters: []
    };

    if (sharedSelection) {
      selectionSrc = sharedSelection.selectionSource;
    }

    if (sharedSelection && sharedSelection.selectionSource === "lineChart_x") {
      // console.log("Setting lineChart_x options");
      isProgressChecked = true;
      isTimeChecked = true;
      isSourceChecked = false;
      isSemanticChecked = false;
      isValueRangeChecked = false;
      isValueTrendChecked = false;
      isExactSearchTime = true;
      isExactSearchProgress = true;
      isExactSearchSource = false;
      isExactSearchTrend = false;
    } else if (
      sharedSelection &&
      sharedSelection.selectionSource === "lineChart_y"
    ) {
      // console.log("Setting lineChart_y options");
      isProgressChecked = true;
      isTimeChecked = true;
      isSourceChecked = true;
      isSemanticChecked = true;
      isValueRangeChecked = true;
      isValueTrendChecked = true;
      isExactSearchProgress = true;
      isExactSearchTime = true;
      isExactSearchSource = true;
      isExactSearchTrend = true;
    } else if (
      sharedSelection &&
      sharedSelection.selectionSource === "barChart_y"
    ) {
      // console.log("Setting barChart_y options");
      isProgressChecked = true;
      isTimeChecked = false;
      isSourceChecked = true;
      isSemanticChecked = true;
      isValueRangeChecked = true;
      isValueTrendChecked = true;
      isExactSearchProgress = true;
      isExactSearchSource = true;
      isExactSearchTrend = true;
    } else {
      // console.log("Setting default options");
      isProgressChecked = false;
      isTimeChecked = false;
      isSourceChecked = true;
      isExactSearchSource = true;
      isSemanticChecked = true;
      isValueRangeChecked = true;
      isValueTrendChecked = true;
      isExactSearchTrend = true;
    }

    semanticTrend = [];
    specInterpretation = null;
    specRankState = null;
    specWeightState = null;
    invalidatePendingRanking();
    selectedPatterns = {};
    patternData = [];
    resetSearchResultSnapshotState();
    patternDataList.set([]);
    currentResults = {};
    const { sessionId, range, dataRange, data, wholeData, sources } =
      event.detail;

    writingProgressRange = [
      dataRange.progressRange.min,
      dataRange.progressRange.max,
    ];

    // Use time range in dataRange, no different bewteen Time and Progress mode
    timeRange = [dataRange.timeRange.min, dataRange.timeRange.max];
    sourceRange = sources;
    semanticRange = [dataRange.scRange.min, dataRange.scRange.max];
    semanticData = dataRange.sc.sc;
    semanticTrend = getTrendPattern(semanticData);
    currentResults = data;
    lastSession = $clickSession;

    const highlightWindows = [];
    const highlightMode = resolveHighlightModeFromSource(selectionSrc);

    if (highlightMode === "progress") {
      highlightWindows.push({
        progress: { ...range.progress },
      });
    }

    if (highlightMode === "time") {
      highlightWindows.push({
        time: { min: timeRange[0], max: timeRange[1] },
      });
    }

    selectedPatterns[sessionId] = {
      range,
      dataRange,
      data,
      wholeData,
      sources,
      scRange: `${range.sc.min.toFixed(1)} - ${range.sc.max.toFixed(1)}%`,
      progressRange: `${range.progress.min.toFixed(1)} - ${range.progress.max.toFixed(1)}%`,
      count: data.length,

      selectedTimeRange:
        sharedSelection &&
        sharedSelection.timeMin !== undefined &&
        sharedSelection.timeMax !== undefined
          ? { min: sharedSelection.timeMin, max: sharedSelection.timeMax }
          : null,
      highlightWindows,
      highlightMode,
    };
  }

  function handleSelectionCleared(event) {
    const resolvedSessionId =
      event.detail.sessionId ??
      sharedSelection?.sessionId ??
      $clickSession?.sessionId ??
      lastSession?.sessionId;

    if (resolvedSessionId && selectedPatterns[resolvedSessionId]) {
      const { [resolvedSessionId]: _, ...rest } = selectedPatterns;
      selectedPatterns = rest;
    }
  }

  function change2bar() {
    showMulti = !showMulti;
    clickSession.set([]);
  }

  function change2main() {
    showMulti = false;
    clickSession.set([]);
  }

  function backToLanding() {
    if (typeof window !== "undefined") window.scrollTo(0, 0);
    selectedCategoryFilter = null;
    filteredByCategory = [];

    const originalFilteredData = tableData.filter((session) =>
      $selectedTags.includes(session.prompt_code),
    );
    const originalUpdatedData = originalFilteredData.map((row) => ({
      ...row,
      selected: true,
    }));
    filterTableData.set(originalUpdatedData);
  }

  async function fetchInitData(sessionId, isDelete) {
    if (isDelete) {
      initData.update((data) =>
        data.filter((item) => item.sessionId !== sessionId),
      );
      return;
    }
    const similarityData = await fetchSimilarityData(sessionId);
    const llmScore = await fetchLLMScore(sessionId, CSVData);

    if (similarityData) {
      initData.update((sessions) => {
        const existingIndex = sessions.findIndex(
          (s) => s.sessionId === sessionId,
        );

        if (existingIndex !== -1) {
          sessions[existingIndex] = {
            ...sessions[existingIndex],
            llmScore: llmScore,
          };
        } else {
          sessions.push({
            sessionId,
            similarityData,
            totalSimilarityData: similarityData,
            llmScore: llmScore,
          });
        }
        return [...sessions];
      });
    }
  }

  const fetchSessions = async () => {
    try {
      const datasetInfo = datasets.find((d) => d.name === selectedDataset);
      let text;
      if (datasetInfo.source === "repo") {
        const response = await fetch(
          `${base}/dataset/${selectedDataset}/session.csv`,
        );
        if (!response.ok) throw new Error("Failed to fetch CSV data");
        text = await response.text();
      }
      if (datasetInfo.source === "upload") {
        const zipBlob = await getUploadedZipByName(selectedDataset);
        if (!zipBlob) throw new Error("Uploaded zip not found");
        const zip = await JSZip.loadAsync(zipBlob);
        const sessionFiles = zip.file(
          new RegExp(`^${selectedDataset}/session\\.csv$`, "i"),
        );
        if (!sessionFiles || sessionFiles.length === 0)
          throw new Error("session.csv not found in zip");
        const sessionFile = sessionFiles[0];
        text = await sessionFile.async("string");
      }
      // The CSV ends with a newline; without skipEmptyLines that yields a blank row whose
      // empty session_id was requested as ".../segment_results/.json" (404).
      const parsedData = Papa.parse(text, { header: true, skipEmptyLines: true }).data
        .filter((row) => row.session_id && row.session_id.trim() !== "");
      sessions = parsedData.map((session) => ({
        session_id: session.session_id,
        prompt_code: session.prompt_code,
      }));

      if (firstSession) {
        tableData = sessions.map((session) => {
          return {
            session_id: session.session_id,
            prompt_code: session.prompt_code,
            selected: true,
          };
        });

        selectedSession = sessions.map((session) => session.session_id);
        firstSession = false;
        selectedTags.set([
          "reincarnation",
          "bee",
          "sideeffect",
          "pig",
          "obama",
          "mana",
          "dad",
          "mattdamon",
          "shapeshifter",
          "isolation",
          "cat",
        ]);

        $filterTableData = tableData.filter((session) =>
          $selectedTags.includes(session.prompt_code),
        );

        filterOptions = Array.from(
          new Set(tableData.map((row) => row.prompt_code)),
        );
      }
    } catch (error) {
      console.error("Error when fetching sessions:", error);
    }
  };

  const fetchDataSummary = async (sessionFile) => {
    try {
      let data;
      const datasetInfo = datasets.find((d) => d.name === selectedDataset);
      if (datasetInfo.source === "repo") {
        const response = await fetch(
          `${base}/dataset/${selectedDataset}/json/${sessionFile}.json`,
        );
        if (!response.ok)
          throw new Error(`Failed to fetch session data: ${response.status}`);
        data = await response.json();
      }
      if (datasetInfo.source === "upload") {
        const zipBlob = await getUploadedZipByName(selectedDataset);
        if (!zipBlob) throw new Error("Uploaded zip not found");
        const zip = await JSZip.loadAsync(zipBlob);
        const filePathRegex = new RegExp(
          `^${selectedDataset}/json/${sessionFile}\\.json$`,
          "i",
        );
        const files = zip.file(filePathRegex);
        if (!files || files.length === 0)
          throw new Error(`${sessionFile}.json not found in zip`);
        const file = files[0];
        const text = await file.async("string");
        data = JSON.parse(text);
      }

      const time0 = new Date(data.actions[0].event_time);
      const time100 = new Date(
        data.actions[data.actions.length - 1].event_time,
      );
      const currentTime = (time100.getTime() - time0.getTime()) / (1000 * 60); // in minutes
      const similarityData = await fetchSimilarityData(sessionFile);
      const chartData = handleEventsSummary(data, similarityData);
      let updatedSession = {
        sessionId: sessionFile,
        time0,
        time100: currentTime,
        currentTime,
        chartData,
        similarityData: similarityData || undefined,
        totalSimilarityData: similarityData || undefined,
      };

      storeSessionSummaryData.update((sessionMap) => {
        const newMap = new Map(sessionMap);
        const existing = newMap.get(sessionFile);

        if (existing) {
          newMap.set(sessionFile, { ...existing, ...updatedSession });
        } else {
          newMap.set(sessionFile, updatedSession);
        }

        return newMap;
      });
    } catch (error) {
      console.error("Error when reading the data file (summary only):", error);
    }
  };

  const fetchData = async (sessionFile, isDelete) => {
    if (!firstSession && isDelete) {
      storeSessionData.update((map) => {
        const newMap = new Map(map);
        newMap.delete(sessionFile);
        return newMap;
      });
      return;
    }
    try {
      const datasetInfo = datasets.find((d) => d.name === selectedDataset);
      let data;
      if (datasetInfo.source === "repo") {
        const response = await fetch(
          `${base}/dataset/${selectedDataset}/json/${sessionFile}.json`,
        );
        if (!response.ok)
          throw new Error(`Failed to fetch session data: ${response.status}`);
        data = await response.json();
      }
      if (datasetInfo.source === "upload") {
        const zipBlob = await getUploadedZipByName(selectedDataset);
        if (!zipBlob) throw new Error("Uploaded zip not found");
        const zip = await JSZip.loadAsync(zipBlob);
        const filePathRegex = new RegExp(
          `^${selectedDataset}/json/${sessionFile}\\.json$`,
          "i",
        );
        const files = zip.file(filePathRegex);
        if (!files || files.length === 0)
          throw new Error(`${sessionFile}.json not found in zip`);
        const file = files[0];
        const text = await file.async("string");
        data = JSON.parse(text);
      }

      time0 = new Date(data.actions[0].event_time);
      time100 = new Date(data.actions[data.actions.length - 1].event_time);
      time100 = (time100.getTime() - time0.getTime()) / (1000 * 60);
      currentTime = time100;
      // segment_results times count from init_time, chart times from the first action
      const initTime = new Date(data.init_time ?? NaN);
      const segmentTimeOffset =
        (time0.getTime() - initTime.getTime()) / (1000 * 60) || 0;

      const { chartData, textElements, paragraphColor, summaryData, eventLog, initLen } =
        handleEvents(data);
      const similarityData = await fetchSimilarityData(sessionFile);
      let updatedSession = {
        sessionId: sessionFile,
        time0,
        time100,
        currentTime,
        segmentTimeOffset,
        totalTextLength: data.text,
        eventLog,
        initLen,
        chartData,
        textElements,
        paragraphColor,
        summaryData,
        similarityData: similarityData || undefined,
        totalSimilarityData: similarityData || undefined,
      };
      storeSessionData.update((sessionMap) => {
        const newMap = new Map(sessionMap);
        const existing = newMap.get(sessionFile);

        if (existing) {
          newMap.set(sessionFile, { ...existing, ...updatedSession });
        } else {
          newMap.set(sessionFile, updatedSession);
        }

        return newMap;
      });
      return true;
    } catch (error) {
      lastFetchError = `(${error.message})`;
      console.error("Error when reading the data file:", error);
      return false;
    }
  };

  const fetchSimilarityData = async (sessionFile) => {
    try {
      const datasetInfo = datasets.find((d) => d.name === selectedDataset);
      let data;
      if (datasetInfo.source === "repo") {
        const response = await fetch(
          `${base}/dataset/${selectedDataset}/segment_results/${sessionFile}.json`,
        );
        if (!response.ok)
          throw new Error(`Failed to fetch session data: ${response.status}`);
        data = (await response.json()) || [];
      }
      if (datasetInfo.source === "upload") {
        const zipBlob = await getUploadedZipByName(selectedDataset);
        if (!zipBlob) throw new Error("Uploaded zip not found");
        const zip = await JSZip.loadAsync(zipBlob);
        const filePathRegex = new RegExp(
          `^${selectedDataset}/segment_results/${sessionFile}\\.json$`,
          "i",
        );
        const files = zip.file(filePathRegex);
        if (!files || files.length === 0)
          throw new Error(`${sessionFile}.json not found in zip`);
        const file = files[0];
        const text = await file.async("string");
        data = JSON.parse(text) || [];
      }

      return data;
    } catch (error) {
      console.error("Error when reading the data file:", error);
      return null;
    }
  };

  let db;
  function openDB() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open("InkPulseDB", 1);

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains("uploadedZips")) {
          db.createObjectStore("uploadedZips", {
            keyPath: "id",
            autoIncrement: true,
          });
        }
      };

      request.onsuccess = () => {
        db = request.result;
        resolve(db);
      };

      request.onerror = () => reject(request.error);
    });
  }

  function addZip(file) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction("uploadedZips", "readwrite");
      const store = tx.objectStore("uploadedZips");
      const request = store.add({
        name: file.name,
        blob: file,
        date: new Date(),
      });

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  function getAllZips() {
    return new Promise((resolve, reject) => {
      const tx = db.transaction("uploadedZips", "readonly");
      const store = tx.objectStore("uploadedZips");
      const request = store.getAll();

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  let isLoadOverallData = false;
  let CSVData = [];
  let featureData = [];

  // Helper: Format field name to readable label
  function formatLabel(key) {
    // residual_vector_norm → Residual Vector Norm
    // semantic_change_v2 → Semantic Change V2
    return key
      .split("_")
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(" ");
  }

  // Build attribute configuration from detected fields
  function buildAttributeConfigs(detectedFields) {
    if (!detectedFields) return null;

    // console.log("Building attribute configs from detected fields");
    const config = {};

    // Add range fields
    for (const field of detectedFields.rangeFields) {
      const { key } = field;

      // Special handling for known fields
      if (key === "progress") {
        config[key] = {
          label: "Writing length",
          getValue: (item) =>
            ((item.start_progress + item.end_progress) / 2) * 100,
          getStart: (item) => item.start_progress * 100,
          getEnd: (item) => item.end_progress * 100,
          hasRange: true,
          domain: [0, 100],
        };
      } else if (key === "time") {
        config[key] = {
          label: "Time (min)",
          getValue: (item) => (item.start_time + item.end_time) / 2 / 60,
          getStart: (item) => item.start_time / 60,
          getEnd: (item) => item.end_time / 60,
          hasRange: true,
          domain: null, // auto-calculate
        };
      } else {
        // Generic range field
        config[key] = {
          label: field.label,
          getValue: (item) => (item[`start_${key}`] + item[`end_${key}`]) / 2,
          getStart: (item) => item[`start_${key}`],
          getEnd: (item) => item[`end_${key}`],
          hasRange: true,
          domain: null, // auto-calculate
        };
      }

      // console.log(`    Added range field config: ${key}`);
    }

    // Add point value fields
    for (const field of detectedFields.pointFields) {
      const { key } = field;

      // Special handling for semantic fields
      if (key === "residual_vector_norm") {
        config.semantic_change = {
          label: "Semantic Change",
          getValue: (item) => item.residual_vector_norm,
          hasRange: false,
          domain: [0, 1],
        };
        // console.log(
          // `    Added point field config: semantic_change (from ${key})`,
        // );
      } else {
        // Generic point field
        config[key] = {
          label: field.label,
          getValue: (item) => item[key],
          hasRange: false,
          domain: null, // auto-calculate
        };
        // console.log(`    Added point field config: ${key}`);
      }
    }

    // console.log("  Config built successfully:", config);
    return config;
  }

  // Detect available fields from chartData (fine-grained data)
  function detectLineChartFields(chartDataSample) {
    // console.log("Detecting LineChart fields from chartData");

    if (!chartDataSample || chartDataSample.length === 0) {
      console.warn("No chartData sample available");
      return null;
    }

    const sample = chartDataSample[0];
    // console.log("  LineChart sample:", sample);

    const fields = {
      numericFields: [],
    };

    // Fields to exclude from LineChart (not useful for visualization)
    const excludedFields = ["index", "opacity"];

    // Iterate all keys in sample
    for (const key in sample) {
      const value = sample[key];

      // Check if numeric
      if (typeof value !== "number") {
        // console.log(`Skipping non-numeric field: ${key} (${typeof value})`);
        continue;
      }

      // Skip excluded fields
      if (excludedFields.includes(key)) {
        // console.log(`     Skipping excluded field: ${key}`);
        continue;
      }

      fields.numericFields.push({
        key,
        label: formatLabel(key),
      });
      // console.log(`    Numeric field detected: ${key}`);
    }

    // console.log("  LineChart detection complete:", fields);
    return fields;
  }

  // Build LineChart attribute configuration
  function buildLineChartConfigs(detectedFields) {
    if (!detectedFields) return null;

    // console.log("Building LineChart attribute configs");
    const config = {};

    for (const field of detectedFields.numericFields) {
      const { key } = field;

      // Special handling for known fields
      if (key === "time") {
        config[key] = {
          label: "Time (min)",
          getValue: (item) => item.time,
          domain: null, // auto-calculate
        };
      } else if (key === "percentage") {
        config.progress = {
          // map percentage to progress
          label: "Writing Length",
          getValue: (item) => item.percentage,
          domain: [0, 100],
        };
      } else {
        // Generic numeric field
        config[key] = {
          label: field.label,
          getValue: (item) => item[key],
          domain: null, // auto-calculate
        };
      }

      // console.log(`Added LineChart field config: ${key}`);
    }

    // console.log("LineChart config built:", config);
    return config;
  }

  // Detect available fields from segment_results data
  async function detectAvailableFields(datasetName) {
    try {
      // console.log("Detecting fields for dataset:", datasetName);

      // 1. Get first session's segment_results data
      if (!CSVData || CSVData.length === 0) {
        console.warn("No CSV data available for field detection");
        return null;
      }

      const firstSessionId = CSVData[0]?.session_id;
      if (!firstSessionId) {
        console.warn("No valid session ID found");
        return null;
      }

      // console.log("Sampling from session:", firstSessionId);

      const segmentData = await fetchSimilarityData(firstSessionId);
      if (!segmentData || !segmentData.length) {
        console.warn("No segment data available");
        return null;
      }

      // 2. Analyze first segment's fields
      const sample = segmentData[0];
      // console.log("  Sample data:", sample);

      const fields = {
        rangeFields: [],
        pointFields: [],
        metaFields: [],
      };

      const processedRangeKeys = new Set();

      // 3. Iterate all keys
      for (const key in sample) {
        const value = sample[key];

        // Skip non-numeric fields
        if (typeof value !== "number") {
          // console.log(
            // `     Skipping non-numeric field: ${key} (${typeof value})`,
          // );
          continue;
        }

        // Identify range fields (start_/end_)
        if (key.startsWith("start_") || key.startsWith("end_")) {
          const baseKey = key.replace(/^(start_|end_)/, "");

          if (processedRangeKeys.has(baseKey)) continue;

          // Check if both start_ and end_ exist
          if (
            sample[`start_${baseKey}`] !== undefined &&
            sample[`end_${baseKey}`] !== undefined
          ) {
            processedRangeKeys.add(baseKey);
            fields.rangeFields.push({
              key: baseKey,
              label: formatLabel(baseKey),
              hasRange: true,
            });
            // console.log(`    Range field detected: ${baseKey}`);
          }
          continue;
        }

        // Meta fields (usually not for visualization)
        if (["sentence", "score", "last_event_time"].includes(key)) {
          fields.metaFields.push({ key, label: formatLabel(key) });
          // console.log(`Meta field: ${key}`);
          continue;
        }

        // Point value fields
        fields.pointFields.push({
          key,
          label: formatLabel(key),
          hasRange: false,
        });
        // console.log(`    Point field detected: ${key}`);
      }

      // console.log("  Detection complete:", fields);
      return fields;
    } catch (error) {
      console.error("  Field detection failed:", error);
      return null;
    }
  }

  // Debug function to log current configuration
  function logCurrentConfiguration() {
    // console.log("=== InkPulse Configuration Debug ===");
    // console.log("Current Dataset:", selectedDataset);
    // console.log("BarChart Axes:", {
      // x: barChartXAxis,
      // y: barChartYAxis,
    // });
    // console.log("LineChart Axes:", {
      // x: lineChartXAxis,
      // y: lineChartYAxis,
    // });
    // console.log("BarChart Attribute Config:", barChartAttributeConfig);
    // console.log("Available BarChart Fields:", availableBarChartFields);
    // console.log("LineChart Attribute Config:", lineChartAttributeConfig);
    // console.log("Available LineChart Fields:", availableLineChartFields);
    // console.log(
      // "Number of config fields:",
      // Object.keys(barChartAttributeConfig).length,
    // );
    // console.log("====================================");
  }

  // Auto-log when configuration changes
  let lastConfigLoggedDataset = null;
  $: if (barChartAttributeConfig && selectedDataset) {
    // The config object is reassigned during loading, so log once per dataset.
    if (Object.keys(barChartAttributeConfig).length > 0 && lastConfigLoggedDataset !== selectedDataset) {
      lastConfigLoggedDataset = selectedDataset;
      console.log("Configuration updated for dataset:", selectedDataset);
    }
  }

  // Detect LineChart fields when first session data is available
  let lineChartFieldsDetected = false;
  let lastDetectedDataset = null;

  // Reset detection flag when dataset changes
  $: if (selectedDataset !== lastDetectedDataset) {
    lineChartFieldsDetected = false;
    lastDetectedDataset = selectedDataset;
  }

  $: if (
    $clickSession?.chartData &&
    !lineChartFieldsDetected &&
    $clickSession.chartData.length > 0
  ) {
    // console.log("Detecting LineChart fields from first session data");
    const detectedLineFields = detectLineChartFields($clickSession.chartData);

    if (detectedLineFields) {
      const newLineConfig = buildLineChartConfigs(detectedLineFields);
      if (newLineConfig && Object.keys(newLineConfig).length > 0) {
        lineChartAttributeConfig = {
          ...lineChartAttributeConfig,
          ...newLineConfig,
        };

        availableLineChartFields = Object.keys(newLineConfig).map((key) => ({
          key,
          label: newLineConfig[key].label,
        }));

        // console.log(
          // "✨ LineChart config updated with",
          // Object.keys(newLineConfig).length,
          // "fields",
        // );
        lineChartFieldsDetected = true; // Only detect once
      }
    }
  }

  onMount(async () => {
    document.title = "Ink-Pulse";
    await openDB();
    const res = await fetch(`${base}/dataset_name.json`);
    const staticDatasets = await res.json();
    datasets = staticDatasets.map((name) => ({ name, source: "repo" }));
    const uploaded = await getAllZips();
    datasets = [
      ...datasets,
      ...uploaded
        .filter((u) => !datasets.find((d) => d.name === u.name))
        .map((u) => ({
          name: u.name.replace(/\.zip$/i, ""),
          source: "upload",
        })),
    ];

    const btn = document.getElementById("uploadBtn");
    const uploadInput = document.getElementById("uploadZip");
    if (!btn || !uploadInput) return;
    btn.onclick = () => uploadInput.click();

    uploadInput.addEventListener("change", async (e) => {
      const input = e.target;
      if (!(input instanceof HTMLInputElement)) return;
      const file = input.files?.[0];
      if (!file) return;

      const datasetName = file.name.replace(/\.zip$/i, "");
      if (!datasets.find((d) => d.name === datasetName)) {
        await addZip(file);
        const newDataset = { name: datasetName, source: "upload" };
        datasets = [...datasets, newDataset];
      }
      input.value = "";
    });

    const params = new URLSearchParams(window.location.search);
    const datasetParam = params.get("dataset");
    if (datasetParam && datasets.some((d) => d.name === datasetParam)) {
      selectedDataset = datasetParam;
    }
    CSVData = (await fetchCSVData()).filter(
      (item) => item.session_id && item.session_id.trim() !== "",
    );
    featureData = await fetchFeatureData(CSVData);

    // Stage 1: Detect available fields
    const detectedFields = await detectAvailableFields(selectedDataset);
    // console.log("Detected fields result:", detectedFields);

    // Stage 2: Build attribute configurations
    if (detectedFields) {
      const newConfig = buildAttributeConfigs(detectedFields);
      if (newConfig && Object.keys(newConfig).length > 0) {
        // Merge with existing config to preserve type
        barChartAttributeConfig = { ...barChartAttributeConfig, ...newConfig };

        // Update available fields list for dropdowns
        availableBarChartFields = Object.keys(newConfig).map((key) => ({
          key,
          label: newConfig[key].label,
        }));

        // Set default axis selections
        // X axis: first range field (prefer progress > time)
        const rangeFields = detectedFields.rangeFields.map((f) => f.key);
        const defaultXAxis = rangeFields.includes("progress")
          ? "progress"
          : rangeFields[0] || "progress";

        // Y axis: first point field (prefer semantic_change)
        const pointFields = detectedFields.pointFields.map((f) =>
          f.key === "residual_vector_norm" ? "semantic_change" : f.key,
        );
        const defaultYAxis = pointFields.includes("semantic_change")
          ? "semantic_change"
          : pointFields[0] || "semantic_change";

        barChartXAxis = defaultXAxis;
        barChartYAxis = defaultYAxis;

        // console.log(
          // "BarChart config updated with",
          // Object.keys(newConfig).length,
          // "fields",
        // );
        // console.log("Default axes set to:", {
          // x: defaultXAxis,
          // y: defaultYAxis,
        // });
      }
    }

    // Debug: Log initial configuration
    logCurrentConfiguration();

    // Stage 3: Detect LineChart fields (when first session data is available)
    // We'll do this via reactive statement after data loads

    // Refresh this dataset's baseline row every time it loads (the flag used to skip every
    // dataset after the first, so later datasets had no baseline to compare against).
    {
      const prefix = selectedDataset.slice(0, 2);
      const itemToSave = {
        id: `pattern_0`,
        name: `Others-${prefix}`,
        dataset: selectedDataset,
        pattern: [],
        metadata: {},
        featuredata: featureData,
      };
      searchPatternSet.update((current) => {
        const index = current.findIndex(
          (p) => p.id === "pattern_0" && p.dataset === selectedDataset,
        );

        if (index >= 0) {
          const copy = [...current];
          copy[index] = itemToSave;
          return copy;
        } else {
          return [...current, itemToSave];
        }
      });
      isLoadOverallData = true;
    }

    await fetchSessions();

    let useDB = false;
    let segmentData = [];
    try {
      const isLocalBrowser =
        browser &&
        (window.location.hostname === "localhost" ||
          window.location.hostname === "127.0.0.1");
      // console.log("Is local browser?", isLocalBrowser);
      if (isLocalBrowser) {
        const segmentDB = await fetch(
          `${base}/api/getSegment?dataset=${selectedDataset}`,
        );
        if (segmentDB.ok) {
          const json = await segmentDB.json();
          if (Array.isArray(json.segmentData) && json.segmentData.length > 0) {
            segmentData = json.segmentData;
            useDB = true;
          }
        }
      } else {
        const SQL = await initSqlJs({
          locateFile: (file) => `${base}/sql-wasm/${file}`,
        });

        const res = await fetch(
          `${base}/db/${selectedDataset}_segment_results.db`,
        );
        if (!res.ok) throw new Error("DB not found");
        const buf = await res.arrayBuffer();
        const db = new SQL.Database(new Uint8Array(buf));
        const result = db.exec("SELECT id, content FROM data");
        if (!result.length) throw new Error("DB empty");
        const { columns, values } = result[0];
        const idIdx = columns.indexOf("id");
        const contentIdx = columns.indexOf("content");

        segmentData = values.map((row) => {
          const idRaw = row[idIdx];
          const contentRaw = row[contentIdx];
          return {
            id: String(idRaw ?? "").replace(/\.json$/, ""),
            content: JSON.parse(String(contentRaw ?? "")),
          };
        });
        useDB = true;
      }

      console.log("Use DB:", useDB, "Segment data length:", segmentData.length);
    } catch (e) {
      // console.log("No .db file or .db file is empty.", e);
    }

    if (useDB) {
      const scoreMap = new Map(
        CSVData.map((row) => [row.session_id, row.judge_score]),
      );
      const initArray = segmentData.map((item) => {
        const sessionId = item.id;
        const content =
          typeof item.content === "string"
            ? JSON.parse(item.content)
            : item.content;

        return {
          sessionId,
          similarityData: content,
          totalSimilarityData: content,
          llmScore: scoreMap.get(sessionId) ?? null,
        };
      });

      initData.set(initArray);
      console.log("Use .db file to init data.");
    } else {
      for (let i = 0; i < selectedSession.length; i++) {
        const sessionId = selectedSession[i];
        const similarityData = await fetchSimilarityData(sessionId);
        const llmScore = await fetchLLMScore(sessionId, CSVData);
        initData.update((sessions) => {
          const newSession = {
            sessionId,
            similarityData,
            totalSimilarityData: similarityData,
            llmScore,
          };
          return [...sessions, newSession];
        });
      }
      console.log("Use .json file to init data.");
    }

    // async function debugData() {
    //   try {
    //     const wasmResponse = await fetch(`${base}/sql-wasm/sql-wasm.wasm`);
    //     const wasmBinary = await wasmResponse.arrayBuffer();
    //     const SQL = await initSqlJs({ wasmBinary });
    //     const dbResponse = await fetch(
    //       `${base}/db/${selectedDataset}_segment_results.db`,
    //     );
    //     const dbBuffer = await dbResponse.arrayBuffer();
    //     const db = new SQL.Database(new Uint8Array(dbBuffer));
    //     const stepStats = db.exec(`
    //       WITH RECURSIVE
    //             numbers(n) AS (
    //               SELECT 0
    //               UNION ALL
    //               SELECT n + 1 FROM numbers
    //               WHERE n < (SELECT MAX(json_array_length(content)) FROM data)
    //             ),
    //             idx AS (
    //               SELECT 0 as i
    //               UNION ALL
    //               SELECT i + 1 FROM idx WHERE i < 1
    //             )
    //             SELECT
    //               d.rowid as original_rowid,
    //               d.content as original_content,
    //               n.n as window_start,
    //               json_array(json_extract(d.content, '$[' || (n.n + 0) || ']'), json_extract(d.content, '$[' || (n.n + 1) || ']')) as window_content
    //             FROM data d
    //             JOIN numbers n
    //               ON n.n + 1 < json_array_length(d.content)
    //             WHERE json_array_length(d.content) >= 2
    //               AND json_extract(d.content, '$[' || (n.n + 0) || ']') IS NOT NULL AND json_extract(d.content, '$[' || (n.n + 1) || ']') IS NOT NULL
    //               AND (((
    //                   SELECT SUM(CASE WHEN JSON_EXTRACT(window_content, '$[' || k.i || '].source') = 'user'
    //                       THEN COALESCE(
    //                         CAST(JSON_EXTRACT(window_content, '$[' || k.i || '].end_progress') AS REAL),0
    //                       ) - COALESCE(
    //                         CAST(JSON_EXTRACT(window_content, '$[' || k.i || '].start_progress') AS REAL),0
    //                       ) ELSE 0 END)
    //                   FROM idx k
    //                   WHERE k.i BETWEEN 0 AND 1
    //                 )) > (((
    //                   SELECT SUM(CASE WHEN JSON_EXTRACT(window_content, '$[' || k.i || '].source') = 'api'
    //                       THEN COALESCE(
    //                         CAST(JSON_EXTRACT(window_content, '$[' || k.i || '].end_progress') AS REAL),0
    //                       ) - COALESCE(
    //                         CAST(JSON_EXTRACT(window_content, '$[' || k.i || '].start_progress') AS REAL),0
    //                       ) ELSE 0 END)
    //                   FROM idx k
    //                   WHERE k.i BETWEEN 0 AND 1
    //                 )) * 2.5) AND ((
    //                   SELECT SUM(CASE WHEN JSON_EXTRACT(window_content, '$[' || k.i || '].source') = 'api'
    //                       THEN COALESCE(
    //                         CAST(JSON_EXTRACT(window_content, '$[' || k.i || '].residual_vector_norm') AS REAL),0
    //                       ) ELSE 0 END)
    //                   FROM idx k
    //                   WHERE k.i BETWEEN 0 AND 1
    //                 )) > (((
    //                   SELECT SUM(CASE WHEN JSON_EXTRACT(window_content, '$[' || k.i || '].source') = 'user'
    //                       THEN COALESCE(
    //                         CAST(JSON_EXTRACT(window_content, '$[' || k.i || '].residual_vector_norm') AS REAL),0
    //                       ) ELSE 0 END)
    //                   FROM idx k
    //                   WHERE k.i BETWEEN 0 AND 1
    //                 )) * 1.5) AND JSON_EXTRACT(window_content, '$[0].source') = 'api' AND JSON_EXTRACT(window_content, '$[1].source') = 'user')
    //             ORDER BY original_rowid, window_start
    //       `)[0];

    //     const filteredWindows = stepStats.values.map((row) =>
    //       JSON.parse(String(row[3])),
    //     );

    //     console.log("Num:", filteredWindows.length);
    //     console.log(
    //       "Test:",
    //       filteredWindows.sort(() => Math.random() - 0.5).slice(0, 5),
    //     );
    //   } catch (error) {
    //     console.error(error);
    //   }
    // }
    // await debugData();
  });

  function handleChartZoom(event) {
    event.preventDefault();

    if (!$clickSession || !$clickSession.sessionId) return;

    const sessionId = $clickSession.sessionId;
    const currentTransform = zoomTransforms[sessionId] || d3.zoomIdentity;

    const scaleFactor = event.deltaY > 0 ? 0.9 : 1.1;
    const newK = Math.max(1, Math.min(5, currentTransform.k * scaleFactor));

    const rect = event.currentTarget.getBoundingClientRect();
    const mouseY = event.clientY - rect.top;

    const chartHeight = height - margin.top - margin.bottom;
    const centerY = mouseY - margin.top;

    const currentCenterY = (centerY - currentTransform.y) / currentTransform.k;
    const newTranslateY = centerY - currentCenterY * newK;

    const maxTranslateY = 0;
    const minTranslateY = -chartHeight * (newK - 1);
    const clampedY = Math.max(
      minTranslateY,
      Math.min(newTranslateY, maxTranslateY),
    );

    zoomTransforms[sessionId] = d3.zoomIdentity
      .translate(currentTransform.x, clampedY)
      .scale(newK);

    zoomTransforms = { ...zoomTransforms };
  }
  // Bar chart pan (drag) state
  let barDragState = null;

  function handleBarChartMouseDown(event) {
    if (selectionMode) return;
    if (!$clickSession || !$clickSession.sessionId) return;
    barDragState = {
      startX: event.clientX,
      initialTransform:
        zoomTransforms[$clickSession.sessionId] || d3.zoomIdentity,
    };
    event.preventDefault();
  }

  function handleBarChartMouseMove(event) {
    if (!barDragState) return;
    if (!$clickSession || !$clickSession.sessionId) return;

    const sessionId = $clickSession.sessionId;
    const dx = event.clientX - barDragState.startX;
    // a tiny move is still a click on a bar; panning re-renders the bars
    if (Math.abs(dx) < 3) return;
    const t = barDragState.initialTransform;

    // barChartY default width=300, margin.left=50, margin.right=10 → chartWidth=240
    const barChartAreaWidth = 240;
    const minX = -barChartAreaWidth * (t.k - 1);
    const newX = Math.max(minX, Math.min(0, t.x + dx));

    zoomTransforms[sessionId] = d3.zoomIdentity.translate(newX, t.y).scale(t.k);

    zoomTransforms = { ...zoomTransforms };
  }

  function handleBarChartMouseUp() {
    barDragState = null;
  }

  function generateColorGrey(index) {
    const colors = ["rgba(220, 220, 220, 0.5)", "rgba(240, 240, 240, 0.3)"];
    return colors[index % colors.length];
  }

  function adjustTime(currentText, chartData) {
    let wholeText = currentText;
    let textLength = wholeText.length;

    let newParagraph = [...wholeText.matchAll(/\n/g)].map(
      (match) => match.index,
    );
    let paragraphPercentages = newParagraph.map(
      (pos) => (pos / textLength) * 100,
    );
    let mergeParagraph = [0];
    for (let i = 0; i < paragraphPercentages.length; i++) {
      let previous = mergeParagraph[mergeParagraph.length - 1];
      let current = paragraphPercentages[i];
      if (current - previous <= 0.07) {
        mergeParagraph[mergeParagraph.length - 1] = current;
      } else {
        mergeParagraph.push(current);
      }
    }

    const getTimeFromPercentage = (percentage, chartData) => {
      let closest = chartData.reduce((prev, curr) =>
        Math.abs(curr.percentage - percentage) <
        Math.abs(prev.percentage - percentage)
          ? curr
          : prev,
      );

      return closest.time;
    };
    let newParagraphTime = mergeParagraph.map((percentage) => ({
      time: getTimeFromPercentage(percentage, chartData),
      pos: Math.round((percentage / 100) * textLength),
    }));

    return newParagraphTime;
  }

  const handleEventsSummary = (data, similarityData) => {
    const chartData = [];
    let firstTime = null;
    let index = 0;
    const totalTextLength = data.text;
    let currentCharCount = data.init_text.length;

    data.actions.forEach((event, idx) => {
      const { name, event_time, eventSource, text = "", count = 0 } = event;

      const textColor = sourceColorManager.getColor(eventSource);
      const eventTime = new Date(event_time);
      if (!firstTime) firstTime = eventTime;
      const relativeTime = (eventTime.getTime() - firstTime.getTime()) / 60000;

      let percentage;
      if (name === "text-insert") {
        const insertChars = [...text];
        insertChars.forEach(() => {
          currentCharCount++;
          percentage = (currentCharCount / totalTextLength) * 100;
          chartData.push({
            time: relativeTime,
            percentage,
            eventSource,
            color: textColor,
            isSuggestionOpen: false,
            isSuggestionAccept: false,
            index: index++,
          });
        });
      } else if (name === "text-delete") {
        const deleteCount = text.length || count;
        currentCharCount -= deleteCount;
        percentage = (currentCharCount / totalTextLength) * 100;
        chartData.push({
          time: relativeTime,
          percentage,
          eventSource,
          color: textColor,
          isSuggestionOpen: false,
          isSuggestionAccept: false,
          index: index++,
        });
      } else {
        percentage = (currentCharCount / totalTextLength) * 100;
        let isSuggestionAccept = false;
        if (name === "suggestion-open" && data.actions[idx + 1]) {
          const nextEvent = data.actions[idx + 1];
          if (
            nextEvent.eventSource === "api" &&
            nextEvent.name === "text-insert"
          ) {
            isSuggestionAccept = true;
          }
        }

        chartData.push({
          time: relativeTime,
          percentage,
          eventSource,
          color: textColor,
          isSuggestionOpen: name === "suggestion-open",
          isSuggestionAccept,
          index: index++,
        });
      }
    });
    return chartData;
  };

  const handleEvents = (data) => {
    const initText = data.init_text;
    let currentCharArray = initText.split("");
    let currentColor = new Array(currentCharArray.length).fill(
      sourceColorManager.getColor("api"),
    );
    let chartData = [];
    let paragraphColor = [];
    let firstTime = null;
    let indexOfAct = 0;
    const totalTextLength = data.text;
    let totalInsertions = 0;
    let totalDeletions = 0;
    let totalSuggestions = 0;
    let totalProcessedCharacters = totalTextLength;
    const sortedEvents = [...data.actions].sort((a, b) => a.id - b.id);

    let combinedText = [...initText].map((ch) => ({
      text: ch,
      textColor: sourceColorManager.getColor("api"),
    }));
    sortedEvents.forEach((event, idx) => {
      const {
        name,
        text = "",
        eventSource,
        event_time,
        count = 0,
        pos = 0,
      } = event;
      const textColor = sourceColorManager.getColor(eventSource);
      const eventTime = new Date(event_time);

      if (firstTime === null) {
        firstTime = eventTime;
        paragraphTime = [{ time: 0, pos: 0 }];
      }

      const relativeTime = (eventTime.getTime() - firstTime.getTime()) / 60000;
      if (name === "text-insert") {
        const insertChars = [...text];
        const insertPos = Math.min(pos, currentCharArray.length);
        if (eventSource === "api") {
          insertChars.forEach((ch, i) => {
            currentCharArray.splice(insertPos + i, 0, ch);
            currentColor.splice(insertPos + i, 0, textColor);
            combinedText.splice(insertPos + i, 0, { text: ch, textColor });
            const percentage =
              (currentCharArray.length / totalTextLength) * 100;
            chartData.push({
              time: relativeTime,
              percentage,
              eventSource,
              color: textColor,
              currentText: currentCharArray.join(""),
              currentColor: [...currentColor],
              opacity: 1,
              isSuggestionOpen: false,
              isSuggestionAccept: false,
              index: indexOfAct++,
              actionIdx: idx, // which log action this frame belongs to (playback shows one action as one step)
            });
          });
          totalInsertions += insertChars.length;
        } else {
          // For user input, add character by character (original behavior)
          insertChars.forEach((ch, i) => {
            currentCharArray.splice(insertPos + i, 0, ch);
            currentColor.splice(insertPos + i, 0, textColor);
            combinedText.splice(insertPos + i, 0, { text: ch, textColor });

            const percentage =
              (currentCharArray.length / totalTextLength) * 100;

            chartData.push({
              time: relativeTime,
              percentage,
              eventSource,
              color: textColor,
              currentText: currentCharArray.join(""),
              currentColor: [...currentColor],
              opacity: 1,
              isSuggestionOpen: name === "suggestion-open",
              isSuggestionAccept: false,
              index: indexOfAct++,
              actionIdx: idx, // which log action this frame belongs to (playback shows one action as one step)
            });

            totalInsertions++;
          });
        }
      }

      if (name === "text-delete") {
        const deleteCount = text.length || count;
        currentCharArray.splice(pos, deleteCount);
        currentColor.splice(pos, deleteCount);
        combinedText.splice(pos, deleteCount);
        totalDeletions++;
        totalProcessedCharacters -= deleteCount;
      }

      let isSuggestionAccept = false;
      if (name === "suggestion-open" && sortedEvents[idx + 1]) {
        const nextEvent = sortedEvents[idx + 1];
        if (
          nextEvent.eventSource === "api" &&
          nextEvent.name === "text-insert"
        ) {
          isSuggestionAccept = true;
        }
      }

      const percentage = (currentCharArray.length / totalTextLength) * 100;

      chartData.push({
        time: relativeTime,
        percentage,
        eventSource,
        color: textColor,
        currentText: currentCharArray.join(""),
        currentColor: [...currentColor],
        opacity: 1,
        isSuggestionOpen: name === "suggestion-open",
        isSuggestionAccept,
        index: indexOfAct++,
        actionIdx: idx, // which log action this frame belongs to (playback shows one action as one step)
      });
    });

    paragraphTime = adjustTime(currentCharArray.join(""), chartData);
    for (let i = 0; i < paragraphTime.length - 1; i++) {
      const { time: startTime } = paragraphTime[i];
      const { time: endTime } = paragraphTime[i + 1];
      const color = generateColorGrey(i);
      paragraphColor.push({
        type: "box",
        xMin: startTime,
        xMax: endTime,
        yMin: -5,
        yMax: 100,
        backgroundColor: color,
        borderWidth: 0,
        zIndex: -10,
        drawTime: "beforeDatasetsDraw",
        value: i + 1,
      });
    }

    if (
      combinedText.length &&
      combinedText[combinedText.length - 1].text === "\n"
    ) {
      combinedText.pop();
      currentCharArray.pop();
      currentColor.pop();
      chartData.pop();
      totalProcessedCharacters--;
      totalInsertions--;
    }

    totalSuggestions = chartData.filter((d) => d.isSuggestionOpen).length;

    let i = 0; // code about making $text$ grey
    while (i < combinedText.length) {
      if (combinedText[i].text === "$") {
        let start = i;
        let end = -1;

        for (let j = i + 1; j < combinedText.length; j++) {
          if (combinedText[j].text === "$") {
            end = j;
            break;
          }
        }

        if (end !== -1 && end > start) {
          for (let k = start; k <= end; k++) {
            combinedText[k].textColor = "#cccccc";
          }
          i = end + 1;
        } else {
          i++;
        }
      } else {
        i++;
      }
    }

    // A compact copy of the log, so a clicked bar can be highlighted from the characters its own actions
    // wrote (by position in the document), not from a length range that assumes typing at the end.
    const initMs = new Date(data.init_time ?? NaN).getTime();
    const eventLog = sortedEvents.map((e) => ({
      n: e.name,
      s: e.eventSource,
      p: e.pos ?? 0,
      t: e.text ?? "",
      c: e.count ?? 0,
      sec: Number.isFinite(initMs)
        ? Math.round((new Date(e.event_time).getTime() - initMs) / 1000)
        : null,
    }));

    return {
      chartData,
      eventLog,
      initLen: initText.length,
      textElements: combinedText,
      paragraphColor,
      summaryData: {
        totalProcessedCharacters,
        totalInsertions,
        totalDeletions,
        totalSuggestions,
      },
    };
  };

  function handlePointSelected(e, sessionId) {
    const d = e.detail;
    clickSession.update((currentSession) => {
      if (currentSession.sessionId !== sessionId) return currentSession;
      const textElements = d.currentText.split("").map((char, index) => ({
        text: char,
        textColor: d.currentColor?.[index] ?? "#000",
      }));
      const chartData = currentSession.chartData.map((point) => ({
        ...point,
        opacity: point.index > d.index ? 0.01 : 1,
      }));
      const similarityData = currentSession.totalSimilarityData;
      const endIndex = similarityData.findIndex(
        (item) => d.percentage < item.end_progress * 100,
      );
      const selectedData =
        endIndex === -1 ? similarityData : similarityData.slice(0, endIndex);

      return {
        ...currentSession,
        textElements,
        currentTime: d.time,
        chartData,
        similarityData: selectedData,
      };
    });
    let idx = findIndexFromTime(get(clickSession)?.chartData, d.time);
    applyPlaybackFrame(sessionId, idx);
    if (isPlaying) schedulePlayback(sessionId, idx);
  }

  // Jump to the moment the clicked bar (segment) was finished
  function handleBarSelected(e, sessionId) {
    const session = get(clickSession);
    if (!session || session.sessionId !== sessionId) return;
    if (!session.chartData?.length) return;
    const targetTime =
      e.detail.end_time / 60 - (session.segmentTimeOffset || 0);
    // last frame at or before the bar's end (frames share whole seconds)
    const idx = Math.max(
      session.chartData.findLastIndex((p) => p.time <= targetTime + 1e-6),
      0,
    );
    playbackIndex = idx;
    applyPlaybackFrame(sessionId, idx, e.detail);
    if (isPlaying) schedulePlayback(sessionId, idx);
  }

  // Double-clicking a bar removes the highlight; the text stays at the same moment.
  function handleBarCleared(sessionId) {
    if (get(clickSession)?.sessionId !== sessionId) return;
    if (windowFocus) {
      windowFocus = null;
      windowFocusToken++;
      sharedSelection = null;
      lastSharedSelection = null;
    }
    applyPlaybackFrame(sessionId, playbackIndex);
  }

  // Playback control functions
  function clearPlaybackTimer() {
    if (playbackTimer) {
      clearTimeout(playbackTimer);
      playbackTimer = null;
    }
  }

  function findIndexFromTime(data, time) {
    if (!data || !data.length) return 0;
    const idx = data.findIndex((d) => d.time >= time - 1e-6);
    return idx === -1 ? data.length - 1 : idx;
  }

  // Which log action wrote each character of the document at this frame (-1 for the initial text).
  function charOriginsAtFrame(session, point) {
    const log = session.eventLog;
    const data = session.chartData || [];
    if (!log || point.actionIdx === undefined) return null;
    // an insertion has one frame per character, so a frame in the middle of one only has its first k characters
    let k = 0;
    for (let j = point.index; j >= 0 && data[j]?.actionIdx === point.actionIdx; j--) k++;
    const origin = new Array(session.initLen || 0).fill(-1);
    for (let i = 0; i <= point.actionIdx && i < log.length; i++) {
      const e = log[i];
      if (e.n === "text-insert") {
        let chars = [...e.t];
        if (i === point.actionIdx) chars = chars.slice(0, k);
        origin.splice(Math.min(e.p, origin.length), 0, ...chars.map(() => i));
      } else if (e.n === "text-delete") {
        origin.splice(e.p, e.t.length || e.c);
      }
    }
    return origin;
  }

  // The insertion actions that belong to a bar: same writer, inside the bar's time span (whole seconds).
  function blockInsertActions(session, block) {
    const lo = Math.round(block.start_time);
    const hi = Math.round(block.end_time);
    const set = new Set();
    session.eventLog.forEach((e, i) => {
      if (
        e.n === "text-insert" &&
        e.sec != null &&
        e.sec >= lo &&
        e.sec <= hi &&
        (!block.source || e.s === block.source)
      ) {
        set.add(i);
      }
    });
    return set;
  }

  function applyPlaybackFrame(sessionId, index, selectedBlock = null) {
    clickSession.update((session) => {
      if (!session || session.sessionId !== sessionId) return session;
      const data = session.chartData || [];
      const point = data[index];
      if (!point) return session;
      // Block progress uses the same final document length as frame percentage.
      // Recover it from the frame for sessions cached before totalTextLength existed.
      const totalTextLength = session.totalTextLength ??
        (point.percentage > 0
          ? (point.currentText || "").length * 100 / point.percentage
          : 0);
      const highlightStart = selectedBlock
        ? Math.round(selectedBlock.start_progress * totalTextLength)
        : 0;
      const highlightEnd = selectedBlock
        ? Math.round(selectedBlock.end_progress * totalTextLength)
        : 0;
      // Highlight the characters the bar itself wrote, wherever they sit in the document. Without the log
      // (a session restored from a saved pattern) fall back to the bar's length range.
      const origins =
        selectedBlock && session.eventLog ? charOriginsAtFrame(session, point) : null;
      // A clicked bar is one block; a matched window carries several, each with its own writer.
      const selectedBlocks = selectedBlock?.blocks?.length
        ? selectedBlock.blocks
        : selectedBlock
          ? [selectedBlock]
          : [];
      const writerOfAction = new Map();
      if (origins) {
        for (const block of selectedBlocks) {
          for (const action of blockInsertActions(session, block)) {
            writerOfAction.set(action, block.source ?? session.eventLog[action]?.s);
          }
        }
      }
      const fallbackWriter = selectedBlocks.at(-1)?.source;
      const textElements = (point.currentText || "")
        .split("")
        .map((char, i) => {
          const highlighted = origins
            ? writerOfAction.has(origins[i])
            : i >= highlightStart && i < highlightEnd;
          return {
            text: char,
            textColor: point.currentColor?.[i] ?? "#000",
            highlighted,
            // tint of the writer (light green for human, light orange for AI, or the custom colours)
            highlightColor: !selectedBlock
              ? null
              : sourceColorManager.getColor(origins ? writerOfAction.get(origins[i]) : fallbackWriter),
          };
        });
      const chartData = data.map((p) => ({
        ...p,
        opacity: p.index > point.index ? 0.01 : 1,
      }));
      const similarityData = session.totalSimilarityData || [];
      const endIndex = similarityData.findIndex(
        (item) => point.percentage < item.end_progress * 100,
      );
      const selectedData =
        endIndex === -1 ? similarityData : similarityData.slice(0, endIndex);

      return {
        ...session,
        textElements,
        currentTime: point.time,
        chartData,
        similarityData: selectedData,
      };
    });
  }

  function schedulePlayback(sessionId, startIndex) {
    clearPlaybackTimer();
    const session = get(clickSession);
    if (!session || session.sessionId !== sessionId) {
      isPlaying = false;
      return;
    }
    const data = session.chartData || [];

    // If at or past the last frame, stop playing
    if (!isPlaying || !data.length || startIndex >= data.length - 1) {
      isPlaying = false;
      // Make sure we're at the last frame
      if (data.length > 0 && startIndex < data.length) {
        applyPlaybackFrame(sessionId, data.length - 1);
      }
      return;
    }

    const current = data[startIndex];
    // One log action is one playback step: a multi-character insertion (an AI suggestion, a pasted
    // text, a chat message) appears all at once instead of being typed character by character.
    let nextIndex = startIndex + 1;
    while (
      nextIndex < data.length - 1 &&
      data[nextIndex].actionIdx !== undefined &&
      data[nextIndex + 1].actionIdx === data[nextIndex].actionIdx
    ) nextIndex++;
    const next = data[nextIndex];
    const deltaMinutes = Math.max(
      (next.time || 0) - (current.time || 0),
      (1 / 60) * 0.01,
    ); // Minimum 10ms to avoid too fast playback
    const delay = deltaMinutes * TIME_PER_MIN_MS;

    playbackTimer = setTimeout(() => {
      if (!isPlaying) return;
      const latest = get(clickSession);
      if (!latest || latest.sessionId !== sessionId) {
        isPlaying = false;
        return;
      }
      playbackIndex = Math.min(nextIndex, data.length - 1);
      applyPlaybackFrame(sessionId, playbackIndex);
      schedulePlayback(sessionId, playbackIndex);
    }, delay);
  }

  function togglePlayback() {
    const session = get(clickSession);
    if (!session || !session.chartData?.length) return;
    if (isPlaying) {
      isPlaying = false;
      clearPlaybackTimer();
      return;
    }
    // Continue from current position, but restart from 0 if at the end
    const currentTime = session.currentTime || 0;
    const maxTime = session.time100 || 0;
    const data = session.chartData;
    const lastDataTime = data[data.length - 1]?.time || maxTime;

    const isAtEnd =
      currentTime >= maxTime - 0.05 || currentTime >= lastDataTime - 0.01;

    const start = isAtEnd
      ? 0
      : findIndexFromTime(session.chartData, currentTime);
    playbackIndex = start;
    applyPlaybackFrame(session.sessionId, start);
    isPlaying = true;
    schedulePlayback(session.sessionId, start);
  }

  function handleScrub(event) {
    const session = get(clickSession);
    if (!session || !session.chartData?.length) return;
    const maxTime = session.time100 || 0;
    const targetTime = Math.min(
      Math.max(Number(event.target.value) || 0, 0),
      maxTime,
    );
    const idx = findIndexFromTime(session.chartData, targetTime);
    playbackIndex = idx;
    applyPlaybackFrame(session.sessionId, idx);
    if (isPlaying) schedulePlayback(session.sessionId, idx);
  }

  function togglePlaybackSpeed() {
    const currentIndex = SPEED_OPTIONS.indexOf(playbackSpeed);
    const nextIndex = (currentIndex + 1) % SPEED_OPTIONS.length;
    playbackSpeed = SPEED_OPTIONS[nextIndex];
    // If playing, restart playback with new speed
    if (isPlaying) {
      const session = get(clickSession);
      if (session) {
        schedulePlayback(session.sessionId, playbackIndex);
      }
    }
  }

  function resetRefine({ abortApply = true } = {}) {
    refineRequest?.abort();
    if (abortApply) {
      refineApply?.abort();
      refineApply = null;
    }
    refineRequest = refinePreview = null;
    refineText = "";
    refineMessage = "";
    refineError = "";
  }

  function handlePatternClick(event) {
    const { pattern } = event.detail;
    resetRefine();
    selectedPatternForDetail = pattern;
    activePatternId = pattern.id;
    currentView = "pattern-detail";
  }

  function handlePatternContextMenu(event) {
    const { pattern } = event.detail;
    // console.log("Right clicked on pattern from table:", pattern.name);
  }

  $: showPatternColumn = $searchPatternSet && $searchPatternSet.length > 0;
  let maxVisible = 8;
  function handleShowMorePatterns() {
    maxVisible = $searchPatternSet.length;
    // console.log(`Total patterns: ${$searchPatternSet.length}`);
  }

  function handleBackFromDetail(_event = null, { abortApply = true } = {}) {
    resetRefine({ abortApply });
    currentView = "landing";
    selectedPatternForDetail = null;
    activePatternId = null;
  }

  function matchesRefine(context, pattern, dataset, text, token, number, view) {
    return context && view === "pattern-detail" && context.number === number && context.token === token &&
      context.dataset === dataset && context.id === pattern?.id && context.text === text &&
      context.originalJSON === JSON.stringify(pattern?.searchSpec?.spec);
  }

  function discardStaleRefine(pattern, dataset, text, token, number, view) {
    if (!refinePreview || matchesRefine(refinePreview.context, pattern, dataset, text, token, number, view)) return;
    refinePreview = null;
    refineError = "";
  }

  const isCurrentRefine = (context, request) => !request.signal.aborted && matchesRefine(context,
    selectedPatternForDetail, selectedDataset, refineText, catalogToken, refineNumber, currentView);

  function bindRefineSpec(spec, catalog, blocks) {
    validateRefineSpec(spec, catalog, blocks.length);
    const bound = bindAnchors(spec, blocks);
    if (!bound.ok) throw new Error(`Anchor binding failed: ${bound.errors.join("; ")}`);
    return bound.spec;
  }

  function formatCompatibilityError(problems) {
    return `Incompatible specification: ${problems.map(({ feature_id, reason }) => `${feature_id}: ${reason}`).join("; ")}`;
  }

  async function handleRefine() {
    const saved = selectedPatternForDetail, userInput = refineText.trim();
    if (!catalogToken || saved?.searchSpec?.mode !== "spec" || !userInput || refineRequest || refineApply) return;
    const context = { number: ++refineNumber, id: saved.id, dataset: selectedDataset, text: refineText,
      originalJSON: JSON.stringify(saved.searchSpec.spec), token: catalogToken, catalog: structuredClone(featureCatalog) };
    const { catalog } = context;
    const request = refineRequest = new AbortController();
    refinePreview = null;
    refineError = refineMessage = "";
    try {
      const rawOriginal = JSON.parse(context.originalJSON);
      const compat = specCompatibility(rawOriginal, catalog, {
        segmentation: saved.reproducibility?.segmentation ?? saved.artifact?.segmentation,
        currentSegmentation: DEFAULT_SEGMENTATION,
      });
      if (!compat.ok) {
        refineError = formatCompatibilityError(compat.problems);
        return;
      }
      const detail = saved.searchDetail;
      if (saved.dataset !== context.dataset) {
        throw new Error(`This pattern belongs to dataset "${saved.dataset}". Use "Reuse in search" to run it on "${context.dataset}" first.`);
      }
      if (!detail?.sessionId || !detail.data?.length) {
        throw new Error("The saved reference is not available in this dataset.");
      }
      const { blocks } = convertChartBlocksToCatalogBlocks(detail.data);
      const { spec: original } = dropConstraintOnlyAttributes(rawOriginal, catalog);
      validateRefineSpec(original, catalog, blocks.length);
      const llmRequest = buildRefineInput(original, catalog, userInput);
      const key = loadApiKey(), provider = loadProvider();
      const send = (prompt, payload) => sendChat(prompt, payload, key, request.signal, provider);
      const response = await send(REFINE_SYSTEM_PROMPT, llmRequest);
      if (!isCurrentRefine(context, request)) return;
      const revised = await refineWithRepair({ response, original, catalog, blocks, send });
      if (!isCurrentRefine(context, request)) return;
      if (revised.error && revised.llmResponse) throw new Error(revised.error);
      if (revised.error) { refineError = revised.error; return; }
      if (!revised.spec) { refineMessage = revised.unresolved.replace(/^unrepresentable:\s*/i, ""); return; }
      const spec = bindRefineSpec(revised.spec, catalog, convertChartBlocksToCatalogBlocks(selectedPatternForDetail.searchDetail.data).blocks);
      console.log("Refine output (copy this):\n" + JSON.stringify({
        request: userInput,
        rawModelResponse: revised.llmResponse,
        changes: describeSpecChanges(original, spec, catalog),
        finalSpec: { span: spec.span, constraints: spec.constraints, attributes: spec.attributes, unresolved: spec.unresolved },
      }, null, 2));
      refinePreview = { context, spec, lines: describeSpecChanges(original, spec, catalog),
        userInput, llmRequest, llmResponse: revised.llmResponse };
    } catch (error) {
      if (isCurrentRefine(context, request)) refineError = `Could not refine pattern: ${error.message}`;
    } finally {
      if (refineRequest === request) refineRequest = null;
    }
  }

  async function handleApplyRefine() {
    const preview = refinePreview, saved = selectedPatternForDetail;
    if (!preview?.lines.length || refineRequest || refineApply) return;
    const { context, userInput, llmRequest, llmResponse } = preview;
    const { token, dataset, catalog } = context;
    const request = refineApply = new AbortController();
    if (!isCurrentRefine(context, request)) { refineApply = null; return; }
    refineError = "";
    try {
      const selection = structuredClone(saved.searchDetail), { sessionId } = selection;
      const referenceDataset = referenceDatasetOf(saved);
      if (referenceDataset !== selectedDataset) {
        refineError = `The selected region of this pattern comes from dataset "${referenceDataset}". Switch to that dataset to change and search with it, or use Reuse in search here.`;
        return;
      }
      const { blocks } = convertChartBlocksToCatalogBlocks(selection.data);
      const spec = bindRefineSpec(preview.spec, catalog, blocks);
      const compat = specCompatibility(spec, catalog, {
        segmentation: saved.reproducibility?.segmentation ?? saved.artifact?.segmentation,
        currentSegmentation: DEFAULT_SEGMENTATION,
      });
      if (!compat.ok) {
        refineError = formatCompatibilityError(compat.problems);
        return;
      }
      const table = specSegmentTable;
      if (spec.span.min_blocks !== spec.span.max_blocks && table?.token === token &&
          table.dataset === dataset && table.csv === CSVData) {
        const { windows, maxBlockCopies } = estimateSpecSearchCost(table.allSessionBlocks.map((blocks) => blocks.length), spec.span);
        if (windows > 200_000 || maxBlockCopies > 2_000_000) { refineError = tooManyWindows; return; }
      }

      // The detail panel can be opened without a current session, or from another session.
      let session = $clickSession?.sessionId === sessionId ? $clickSession : $storeSessionData.get(sessionId);
      if (!session) {
        await fetchData(sessionId, false);
        if (!isCurrentRefine(context, request) || refinePreview !== preview) return;
        session = $storeSessionData.get(sessionId);
      }
      if (!session) throw new Error("Could not restore the saved reference session.");

      selectedPatterns = {};
      clickSession.set(session);
      if (!session.similarityData || Object.keys(barChartAttributeConfig).length === 0) {
        loadedMap = { ...loadedMap, [sessionId]: true };
      }
      sharedSelection = null;
      showMulti = true;
      selectionMode = true;
      showPatternSearch = true;
      handleBackFromDetail(null, { abortApply: false });
      // Mount the session charts first; the line chart clears its brush when it mounts.
      await tick();
      if (request.signal.aborted || token !== catalogToken || dataset !== selectedDataset || context.number !== refineNumber) return;

      selection.count = blocks.length;
      selectedPatterns = { [sessionId]: selection };
      currentResults = selection.data;
      lastSession = session;
      showResultCount.set(15);
      specInterpretation = {
        reference: selection.data,
        catalogToken: token,
        draft: spec,
        pendingIds: [],
        userInput,
        originalUserInput: saved.searchSpec.userInput || "",
        llmRequest,
        llmResponse,
        systemPromptHash: hashPrompt(REFINE_SYSTEM_PROMPT),
      };
      await searchPattern(sessionId);
    } catch (error) {
      if (isCurrentRefine(context, request)) {
        refineError = `Could not refine pattern: ${error.message}`;
      } else if (!request.signal.aborted && token === catalogToken && dataset === selectedDataset && context.number === refineNumber) {
        console.error("Apply refine failed", error);
        alert(`Could not refine pattern: ${error.message}`);
      }
    } finally {
      if (refineApply === request) refineApply = null;
    }
  }

  let pendingReuseSelection = null;
  let lastFetchError = "";
  function applyPendingReuseSelection() {
    if (!pendingReuseSelection || $clickSession?.sessionId !== pendingReuseSelection.sessionId) return;
    // Kept (not cleared) so a later attempt can re-apply once the bars exist; a new object
    // each time re-triggers the chart. Cleared when the user makes their own selection.
    sharedSelection = { ...pendingReuseSelection };
  }

  // Re-run a saved typed pattern in the search panel without calling the LLM. The saved
  // reference, description and specification are restored; the user then presses Search.
  // For another dataset the specification is first checked against that dataset's blocks.
  // Saved feedback-updated weights waiting for the next search of the re-used reference.
  let pendingReuseWeights = null;

  // Dataset a pattern's selected region comes from (older patterns: the dataset of the saved sessions).
  const referenceDatasetOf = (saved) =>
    saved?.searchDetail?.referenceDataset ?? saved?.referenceDataset ?? saved?.dataset;

  async function handleReusePattern(saved) {
    if (!saved) return;
    if (!catalogToken) {
      alert("Feature catalog is still loading; please try again.");
      return;
    }
    try {
      let sampleBlocks = null;
      // The selected region and the saved sessions can come from different datasets (a pattern saved
      // elsewhere, re-used here, then saved again). Older patterns have one dataset for both.
      const referenceDataset = referenceDatasetOf(saved);
      const sameDataset = referenceDataset === selectedDataset; // can the reference session be opened here?
      const resultsHere = saved.dataset === selectedDataset; // do saved result ids and history apply here?
      let sessionId = saved.searchDetail?.sessionId;
      if (!sameDataset) {
        // Sample blocks from a few sessions of the target dataset to verify required features.
        const probeIds = (CSVData ?? []).slice(0, 5).map((row) => row.session_id).filter(Boolean);
        sampleBlocks = [];
        for (const id of probeIds) {
          const blocks = await fetchSimilarityData(id);
          if (Array.isArray(blocks)) sampleBlocks.push(...blocks);
        }
        if (!sampleBlocks.length) {
          alert(`Cannot reuse "${saved.name}": no block data could be read from ${selectedDataset}.`);
          return;
        }
      }
      const check = checkSpecCompatibility(saved, { sampleBlocks, catalog: featureCatalog });
      if (!check.ok) {
        alert(`Pattern "${saved.name}" (from ${saved.dataset}) cannot be used on ${selectedDataset}:\n\n- ${check.errors.join("\n- ")}`);
        return;
      }
      if (check.warnings.length && !confirm(`Pattern "${saved.name}" differs from this dataset:\n\n- ${check.warnings.join("\n- ")}\n\nUse it anyway?`)) return;

      const selection = structuredClone(saved.searchDetail);
      // Remember where the region comes from, so a pattern saved from this search records it too.
      selection.referenceDataset = referenceDataset;
      const spec = structuredClone(saved.searchSpec.spec);
      // The chart panel needs a current session; foreign references have none here.
      // Try the reference session first (same dataset), then fall back to other sessions.
      let session = null;
      let contextId = null;
      if (!sameDataset && Array.isArray(selection.wholeData) && selection.wholeData.length) {
        // Another dataset: show the saved reference session itself (its blocks and line chart
        // were saved with the pattern), not an arbitrary session of this dataset. It is not
        // added to the session store, so it never appears among this dataset's sessions.
        const lineData = Array.isArray(selection.chartData) ? selection.chartData : [];
        const endTime = Number(lineData[lineData.length - 1]?.time);
        const time100 = Number.isFinite(endTime) ? endTime : 1;
        // Saved `wholeData` is the bar chart's processed form (progress in %, time in minutes);
        // the chart consumes raw blocks (progress 0-1, time in seconds), so convert back.
        const rawBlocks = selection.wholeData.map((d) =>
          "start_progress" in d
            ? d
            : {
                start_progress: d.startProgress / 100,
                end_progress: d.endProgress / 100,
                start_time: d.startTime * 60,
                end_time: d.endTime * 60,
                residual_vector_norm: d.residual_vector_norm,
                source: d.source,
              },
        );
        session = {
          sessionId,
          time100,
          currentTime: time100,
          segmentTimeOffset: 0,
          chartData: lineData,
          textElements: [],
          similarityData: rawBlocks,
          totalSimilarityData: rawBlocks,
          savedFromDataset: referenceDataset,
        };
        contextId = sessionId;
      } else {
        const candidates = [
          ...(sameDataset ? [sessionId] : []),
          ...(CSVData ?? []).slice(0, 3).map((row) => row.session_id),
        ].filter(Boolean);
        if (!candidates.length) throw new Error(`No sessions are loaded for dataset "${selectedDataset}".`);
        for (const id of candidates) {
          session = $clickSession?.sessionId === id ? $clickSession : get(storeSessionData).get(id);
          if (!session) {
            lastFetchError = "";
            await fetchData(id, false);
            session = get(storeSessionData).get(id);
          }
          if (session) { contextId = id; break; }
        }
        if (!session) {
          throw new Error(`Could not load a session to anchor the search panel (tried ${candidates.join(", ")}). ${lastFetchError}`);
        }
      }

      selectedPatterns = {};
      clickSession.set(session);
      sharedSelection = null;
      pendingReuseSelection = null;
      showMulti = true;
      selectionMode = true;
      showPatternSearch = true;
      // The session view stays on its skeleton until a chart reports it has loaded. If the charts
      // for this session are already mounted they never report again, so do not wait for them.
      const anchorId = session.sessionId;
      if (!session.similarityData || Object.keys(barChartAttributeConfig).length === 0 || chartRefs[anchorId + "-barChart"]) {
        loadedMap = { ...loadedMap, [anchorId]: true };
      }
      setTimeout(() => {
        if (!loadedMap[anchorId]) loadedMap = { ...loadedMap, [anchorId]: true };
      }, 2500);
      // Same dataset: go back to the session view. Another dataset: stay on the saved
      // pattern, since the search panel alone answers whether the pattern exists there.
      if (currentView === "pattern-detail" && sameDataset) handleBackFromDetail();
      await tick();

      selection.count = selection.data.length;
      selectedPatterns = { [sessionId]: selection };
      currentResults = selection.data;
      lastSession = session;
      // Re-highlight the saved region in the session chart (same dataset only: a foreign
      // reference does not exist in the anchor session). The source is not "barChart_y",
      // so the chart highlights without emitting a new selection that would reset the panel.
      const progress = selection.range?.progress;
      const time = selection.selectedTimeRange;
      // Applied once the chart has rendered its bars (see applyPendingReuseSelection).
      pendingReuseSelection = contextId === sessionId && progress ? {
        xMin: progress.min,
        xMax: progress.max,
        xField: "progress",
        yField: "semantic_change",
        selectionSource: "reuse",
        progressMin: progress.min,
        progressMax: progress.max,
        timeMin: time?.min ?? null,
        timeMax: time?.max ?? null,
        sessionId,
      } : null;
      const savedExcluded = saved.reproducibility?.excludedSegmentIds ??
        saved.reproducibility?.excludedExamples ??
        saved.artifact?.excludedExamples ??
        [];
      const savedWeights = saved.reproducibility?.rankingWeights ??
        (Array.isArray(saved.artifact?.weights) ? saved.artifact.weights : null);
      specInterpretation = {
        reference: selection.data,
        catalogToken,
        draft: spec,
        pendingIds: [],
        userInput: saved.searchSpec.userInput || "",
        llmRequest: saved.searchSpec.llmRequest,
        llmResponse: saved.searchSpec.llmResponse,
        systemPromptHash: saved.searchSpec.systemPromptHash,
        // Segment ids are `<session>_<window start>`, so they only carry over within a dataset.
        excludedSegmentIds: resultsHere ? savedExcluded : [],
      };
      const { attributes: reuseAttrs, weights: reuseDefaultWeights } = specWeights(spec, featureCatalog, selection.data.length);
      if (Array.isArray(savedWeights) && savedWeights.length === reuseDefaultWeights.length) {
        specWeightState = {
          reference: selection.data,
          attributeIdsSig: attributeIdsSignature(spec.attributes),
          prioritiesSig: prioritySignature(spec.attributes),
          attributes: reuseAttrs,
          weights: [...savedWeights],
          locked: reuseDefaultWeights.map(() => false),
          history: [],
          isFeedbackActive: !weightsEqual(savedWeights, reuseDefaultWeights),
        };
      } else {
        specWeightState = null;
      }
      pendingReuseWeights = savedWeights
        ? {
            reference: selection.data,
            prioritySig: prioritySignature(spec.attributes),
            weights: savedWeights,
            // Replay is only meaningful where segment ids mean the same thing.
            history: resultsHere ? saved.reproducibility?.rankingHistory ?? null : null,
          }
        : null;
      // The chart may already be mounted (no chartLoaded event) or still rendering.
      await tick();
      for (const delay of [150, 400, 900]) setTimeout(applyPendingReuseSelection, delay);
    } catch (error) {
      alert(`Could not reuse pattern: ${error.message}`);
    }
  }

  function handleApplyPattern(event) {
    const { pattern } = event.detail;
    if (!selectionMode) {
      selectionMode = true;
      showPatternSearch = true;
    }
    handleBackFromDetail();
  }

  function handleEditPattern(event) {
    const { pattern } = event.detail;
    patternToEdit = pattern;
    showEditDialog = true;
  }

  function handleEditSave(event) {
    const { pattern, newName } = event.detail;
    searchPatternSet.update((patterns) =>
      patterns.map((p) => (p.id === pattern.id ? { ...p, name: newName } : p)),
    );
    if (
      selectedPatternForDetail &&
      selectedPatternForDetail.id === pattern.id
    ) {
      selectedPatternForDetail = {
        ...selectedPatternForDetail,
        name: newName,
      };
    }
    showEditDialog = false;
    patternToEdit = null;
  }

  function handleEditCancel() {
    showEditDialog = false;
    patternToEdit = null;
  }

  function handleDeletePattern(event) {
    const { pattern } = event.detail;
    patternToDelete = pattern;
    showDeleteConfirm = true;
  }

  function confirmDeletePattern() {
    const target = patternToDelete;
    patternToDelete = null;
    showDeleteConfirm = false;
    if (!target) return;
    // Leave the detail view first: otherwise every comparison chart redraws for the shrunken list
    // while the page is still waiting on the deletion.
    if (currentView === "pattern-detail") handleBackFromDetail();
    // Rewriting the saved patterns is heavy (sessions, charts and feature tables are all stored),
    // so let the new view paint before doing it.
    requestAnimationFrame(() => setTimeout(() => {
      searchPatternSet.update((patterns) =>
        patterns.filter((p) => !(p.id === target.id && p.dataset === target.dataset)),
      );
    }, 0));
  }

  function cancelDeletePattern() {
    patternToDelete = null;
    showDeleteConfirm = false;
  }

  async function handlePatternDetailRowClick(event) {
    const { sessionData } = event.detail;
    if (selectedPatternForDetail && selectedPatternForDetail.dataset !== selectedDataset) {
      alert(`This session belongs to dataset "${selectedPatternForDetail.dataset}". Switch to that dataset to open it.`);
      return;
    }
    const sessionId = sessionData.sessionId;
    // Blocks of this session that belong to the saved pattern (counted when the pattern was saved).
    const blocks = Array.isArray(sessionData.similarityData) ? sessionData.similarityData : [];
    const counts = Array.isArray(sessionData.pattern_indices) ? sessionData.pattern_indices : [];
    const covered = blocks.filter((_, i) => counts[i] > 0);
    // The first run of neighbouring blocks is the window whose text is marked.
    const firstRun = [];
    for (let i = 0; i < blocks.length; i++) {
      if (counts[i] > 0) firstRun.push(blocks[i]);
      else if (firstRun.length) break;
    }
    await handleContainerClick({ detail: { sessionId } });
    handleBackFromDetail();
    if (!covered.length) return;
    // The charts and text panel are still mounting; retry briefly until they take the selection.
    const token = ++windowFocusToken;
    for (const delay of [150, 500, 1200]) {
      setTimeout(() => focusWindowInSession(sessionId, covered, firstRun, token), delay);
    }
  }

  function handleDatasetChange(event) {
    const value = event.target.value;
    catalogToken = null;
    if (searchSpec?.mode === "spec" || isReranking) invalidatePendingRanking();
    selectedDataset = value;
    window.location.href = `${window.location.pathname}?dataset=${selectedDataset}`;
  }

  function openDatasetHelp() {
    // Open GitHub README section about dataset import
    window.open(
      "https://github.com/Visual-Intelligence-UMN/Ink-Pulse/blob/main/README.md#how-to-import-your-own-dataset",
      "_blank",
    );
  }

  // --- Virtual table configuration ---
  export let vtRowHeight = 65; // height of each row in px
  export let vtHeaderHeight = 120; // header height in px
  export let vtOverscan = 2; // number of extra rows rendered above/below

  // --- Data for the table (replace with your dataset) ---
  export let vtData = [];

  // --- Internal state ---
  let vtScrollY = 0; // current vertical scroll offset of window
  let vtViewportH = 0; // current viewport height

  // --- Derived values (recomputed automatically when deps change) ---
  $: if (
    $initData ||
    sortColumn ||
    sortDirection ||
    !selectedCategoryFilter ||
    !selectedPatternForDetail
  ) {
    const colgrp = getColumnGroups();
    if (!(colgrp.length === 0 || colgrp[0].length === 0)) {
      vtData = colgrp;
    }
  }
  $: vtTotalRows = Math.max(...vtData.map((group) => group.length)); // total number of rows

  // The tall pad below sets the page's scroll height, which the row maths assumes is header + rows. The page
  // also has content above the table, so the page scrolled that far past the last row (a large blank area at
  // the bottom). Measure the surplus and take it off the pad.
  let vtPadEl = null;
  let vtPadAdjust = 0;
  function vtUpdatePad() {
    if (!vtPadEl) return;
    const padH = vtPadEl.getBoundingClientRect().height;
    const extra = document.documentElement.scrollHeight - padH - (vtHeaderHeight - 1); // -1: spacer's negative margin
    const next = Math.max(0, Math.round(extra) - 16); // keep a little room under the last row
    if (Math.abs(next - vtPadAdjust) > 1) vtPadAdjust = next;
  }
  $: if (vtPadEl && vtTotalRows) setTimeout(vtUpdatePad, 0);
  $: vtRowsInView = Math.max(
    1,
    Math.ceil((vtViewportH - vtHeaderHeight) / vtRowHeight),
  );
  $: vtVisibleCnt = vtRowsInView + vtOverscan * 2; // rows to render including overscan
  $: vtStartIndex = Math.max(
    0,
    Math.floor(vtScrollY / vtRowHeight) - vtOverscan,
  );
  $: vtEndIndex = Math.min(vtTotalRows, vtStartIndex + vtVisibleCnt); // slice end index
  $: vtVisibleRows = vtData.map((col) => col.slice(vtStartIndex, vtEndIndex)); // actual rows rendered
  $: vtOverlayY =
    vtHeaderHeight -
    (vtScrollY < vtRowHeight * vtOverscan
      ? vtScrollY
      : (vtScrollY % vtRowHeight) + vtRowHeight * vtOverscan); // overlay vertical offset

  // --- Lifecycle hooks ---
  onMount(() => {
    function vtOnScroll() {
      vtScrollY = window.scrollY || 0;
    }
    function vtOnResize() {
      vtViewportH = window.innerHeight || 0;
    }

    vtOnResize();
    vtOnScroll();

    // setInterval(() => {
    // console.log("displaySessions:", getDisplaySessions());
    //   console.log("columnGroups:", getColumnGroups());
    //   console.log("vtData:", vtData);
    //   console.log("filteredByCategory:", filteredByCategory);
    //   console.log("-----------------------");
    //   console.log("-----------------------");
    // }, 2000);

    window.addEventListener("scroll", vtOnScroll, { passive: true });
    window.addEventListener("resize", vtOnResize);
    window.addEventListener("resize", vtUpdatePad);

    onDestroy(() => {
      window.removeEventListener("scroll", vtOnScroll);
      window.removeEventListener("resize", vtOnResize);
      window.removeEventListener("resize", vtUpdatePad);
      clearPlaybackTimer();
    });
  });

  function scrollToTop() {
    const panel = document.querySelector(".pattern-panel-content");
    if (panel) panel.scrollTo({ top: 0, behavior: "smooth" });
  }

  // Search functionality
  function handleSearch() {
    if (!searchQuery.trim()) {
      searchResults = [];
      showSearchResults = false;
      return;
    }

    // Search through all sessions in initData
    const query = searchQuery.toLowerCase().trim();
    searchResults = $initData
      .filter(
        (session) =>
          session.sessionId && session.sessionId.toLowerCase().includes(query),
      )
      .slice(0, 10); // Limit to 10 results

    showSearchResults = searchResults.length > 0;
  }

  function handleSearchInput(event) {
    searchQuery = event.target.value;
    handleSearch();
  }

  function selectSearchResult(sessionId) {
    // Navigate to the session detail
    handleContainerClick({ detail: { sessionId } });

    // Clear search
    searchQuery = "";
    searchResults = [];
    showSearchResults = false;
  }

  function handleSearchKeydown(event) {
    if (event.key === "Enter") {
      if (searchResults.length > 0) {
        selectSearchResult(searchResults[0].sessionId);
      }
    } else if (event.key === "Escape") {
      searchQuery = "";
      searchResults = [];
      showSearchResults = false;
    }
  }

  // Close search results when clicking outside
  function handleDocumentClick(event) {
    const searchContainer = document.querySelector(".search-container");
    if (searchContainer && !searchContainer.contains(event.target)) {
      showSearchResults = false;
    }

    // Close export menu when clicking outside
    const exportContainer = document.querySelector(".export-dropdown");
    if (exportContainer && !exportContainer.contains(event.target)) {
      showExportMenu = false;
    }
  }

  // Export functions
  function toggleExportMenu(event) {
    showExportMenu = !showExportMenu;
    if (showExportMenu) {
      const r = event.currentTarget.getBoundingClientRect();
      const maxH = Math.max(160, window.innerHeight - r.bottom - 24);
      exportMenuStyle = `top: ${r.bottom + 8}px; left: ${Math.min(r.left, Math.max(8, window.innerWidth - 420))}px; max-height: ${maxH}px;`;
    }
    if (showExportMenu) {
      // console.log("=== Export Menu Debug ===");
      // console.log("searchPatternSet:", $searchPatternSet);
      // console.log("selectedDataset:", selectedDataset);
      // console.log(
        // "all patterns:",
        // $searchPatternSet.filter((p) => p.id !== "pattern_0"),
      // );
      // console.log(
        // "filtered patterns:",
        // $searchPatternSet.filter(
          // (p) => p.dataset === selectedDataset && p.id !== "pattern_0",
        // ),
      // );
    }
  }

  async function handleExportAll() {
    showExportMenu = false;
    await exportDB();
  }

  async function handleExportSingle(patternId) {
    showExportMenu = false;
    await exportSinglePattern(patternId);
  }

  let showButton = false;
  async function updateVisibility() {
    await tick();
    const panel = document.querySelector(".pattern-panel-content");
    if (panel) {
      showButton = panel.scrollHeight > panel.clientHeight;
    }
  }

  onMount(() => {
    updateVisibility();
    window.addEventListener("resize", updateVisibility);

    // Add document click listener for search
    document.addEventListener("click", handleDocumentClick);

    return () => {
      window.removeEventListener("resize", updateVisibility);
      document.removeEventListener("click", handleDocumentClick);
    };
  });

  function handleNavigation() {
    if (currentView === "pattern-detail") {
      handleBackFromDetail();
    } else if (selectedCategoryFilter) {
      backToLanding();
    } else if (showMulti) {
      change2bar();
    }
  }

  function generateBarchartSelection(sessionData, barChartXAxis) {
    const segments = sessionData?.segments;
    if (!Array.isArray(segments) || !segments.length) return {};
    // The exact blocks of the window, so the chart highlights them and not a neighbour that only touches the range.
    const exact = {
      segmentTimes: segments.map((s) => [s.start_time, s.end_time]),
      selectionSource: "searchResult",
    };
    if (barChartXAxis === "progress") {
      const mids = segments
        .filter((s) => Number.isFinite(s?.start_progress) && Number.isFinite(s?.end_progress))
        .map((s) => ((s.start_progress + s.end_progress) / 2) * 100);
      if (!mids.length) return {};
      const clampPct = (v) => Math.min(100, Math.max(0, v));
      return {
        progressMin: clampPct(Math.min(...mids)),
        progressMax: clampPct(Math.max(...mids)),
        ...exact,
      };
    } else if (barChartXAxis === "time") {
      const mids = segments
        .filter((s) => Number.isFinite(s?.start_time) && Number.isFinite(s?.end_time))
        .map((s) => (s.start_time + s.end_time) / 2 / 60);
      if (!mids.length) return {};
      return {
        timeMin: Math.max(0, Math.min(...mids)),
        timeMax: Math.max(0, Math.max(...mids)),
        ...exact,
      };
    }
    return {};
  }

  let resultCardClickSeq = 0;
  async function handleSearchResultCardClick(sessionData, event) {
    if (event?.target?.closest?.("button")) return;
    if (!sessionData?.sessionId) return;
    // The second click of a double click would reopen the session and wipe the highlight the first click is applying.
    if (event?.detail > 1) return;
    const seq = ++resultCardClickSeq;
    await handleContainerClick({ detail: { sessionId: sessionData.sessionId } });
    if (seq !== resultCardClickSeq) return;
    if (!Array.isArray(sessionData.segments) || !sessionData.segments.length) return;
    await tick();
    if (seq !== resultCardClickSeq || get(clickSession)?.sessionId !== sessionData.sessionId) return;
    focusWindowInSession(sessionData.sessionId, sessionData.segments);
  }

  // Show a matched window in the open session: its bars are highlighted in the bar chart, and the
  // text panel jumps to the end of the window with the window's own text marked.
  // `segments` are the window's blocks (progress 0-1, time in seconds); `textSegments` are the blocks
  // whose text is marked (default: the same blocks).
  let windowFocus = null; // { sessionId } while a matched window is highlighted
  let windowFocusToken = 0; // bumped on every new focus or clear, so delayed retries can tell they are stale

  // Clicking anywhere outside the session view and the result cards clears the highlight again. The search panel
  // and its toggle button count as inside: closing the panel to read the text closely must keep the highlight.
  function clearWindowFocusOnOutsideClick(event) {
    if (!windowFocus) return;
    if (event.target?.closest?.(".display-box, .search-result-container, .pattern-sessions-table, .save-panel, .pattern-search-panel, .pattern-search-button")) return;
    const { sessionId } = windowFocus;
    windowFocus = null;
    windowFocusToken++;
    sharedSelection = null;
    lastSharedSelection = null;
    // Redraw the current frame without a marked block.
    if (get(clickSession)?.sessionId === sessionId) applyPlaybackFrame(sessionId, playbackIndex);
  }

  function focusWindowInSession(sessionId, segments, textSegments = segments, token = null) {
    if (token !== null && token !== windowFocusToken) return;
    if (!Array.isArray(segments) || !segments.length || get(clickSession)?.sessionId !== sessionId) return;
    windowFocus = { sessionId };
    const nextSelection = {
      ...generateBarchartSelection({ segments }, "progress"),
      ...generateBarchartSelection({ segments }, "time"),
      segmentTimes: segments.map((s) => [s.start_time, s.end_time]),
      selectionSource: "searchResult",
    };
    lastSharedSelection = nextSelection;
    sharedSelection = nextSelection;
    const marked = textSegments.filter((s) => Number.isFinite(s?.start_progress) && Number.isFinite(s?.end_progress));
    const last = marked.at(-1);
    if (!last || !Number.isFinite(last.end_time)) return;
    handleBarSelected({
      detail: {
        end_time: last.end_time,
        start_progress: Math.min(...marked.map((s) => s.start_progress)),
        end_progress: Math.max(...marked.map((s) => s.end_progress)),
        // each block of the window, so its own text can be found from the event log
        blocks: marked,
      },
    }, sessionId);
  }

  async function handleLoadMoreResults() {
    if (isLoadingMore || isSearch === 1 || isReranking) return;
    const seq = specRerankRunner.currentSeq();

    const increment = 5;
    const loadBatchSize = 10;
    const previousVisibleIds = getVisibleSegmentIds($showResultCount);
    const previousVisibleSet = new Set(previousVisibleIds);
    const targetShowCount = $showResultCount + increment;

    if (
      targetShowCount > $patternDataList.length &&
      loadedResultCount < allSearchResults.length
    ) {
      await loadMoreResultsInternal(loadBatchSize, false, seq);
      if (!specRerankRunner.isCurrent(seq)) return;
    }

    $showResultCount = Math.min(targetShowCount, $patternDataList.length);

    const currentVisibleIds = getVisibleSegmentIds($showResultCount);
    const newlyRevealedIds = currentVisibleIds.filter(
      (id) => !previousVisibleSet.has(id),
    );

    // Wait for DOM paint so freeze captures the previous batch after new cards mount.
    await tick();
    if (!specRerankRunner.isCurrent(seq)) return;
    await new Promise((resolve) => requestAnimationFrame(resolve));
    if (!specRerankRunner.isCurrent(seq)) return;
    await freezeSearchResultBatch([...pendingFreezeSegmentIds]);
    if (!specRerankRunner.isCurrent(seq)) return;
    pendingFreezeSegmentIds = newlyRevealedIds;
  }

  function stepBackward() {
    const session = get(clickSession);
    if (!session || !session.chartData?.length) return;
    const STEP = 10; // s
    const currentTime = session.currentTime || 0;
    const targetTime = Math.max(0, currentTime - STEP / 60);
    const idx = findIndexFromTime(session.chartData, targetTime);
    playbackIndex = idx;
    applyPlaybackFrame(session.sessionId, idx);
    if (isPlaying) schedulePlayback(session.sessionId, idx);
  }

  function stepForward() {
    const session = get(clickSession);
    if (!session || !session.chartData?.length) return;
    const STEP = 10; // s
    const currentTime = session.currentTime || 0;
    const maxTime = session.time100 || 0;
    const targetTime = Math.min(maxTime, currentTime + STEP / 60);
    const idx = findIndexFromTime(session.chartData, targetTime);
    playbackIndex = idx;
    applyPlaybackFrame(session.sessionId, idx);
    if (isPlaying) schedulePlayback(session.sessionId, idx);
  }

  async function rerankSpecResults(detail) {
    const state = specRankState;
    if (!state || state.reference !== detail.reference || !detail.draft ||
        state.filterSig !== filterSignature(detail)) return;
    const seq = specRerankRunner.nextSeq();
    isReranking = true;
    isLoadingMore = false;
    try {
      const { attributes: nextAttrs, weights: rawWeights } = specWeights(
        detail.draft,
        state.options.catalog,
        state.referenceBlocks.length,
      );
      let nextWeights = rawWeights;
      if (
        Array.isArray(state.locked) &&
        state.locked.some(Boolean) &&
        state.locked.length === rawWeights.length
      ) {
        let lockedSum = 0;
        let unlockedRawSum = 0;
        const unlockedIndices = [];
        nextWeights = rawWeights.map((w, i) => {
          if (state.locked[i]) {
            const lockedVal = Number.isFinite(state.weights?.[i]) ? state.weights[i] : w;
            lockedSum += lockedVal;
            return lockedVal;
          }
          unlockedIndices.push(i);
          unlockedRawSum += w;
          return w;
        });
        if (unlockedIndices.length > 0) {
          const remaining = Math.max(0, 1 - lockedSum);
          if (unlockedRawSum > 0) {
            for (const i of unlockedIndices) {
              nextWeights[i] = (rawWeights[i] / unlockedRawSum) * remaining;
            }
          } else {
            const equalShare = remaining / unlockedIndices.length;
            for (const i of unlockedIndices) {
              nextWeights[i] = equalShare;
            }
          }
        }
      }
      await specRerankRunner.run(detail.draft, { ...state, weightsOverride: nextWeights }, async (finalScore) => {
        if (specRankState !== state || state.reference !== specInterpretation?.reference ||
            state.filterSig !== filterSignature(specInterpretation)) return;
        rankHistory = null; // priorities redefine the weighting, so the old history no longer applies
        specRankHistory = null;
        const nextHistory = pushRankHistory(state);
        const variable = isVariableSpecSearch(searchSpec);
        const fullData = variable
          ? mergeOverlappingWindows(finalScore.map(([id]) => state.metadata.get(id)), {
            spec: detail.draft, removedIds: removedResultIds,
          }).map(({ segmentId }) => state.idToData[segmentId])
          : finalScore
            .filter(([segmentId]) => !removedResultIds.has(segmentId))
            .map(([segmentId]) => state.idToData[segmentId]);
        if (variable) searchCount = fullData.length;
        specRankState = {
          ...state,
          spec: detail.draft,
          attributes: nextAttrs,
          weights: nextWeights,
          weightHistory: nextHistory,
          isFeedbackActive: false,
          distances: new Map(finalScore),
          prioritiesSignature: prioritySignature(detail.draft.attributes),
        };
        if (searchSpec?.mode === "spec") {
          searchSpec = {
            ...searchSpec,
            spec: { ...searchSpec.spec, attributes: detail.draft.attributes },
          };
        }
        if (variable && fullData.length && get(showResultCount) === 0) showResultCount.set(Math.min(15, fullData.length));
        if (variable || fullData.length) {
          await patternDataLoad(fullData, Math.max(30, get(showResultCount)), seq);
        }
      }, seq);
    } finally {
      if (specRerankRunner.isCurrent(seq)) {
        isReranking = false;
      }
    }
  }

  function handleSpecState({ detail }) {
    if (!specEnabled || !catalogToken || detail.catalogToken !== catalogToken ||
        !Object.values(selectedPatterns).some((pattern) => pattern.data === detail.reference)) return;
    const prevFilterSig = filterSignature(specInterpretation);
    // A length edit also needs a comparison point before the first search.
    if (detail.editedLengths && prevFilterSig && specInterpretation.reference === detail.reference &&
        lastSearchedFilterSig?.reference !== detail.reference) {
      lastSearchedFilterSig = { reference: detail.reference, sig: prevFilterSig };
    }
    specInterpretation = detail;
    if (detail.pending) lastSearchedFilterSig = null;
    if (detail.pending) {
      specRankState = null;
      specWeightState = null;
      if (searchSpec?.mode === "spec" || isReranking) {
        invalidatePendingRanking();
        if (isSearch === 1) isSearch = 0;
      }
      return;
    }
    if (
      specWeightState &&
      specWeightState.reference === detail.reference &&
      (attributeIdsSignature(detail.draft?.attributes) !== specWeightState.attributeIdsSig ||
        prioritySignature(detail.draft?.attributes) !== specWeightState.prioritiesSig)
    ) {
      specWeightState = null;
    }
    if (
      specRankState &&
      specRankState.reference === detail.reference &&
      specRankState.filterSig === filterSignature(detail) &&
      searchSpec?.mode === "spec" &&
      isSearch === 2 &&
      shouldRerankSpec(null, detail.draft, specRankState)
    ) {
      rerankSpecResults(detail);
    }
  }

  function handleInterpreterDisplay(event) {
    exp_result = {
      explanations: event.detail.explanations || [],
      filters: event.detail.filters || []
    };
  }
</script>

<svelte:window
  on:click={clearWindowFocusOnOutsideClick}
  on:resize={() => (showExportMenu = false)}
  on:scroll={() => (showExportMenu = false)}
/>

<div class="App">
  <header class="App-header">
    <nav style="display: flex; align-items: center;">
      <div class="brand-section">
        <div class="brand-content">
          <div class="brand-logo" style="zoom: 150%;">
            <img
              src="{base}/favicon.png"
              alt="InkPulse Logo"
              class="ink-icon"
              style="width: 40px; height: auto; cursor: pointer;"
              on:click={handleNavigation}
            />

            <span
              class="brand-name"
              style="cursor: pointer;"
              on:click={handleNavigation}>InkPulse</span
            >
          </div>
        </div>
      </div>

      <!-- Search Box -->
      <div
        class="search-container"
        style="position: relative; margin-left: 20px;"
      >
        <input
          type="text"
          placeholder="Search Session ID..."
          bind:value={searchQuery}
          on:input={handleSearchInput}
          on:keydown={handleSearchKeydown}
          class="search-input"
          style="
            padding: 6px 12px;
            border: 1px solid #ddd;
            border-radius: 6px;
            font-size: 13px;
            width: 1750x;
            outline: none;
          "
        />

        {#if showSearchResults && searchResults.length > 0}
          <div
            class="search-results"
            style="
            position: absolute;
            top: 100%;
            left: 0;
            right: 0;
            background: white;
            border: 1px solid #ddd;
            border-top: none;
            border-radius: 0 0 6px 6px;
            max-height: 300px;
            overflow-y: auto;
            z-index: 1000;
            box-shadow: 0 4px 8px rgba(0,0,0,0.1);
          "
          >
            {#each searchResults as session}
              <div
                class="search-result-item"
                on:click={() => selectSearchResult(session.sessionId)}
                style="
                  padding: 8px 12px;
                  cursor: pointer;
                  border-bottom: 1px solid #eee;
                  font-size: 13px;
                  display: flex;
                  justify-content: space-between;
                  align-items: center;
                "
              >
                <span style="font-weight: 500;">{session.sessionId}</span>
                {#if session.llmScore}
                  <span style="color: #666; font-size: 12px;"
                    >Score: {session.llmScore}</span
                  >
                {/if}
              </div>
            {/each}
          </div>
        {/if}

        {#if showSearchResults && searchResults.length === 0 && searchQuery.trim()}
          <div
            class="search-results"
            style="
            position: absolute;
            top: 100%;
            left: 0;
            right: 0;
            background: white;
            border: 1px solid #ddd;
            border-top: none;
            border-radius: 0 0 6px 6px;
            z-index: 1000;
            box-shadow: 0 4px 8px rgba(0,0,0,0.1);
            padding: 12px;
            text-align: center;
            color: #666;
            font-size: 13px;
          "
          >
            No sessions found
          </div>
        {/if}
      </div>
      <link
        href="https://fonts.googleapis.com/css2?family=Material+Symbols+Rounded"
        rel="stylesheet"
      />
      {#if currentView === "pattern-detail"}
        <a
          on:click={handleBackFromDetail}
          href=" "
          aria-label="Back from Pattern Detail"
          class="humbleicons--arrow-go-back"
        ></a>
      {:else if showMulti}
        <a
          on:click={change2bar}
          href=" "
          aria-label="Toggle View"
          class="humbleicons--arrow-go-back"
        ></a>
      {:else if selectedCategoryFilter}
        <a
          on:click={backToLanding}
          href=" "
          aria-label="Back to Landing"
          class="humbleicons--arrow-go-back"
        ></a>
      {/if}
      {#if selectedCategoryFilter && currentView !== "pattern-detail" && !showMulti}
        <button
          type="button"
          class="topic-filter-title"
          title="Show all topics"
          on:click={backToLanding}
        >
          <span class="topic-filter-icon">
            {@html getCategoryIconBase(selectedCategoryFilter, selectedDataset)}
          </span>
          {selectedCategoryFilter.toUpperCase()} Sessions
        </button>
      {/if}
      <div style="flex: 1;"></div>
      <div style="display: flex; gap: 0.5em; align-items: center;">
        <a id="uploadBtn">
          <span class="material-symbols--upload-file-rounded"></span>
        </a>
        <input
          type="file"
          id="uploadZip"
          accept=".zip"
          style="display: none;"
        />
        <div style="margin-right: 20px;">
          <label for="dataset-select" style="font-size: 14px;">Dataset:</label>
          <select
            id="dataset-select"
            bind:value={selectedDataset}
            on:change={handleDatasetChange}
            style="width: 150px;"
          >
            {#each datasets as dataset}
              <option value={dataset.name}>{dataset.name}</option>
            {/each}
          </select>
        </div>
        <button
          class="pattern-search-button"
          class:active={showPatternSearch}
          on:click={togglePatternSearch}
          aria-label="Pattern Finder"
        >
          <span class="search-icon">🔍</span>
          {showPatternSearch ? "Exit Search" : "Pattern Finder"}
        </button>
        <a
          on:click={open2close}
          href=" "
          aria-label="Instruction"
          class="material-symbols--info-outline-rounded"
        ></a>
      </div>
    </nav>
    <div class:hidden={!showPatternSearch}>
      <div class="pattern-search-panel">
        <div class="pattern-panel-header">
          <h3>Pattern Finder</h3>
          <button class="close-button" on:click={closePatternSearch}>×</button>
        </div>

        <div class="pattern-panel-content">
          {#if Object.keys(selectedPatterns).length > 0}
            <button class="scroll-to-top" on:click={scrollToTop}>↑</button>
          {/if}
          <div class="pattern-instructions">
            <p>
              Select a portion in the chart to identify patterns in writing
              behavior.
            </p>
          </div>

          <div>
            <h4 style="margin: 12px 0 12px 0;">Manage Patterns</h4>
            <div
              class="patterns-actions"
              role="toolbar"
              aria-label="Pattern actions"
            >
              <button
                class="search-pattern-button"
                class:loading={isImporting}
                on:click={async () => {
                  isImporting = true;
                  try {
                    await triggerImport();
                  } catch {
                    alert("Could not import this file.");
                  } finally {
                    isImporting = false;
                  }
                }}
                aria-label="Upload patterns"
                title="Upload patterns"
                disabled={isImporting}
              >
                {#if isImporting}
                  <span class="loading-spinner"></span>
                  Loading...
                {:else}
                  Upload
                {/if}
              </button>

              {#if $searchPatternSet && $searchPatternSet.length > 1}
                <div class="export-dropdown">
                  <button
                    class="search-pattern-button"
                    on:click={toggleExportMenu}
                    aria-label="Download patterns"
                    title="Download saved patterns"
                  >
                    Download <span class="caret"></span>
                  </button>

                  {#if showExportMenu}
                    <div class="export-menu" style={exportMenuStyle}>
                      <button
                        class="export-option"
                        on:click={handleExportAll}
                        title="Export all patterns as separate files"
                      >
                        📁 Export All (Separate Files)
                      </button>

                      <div class="export-divider">Individual Patterns:</div>

                      {#each $searchPatternSet.filter((p) => p.id !== "pattern_0") as pattern}
                        <button
                          class="export-option pattern-export"
                          on:click={() => handleExportSingle(pattern.id)}
                          title="Export {pattern.name}"
                        >
                          <span
                            class="pattern-color"
                            style="background-color: {pattern.color}"
                          ></span>
                          {pattern.name}{pattern.dataset === selectedDataset ? "" : ` (${pattern.dataset})`}
                        </button>
                      {:else}
                        <div class="export-no-patterns">
                          No patterns found for dataset: {selectedDataset}
                          <br />
                          <small>Available patterns in other datasets:</small>
                          {#each $searchPatternSet.filter((p) => p.id !== "pattern_0") as pattern}
                            <small class="other-dataset-pattern">
                              • {pattern.name} ({pattern.dataset})
                            </small>
                          {:else}
                            <small>No saved patterns yet</small>
                          {/each}
                        </div>
                      {/each}
                    </div>
                  {/if}
                </div>
              {/if}

              <button
                class="search-pattern-button"
                on:click={() => {
                  // Scanning every block is slow, so only rescan when the loaded data changes.
                  if (colorSourcesFor !== $initData) {
                    const sources = new Set();
                    $initData.forEach((session) => {
                      if (session.similarityData) {
                        session.similarityData.forEach((item) => {
                          if (item.source) sources.add(item.source);
                        });
                      }
                    });
                    knownSources = Array.from(sources);
                    sourceColorManager.registerSources(knownSources);
                    colorSourcesFor = $initData;
                  }
                  showColorSettings = true;
                }}
                aria-label="Color settings"
                title="Customize source colors"
              >
                🎨 Colors
              </button>
            </div>
          </div>

          {#if $searchPatternSet && $searchPatternSet.length > 1}
            <div style="margin-top: 0px;">
              <h4 style="margin: 12px 0 0 0;">Saved Patterns</h4>
              <div>
                <SavedPatternsBar
                  patterns={$searchPatternSet}
                  {activePatternId}
                  on:pattern-click={handlePatternClick}
                  on:pattern-contextmenu={handlePatternContextMenu}
                  on:show-more-patterns={handleShowMorePatterns}
                  {maxVisible}
                  dataset={selectedDataset}
                />
              </div>
            </div>
          {:else}
            <div>
              <h4 style="margin: 8px 0 0 0;">Saved Patterns</h4>
              <div class="no-patterns-message">
                <p>
                  No saved patterns yet. Start by selecting a portion in the
                  chart and saving your first pattern!
                </p>
              </div>
            </div>
          {/if}

          {#if Object.keys(selectedPatterns).length > 0}
            <div class="pattern-results-summary" style="margin-top: 20px;">
              <h4>Selection Results</h4>
              {#each Object.entries(selectedPatterns) as [sessionId, pattern]}
                <div class="pattern-item">
                  <div class="pattern-header">
                    <h5>Session: {sessionId.slice(0, 4)}</h5>
                    <div class="pattern-buttons">
                      <!-- <button
                        class="weight-button"
                        on:click={setWeight}
                        title="Adjust Weight"
                      >
                        🔧
                      </button> -->
                      <button
                        class="search-pattern-button"
                        disabled={specEnabled && specInterpretation?.reference === pattern.data && specInterpretation?.pending}
                        on:click={() => searchPattern(sessionId)}>Search</button
                      >
                      <button
                        class="delete-pattern-button"
                        on:click={() => deletePattern(sessionId)}>Delete</button
                      >
                    </div>
                  </div>
                  <div class="pattern-details">
                    <div>
                      Semantic Change: {pattern.dataRange.scRange.min.toFixed(
                        2,
                      )} - {pattern.dataRange.scRange.max.toFixed(2)}
                    </div>
                    <div>
                      Progress Range: {pattern.dataRange.progressRange.min.toFixed(
                        2,
                      )}% - {pattern.dataRange.progressRange.max.toFixed(2)}%
                    </div>
                    <div>
                      Counts: {pattern.count}
                    </div>
                  </div>
                  <!-- {#if selectionSrc == "lineChart_y"}
                    <div
                      style="display: flex; flex-wrap: wrap; gap: 0; width: 100%; align-items: flex-start;"
                    >
                      <div
                        style="
                          display: flex;
                          gap: 0;
                          width: 100%;
                          align-items: flex-start;
                          border: 1px solid #e0e0e0;
                          border-radius: 4px;
                          background-color: white;
                        "
                      > -->
                        <!-- Pattern chart -->
                        <!-- <div
                          style="flex: 1 1 50%; margin-top: 10px; padding: 0;"
                        > -->
                          <!-- Barchart for vertical selection preview -->
                          <!-- <div style="margin: 0; padding: 0;">
                            <BarChartY
                              sessionId={$clickSession.sessionId}
                              similarityData={$clickSession.similarityData}
                              height={150}
                              width={180}
                              {yScale}
                              xAxisField={barChartXAxis}
                              yAxisField={barChartYAxis}
                              bind:sharedSelection
                              readOnly={true}
                              on:selectionChanged={handleSelectionChanged}
                              on:selectionCleared={handleSelectionCleared}
                              bind:this={
                                chartRefs[$clickSession.sessionId + "-barChart"]
                              }
                              on:chartLoaded={handleChartLoaded}
                              bind:xScaleBarChartFactor
                            />
                          </div>
                        </div> -->

                        <!-- Line chart -->
                        <!-- <div
                          style="flex: 1 1 50%; margin-top: 7px; padding: 0; margin-left: 0;"
                        >
                          <div
                            style="
                              position: relative;
                              height: 160px;
                              overflow: hidden;
                              transform-origin: top left;
                              margin-left: 0;
                            "
                          >
                            <LineChartPreview
                              bind:this={chartRefs[sessionId]}
                              chartData={$clickSession.chartData}
                              selectedTimeRange={pattern.selectedTimeRange ??
                                null}
                              selectedProgressRange={pattern.range?.progress ??
                                null}
                              highlightWindows={pattern.highlightWindows ?? []}
                              highlightMode={pattern.highlightMode ?? null}
                              selectionContext={pattern.selectionContext ??
                                null}
                            />
                          </div>
                        </div>
                      </div> -->

                      <!-- <div
                        style="
                          display: grid;
                          grid-template-columns: 1fr 1fr;
                          column-gap: 20px;
                          width: 100%;
                          margin-top: 8px;
                          align-items: start;
                        "
                      >
                        <div style="font-size: 13px;">
                          <div
                            class:dimmed={!isProgressChecked}
                            style="font-size: 13px; display: flex; align-items: center; gap: 8px;"
                          >
                            <input
                              type="checkbox"
                              bind:checked={isProgressChecked}
                            />
                            <span>Writing Progress</span>
                            <label
                              class="switch"
                              style="transform: translateY(4px); margin-left: auto;"
                              bind:this={exactProgressButton}
                            >
                              <input
                                type="checkbox"
                                bind:checked={isExactSearchProgress}
                                disabled={!isProgressChecked}
                              />
                              <span class="slider">
                                <span
                                  class="switch-text {isExactSearchProgress
                                    ? 'exact'
                                    : 'duration'}"
                                >
                                  {isExactSearchProgress ? "Exact" : "Duration"}
                                </span>
                              </span>
                            </label>
                          </div>

                          <div
                            class:dimmed={!isTimeChecked}
                            style="font-size: 13px; display: flex; align-items: center; gap: 8px;"
                          >
                            <input
                              type="checkbox"
                              bind:checked={isTimeChecked}
                            />
                            <span>Time</span>
                            <label
                              class="switch"
                              style="transform: translateY(4px); margin-left: auto;"
                              bind:this={exactTimeButton}
                            >
                              <input
                                type="checkbox"
                                bind:checked={isExactSearchTime}
                                disabled={!isTimeChecked}
                              />
                              <span class="slider">
                                <span
                                  class="switch-text {isExactSearchTime
                                    ? 'exact'
                                    : 'duration'}"
                                >
                                  {isExactSearchTime ? "Exact" : "Duration"}
                                </span>
                              </span>
                            </label>
                          </div>

                          <div
                            class:dimmed={!isSourceChecked}
                            style="font-size: 13px; display: flex; align-items: center; gap: 8px; white-space: nowrap;"
                          >
                            <input
                              type="checkbox"
                              bind:checked={isSourceChecked}
                            />
                            <span>Source (human/AI)</span>
                            <label
                              class="switch"
                              style="transform: translateY(4px); margin-left: auto;"
                              bind:this={exactSourceButton}
                            >
                              <input
                                type="checkbox"
                                bind:checked={isExactSearchSource}
                                disabled={!isSourceChecked}
                              />
                            </label>
                          </div>
                        </div>

                        <div style="font-size: 13px;">
                          <div
                            class:dimmed={!isSemanticChecked}
                            style="display: flex; align-items: center; gap: 8px; white-space: nowrap; font-weight: 600; padding: 2px 4px; border-radius: 4px;"
                          >
                            <input
                              type="checkbox"
                              bind:checked={isSemanticChecked}
                            />
                            <span>Semantic Expansion</span>
                          </div>

                          <div
                            style="
                              margin: 0;
                              padding: 0px 10px;
                              border-left: 3px solid #dcdcdc;
                              background: rgba(0,0,0,0.03);
                              border-radius: 4px;
                            "
                          >
                            <div
                              class:dimmed={!isValueRangeChecked}
                              style="display: flex; align-items: center; gap: 8px; white-space: nowrap;"
                            >
                              <input
                                type="checkbox"
                                bind:checked={isValueRangeChecked}
                                disabled={!isSemanticChecked}
                              />
                              <span>Value Range</span>
                            </div>

                            <div
                              class:dimmed={!isValueTrendChecked}
                              style="display: flex; align-items: center; gap: 8px; white-space: nowrap;"
                            >
                              <input
                                type="checkbox"
                                bind:checked={isValueTrendChecked}
                                disabled={!isSemanticChecked}
                              />
                              <span>Value Trend</span>
                              <label
                                class="switch"
                                style="transform: translateY(4px); margin-left: auto;"
                                bind:this={exactTrendButton}
                              >
                                <input
                                  type="checkbox"
                                  bind:checked={isExactSearchTrend}
                                  disabled={!isSemanticChecked ||
                                    !isValueTrendChecked}
                                />
                              </label>
                            </div>
                          </div>
                        </div>
                      </div> -->
                    <!-- </div> -->
                  <!-- {:else} -->
                    <!-- <div style="display: flex; gap: 10px; flex-wrap: wrap;">
                      {#if selectionSrc == "lineChart_x"}
                        <div
                          class="pattern-chart-preview small-preview"
                          style="height: 160px; width: fit-content; max-width: 100%;"
                        >
                          <LineChartPreview
                            bind:this={chartRefs[sessionId]}
                            chartData={(() => {
                              let data = $clickSession?.chartData;

                              if (
                                !data ||
                                !Array.isArray(data) ||
                                data.length === 0
                              ) {
                                data = pattern.wholeData;
                              }

                              if (!data || !Array.isArray(data)) {
                                data = [];
                              }

                              return data;
                            })()}
                            selectedTimeRange={pattern.selectedTimeRange}
                            selectedProgressRange={pattern.range?.progress ??
                              null}
                            highlightWindows={pattern.highlightWindows ?? []}
                            highlightMode={pattern.highlightMode ?? null}
                            selectionContext={pattern.selectionContext ?? null}
                          />
                        </div> -->
                        <!-- <div
                          style="
                            display: grid;
                            grid-template-columns: 1fr 1fr;
                            column-gap: 20px;
                            width: 100%;
                            margin-top: 8px;
                            align-items: start;
                          "
                        >
                          <div style="font-size: 13px;">
                            <div
                              class:dimmed={!isProgressChecked}
                              style="font-size: 13px; display: flex; align-items: center; gap: 8px;"
                            >
                              <input
                                type="checkbox"
                                bind:checked={isProgressChecked}
                              />
                              <span>Writing Progress</span>
                              <label
                                class="switch"
                                style="transform: translateY(4px); margin-left: auto;"
                                bind:this={exactProgressButton}
                              >
                                <input
                                  type="checkbox"
                                  bind:checked={isExactSearchProgress}
                                  disabled={!isProgressChecked}
                                />
                                <span class="slider">
                                  <span
                                    class="switch-text {isExactSearchProgress
                                      ? 'exact'
                                      : 'duration'}"
                                  >
                                    {isExactSearchProgress
                                      ? "Exact"
                                      : "Duration"}
                                  </span>
                                </span>
                              </label>
                            </div>

                            <div
                              class:dimmed={!isTimeChecked}
                              style="font-size: 13px; display: flex; align-items: center; gap: 8px;"
                            >
                              <input
                                type="checkbox"
                                bind:checked={isTimeChecked}
                              />
                              <span>Time</span>
                              <label
                                class="switch"
                                style="transform: translateY(4px); margin-left: auto;"
                                bind:this={exactTimeButton}
                              >
                                <input
                                  type="checkbox"
                                  bind:checked={isExactSearchTime}
                                  disabled={!isTimeChecked}
                                />
                                <span class="slider">
                                  <span
                                    class="switch-text {isExactSearchTime
                                      ? 'exact'
                                      : 'duration'}"
                                  >
                                    {isExactSearchTime ? "Exact" : "Duration"}
                                  </span>
                                </span>
                              </label>
                            </div>

                            <div
                              class:dimmed={!isSourceChecked}
                              style="font-size: 13px; display: flex; align-items: center; gap: 8px; white-space: nowrap;"
                            >
                              <input
                                type="checkbox"
                                bind:checked={isSourceChecked}
                              />
                              <span>Source (human/AI)</span>
                              <label
                                class="switch"
                                style="transform: translateY(4px); margin-left: auto;"
                                bind:this={exactSourceButton}
                              >
                                <input
                                  type="checkbox"
                                  bind:checked={isExactSearchSource}
                                  disabled={!isSourceChecked}
                                />
                              </label>
                            </div>
                          </div>

                          <div style="font-size: 13px;">
                            <div
                              class:dimmed={!isSemanticChecked}
                              style="display: flex; align-items: center; gap: 8px; white-space: nowrap; font-weight: 600; padding: 2px 4px; border-radius: 4px;"
                            >
                              <input
                                type="checkbox"
                                bind:checked={isSemanticChecked}
                              />
                              <span>Semantic Expansion</span>
                            </div>

                            <div
                              style="
                                margin: 0;
                                padding: 0px 10px;
                                border-left: 3px solid #dcdcdc;
                                background: rgba(0,0,0,0.03);
                                border-radius: 4px;
                              "
                            >
                              <div
                                class:dimmed={!isValueRangeChecked}
                                style="display: flex; align-items: center; gap: 8px; white-space: nowrap;"
                              >
                                <input
                                  type="checkbox"
                                  bind:checked={isValueRangeChecked}
                                  disabled={!isSemanticChecked}
                                />
                                <span>Value Range</span>
                              </div>

                              <div
                                class:dimmed={!isValueTrendChecked}
                                style="display: flex; align-items: center; gap: 8px; white-space: nowrap;"
                              >
                                <input
                                  type="checkbox"
                                  bind:checked={isValueTrendChecked}
                                  disabled={!isSemanticChecked}
                                />
                                <span>Value Trend</span>
                                <label
                                  class="switch"
                                  style="transform: translateY(4px); margin-left: auto;"
                                  bind:this={exactTrendButton}
                                >
                                  <input
                                    type="checkbox"
                                    bind:checked={isExactSearchTrend}
                                    disabled={!isSemanticChecked ||
                                      !isValueTrendChecked}
                                  />
                                </label>
                              </div>
                            </div>
                          </div>
                        </div> -->
                      <!-- {:else} -->
                        <!-- Progress/Bar modes: Show PatternChartPreview -->
                        <!-- Barchart for horizontal selection preview -->
                        <div style="display: flex; flex-direction: row; justify-content: center;">
                          <div class="pattern-chart-preview small-preview">
                            <BarChartY
                              sessionId={$clickSession.sessionId}
                              similarityData={$clickSession.similarityData}
                              height={150}
                              width={180}
                              {yScale}
                              xAxisField={barChartXAxis}
                              yAxisField={barChartYAxis}
                              bind:sharedSelection
                              readOnly={true}
                              on:selectionChanged={handleSelectionChanged}
                              on:selectionCleared={handleSelectionCleared}
                              bind:this={
                                chartRefs[$clickSession.sessionId + "-barChart"]
                              }
                              on:chartLoaded={handleChartLoaded}
                              bind:xScaleBarChartFactor
                            />
                          </div>
                          <div style="flex: 0 0 auto; ">
                            <!-- <button
                              on:click={toggleTestMode}
                              class="search-pattern-button"
                              style="margin-bottom: 8px;"
                            >
                              {isTest ? "Switch to Normal Mode" : "Switch to Test Mode"}
                            </button> -->
                            {#key specEnabled ? pattern.data : null}
                              <Interpreter
                                {pattern}
                                {featureCatalog}
                                {getCatalogToken}
                                xAxisField={barChartXAxis}
                                yAxisField={barChartYAxis}
                                initialInput={specInterpretation?.reference === pattern.data ? specInterpretation.userInput || "" : ""}
                                on:parsedFilters={handleInterpreterFilters}
                                on:display={handleInterpreterDisplay}
                                on:specState={handleSpecState}
                                {isTest}
                              />
                            {/key}
                          </div>
                        </div>
                        <div style="margin-top: 8px">
                          {#if specEnabled && catalogToken?.errors.length}
                            <div class="refine-notice" role="status">This dataset's feature list could not be read; the default list is used.</div>
                          {/if}
                          {#if specEnabled && catalogToken?.warnings?.length}
                            <div class="refine-notice" role="alert">{catalogToken.warnings.join(" ")}</div>
                          {/if}
                          <ExplanationList
                            {featureCatalog}
                            exp_result={specEnabled ? null : exp_result}
                            interpretation={specEnabled && specInterpretation?.reference === pattern.data ? specInterpretation : null}
                            disabled={isRankingBusy}
                            isEdited={Boolean(
                              lastSearchedFilterSig &&
                              lastSearchedFilterSig.reference === pattern.data &&
                              specInterpretation?.reference === pattern.data &&
                              lastSearchedFilterSig.sig !== filterSignature(specInterpretation)
                            )}
                            weightState={specEnabled ? activeWeightStateFor(pattern.data, specRankState, specWeightState, searchSpec?.mode) : null}
                            on:specState={handleSpecState}
                            on:weightEdit={handleWeightEdit}
                            on:weightLock={handleWeightLock}
                            on:weightUndo={handleWeightUndo}
                          />
                        </div>
                        
                        <!-- <div style="margin-top: 10px; width: 50%">
                          <div
                            class:dimmed={!isProgressChecked}
                            style="font-size: 13px;"
                          >
                            <input
                              type="checkbox"
                              bind:checked={isProgressChecked}
                            />
                            Writing Progress
                            <label
                              class="switch"
                              style="transform: translateY(4px);"
                              bind:this={exactProgressButton}
                            >
                              <input
                                type="checkbox"
                                bind:checked={isExactSearchProgress}
                                disabled={!isProgressChecked}
                              />
                              <span class="slider">
                                <span
                                  class="switch-text {isExactSearchProgress
                                    ? 'exact'
                                    : 'duration'}"
                                >
                                  {isExactSearchProgress ? "Exact" : "Duration"}
                                </span>
                              </span>
                            </label>
                          </div>
                          <div
                            class:dimmed={!isTimeChecked}
                            style="font-size: 13px;"
                          >
                            <input
                              type="checkbox"
                              bind:checked={isTimeChecked}
                            />
                            Time
                            <label
                              class="switch"
                              style="transform: translateY(4px);"
                              bind:this={exactTimeButton}
                            >
                              <input
                                type="checkbox"
                                bind:checked={isExactSearchTime}
                                disabled={!isTimeChecked}
                              />
                              <span class="slider">
                                <span
                                  class="switch-text {isExactSearchTime
                                    ? 'exact'
                                    : 'duration'}"
                                >
                                  {isExactSearchTime ? "Exact" : "Duration"}
                                </span>
                              </span>
                            </label>
                          </div>
                          <div
                            class:dimmed={!isSourceChecked}
                            style="font-size: 13px;"
                          >
                            <input
                              type="checkbox"
                              bind:checked={isSourceChecked}
                            />
                            Source(human/AI)
                            <label
                              class="switch"
                              style="transform: translateY(4px);"
                              bind:this={exactSourceButton}
                            >
                              <input
                                type="checkbox"
                                bind:checked={isExactSearchSource}
                                disabled={!isSourceChecked}
                              />
                              <span class="slider">
                                <span class="switch-text">
                                  {isExactSearchSource ? "Exact" : "Proximity"}
                                </span>
                              </span>
                            </label>
                          </div>
                          <div style="font-size: 13px;">
                            <div class:dimmed={!isSemanticChecked}>
                              <input
                                type="checkbox"
                                bind:checked={isSemanticChecked}
                              />
                              Semantic Expansion
                            </div>
                            <div style="margin-left: 20px;">
                              <div class:dimmed={!isValueRangeChecked}>
                                <input
                                  type="checkbox"
                                  bind:checked={isValueRangeChecked}
                                  disabled={!isSemanticChecked}
                                />
                                Value Range
                              </div>
                              <div class:dimmed={!isValueTrendChecked}>
                                <input
                                  type="checkbox"
                                  bind:checked={isValueTrendChecked}
                                  disabled={!isSemanticChecked}
                                />
                                Value Trend
                                <label
                                  class="switch"
                                  style="transform: translateY(4px);"
                                  bind:this={exactTrendButton}
                                >
                                  <input
                                    type="checkbox"
                                    bind:checked={isExactSearchTrend}
                                    disabled={!isSemanticChecked ||
                                      !isValueTrendChecked}
                                  />
                                  <span class="slider">
                                    <span class="switch-text">
                                      {isExactSearchTrend ? "Exact" : "Proximity"}
                                    </span>
                                  </span>
                                </label>
                              </div>
                            </div>
                          </div>
                        </div> -->
                      <!-- {/if} -->
                    <!-- </div> -->
                  <!-- {/if} -->
                  {#if isSearch == 2 && ($patternDataList.length > 0 ||
                    (isVariableSpecSearch(searchSpec) && loadedResultCount < allSearchResults.length))}
                    <div
                      style="display: flex; justify-content: space-between; align-items: center; margin-top: 8px;"
                    >
                      <span>Search Results</span>
                      <span style="font-size: 12px; color: #666;">
                        Showing {Math.max(0, Math.min(
                          $showResultCount,
                          $patternDataList.length,
                        ))} of {Math.max(0, displayedResultCount(searchSpec, allSearchResults, removedResultIds))} results
                        {#if loadedResultCount < allSearchResults.length}
                          (Loaded {isVariableSpecSearch(searchSpec) ? $patternDataList.length : loadedResultCount})
                        {/if}
                      </span>
                    </div>
                    {#each $patternDataList as sessionData, index (sessionData.segmentId)}
                      {#if index < $showResultCount}
                        <!-- svelte-ignore a11y-click-events-have-key-events a11y-no-static-element-interactions -->
                        <div
                          class="search-result-container"
                          data-segment-id={sessionData.segmentId}
                          on:click={(e) => handleSearchResultCardClick(sessionData, e)}
                        >
                          <div
                            style="font-size: 13px; margin-bottom: 4px; margin-left: 8px; position: relative; display: flex; align-items: center; justify-content: space-between; padding-right: 4px;"
                          >
                            <span>
                              <strong>{sessionData.sessionId}</strong>
                              {#if searchSpec?.mode === "spec"}
                                {@const score = specRankState?.distances?.get(sessionData.segmentId) ?? getSpecResultDistance(sessionData)}
                                {#if Number.isFinite(score)}
                                  <span style="margin-left: 6px; font-size: 12px; color: #666;" title="Distance to your selection (lower is closer)">D = {formatDistance(score)}</span>
                                {/if}
                              {/if}
                            </span>
                            <span style="display: inline-flex; align-items: center; gap: 4px;">
                              {#if searchSpec?.mode === "spec"}
                                <button
                                  type="button"
                                  class="close-button keep-button"
                                  class:kept={keptResultIds.has(sessionData.segmentId)}
                                  title={keptResultIds.has(sessionData.segmentId) ? "Unmark kept" : "Keep (mark positive example)"}
                                  aria-label="Keep result"
                                  aria-pressed={keptResultIds.has(sessionData.segmentId)}
                                  disabled={isRankingBusy || isLoadingMore || isSaving}
                                  on:click|stopPropagation={() => toggleKeepPattern(sessionData.segmentId)}
                                >✓</button>
                              {/if}
                              <button
                                type="button"
                                class="close-button"
                                title={searchSpec?.mode === "spec" ? "Reject and update ranking" : "Remove result"}
                                aria-label="Reject result"
                                disabled={isRankingBusy || isLoadingMore || isSaving}
                                on:click|stopPropagation={() => removepattern(sessionData.segmentId)}
                              >×</button>
                            </span>
                          </div>
                          <div style="display: flex; align-items: flex-start">
                            {#if frozenSegmentIds.has(sessionData.segmentId) && barPreviewImageBySegmentId[sessionData.segmentId] && linePreviewImageBySegmentId[sessionData.segmentId]}
                              <div>
                                <img
                                  src={barPreviewImageBySegmentId[
                                    sessionData.segmentId
                                  ].src}
                                  alt="Bar chart preview"
                                  width={barPreviewImageBySegmentId[
                                    sessionData.segmentId
                                  ].width}
                                  height={barPreviewImageBySegmentId[
                                    sessionData.segmentId
                                  ].height}
                                  style="display: block;"
                                />
                              </div>
                              <div>
                                <img
                                  src={linePreviewImageBySegmentId[
                                    sessionData.segmentId
                                  ].src}
                                  alt="Line chart preview"
                                  width={linePreviewImageBySegmentId[
                                    sessionData.segmentId
                                  ].width}
                                  height={linePreviewImageBySegmentId[
                                    sessionData.segmentId
                                  ].height}
                                  style="display: block;"
                                />
                              </div>
                            {:else}
                              <!-- Keep current batch live, then freeze after next load-more click. -->
                              <div
                                bind:this={
                                  searchResultBarContainersBySegmentId[
                                    sessionData.segmentId
                                  ]
                                }
                              >
                                <BarChartY
                                  sessionId={sessionData.sessionId}
                                  similarityData={sessionData.similarityData}
                                  height={150}
                                  width={180}
                                  {yScale}
                                  xAxisField={barChartXAxis}
                                  yAxisField={barChartYAxis}
                                  readOnly={true}
                                  sharedSelection={generateBarchartSelection(
                                    sessionData,
                                    barChartXAxis,
                                  )}
                                  on:selectionChanged={() => {}}
                                  on:selectionCleared={() => {}}
                                  on:chartLoaded={() => {}}
                                  bind:xScaleBarChartFactor
                                />
                              </div>
                              <div
                                bind:this={
                                  searchResultLineContainersBySegmentId[
                                    sessionData.segmentId
                                  ]
                                }
                              >
                                <LineChartPreview
                                  chartData={sessionData.chartData}
                                  selectedTimeRange={sessionData.highlightRanges
                                    ?.time ?? null}
                                  selectedProgressRange={sessionData
                                    .highlightRanges?.progress ?? null}
                                  highlightWindows={sessionData.highlightRanges
                                    ?.windows ?? []}
                                  highlightMode={sessionData.highlightRanges
                                    ?.mode ??
                                    resolveHighlightModeFromSource(
                                      searchDetail?.selectionSource ?? null,
                                    )}
                                  selectionContext={sessionData.highlightRanges
                                    ?.selectionContext ?? null}
                                />
                              </div>
                            {/if}
                          </div>
                        </div>
                      {/if}
                    {/each}
                    {#if $showResultCount < $patternDataList.length || loadedResultCount < allSearchResults.length}
                      <div
                        style="display: flex; justify-content: center; margin-top: 10px;"
                      >
                        {#if $patternDataList.length > 0}
                          <button
                            class="search-pattern-button"
                            style="margin-right: 10px;"
                            disabled={isRankingBusy}
                            on:click={openSavePanel}
                          >
                            Save CURRENT Pattern
                          </button>
                        {/if}

                        <button
                          class="search-pattern-button"
                          on:click={handleLoadMoreResults}
                          disabled={isLoadingMore || isRankingBusy}
                        >
                          {isLoadingMore ? "Loading..." : "More Results"}
                        </button>
                      </div>
                    {:else if $patternDataList.length > 0}
                      <div style="text-align: center;">
                        <button
                          class="search-pattern-button"
                          disabled={isRankingBusy}
                          on:click={openSavePanel}
                        >
                          Save CURRENT Pattern
                        </button>
                      </div>
                      <div style="text-align: center; margin-top: 10px;">
                        <span class="no-more-results">End of Results</span>
                      </div>
                    {/if}
                  {:else if $patternDataList.length == 0 && isSearch == 2}
                    <div class="no-data-message">
                      No data found matching the search criteria.
                    </div>
                  {:else if isSearch == 1}
                    <div
                      style="
                        display: flex;
                        align-items: center;
                        gap: 40px;
                        margin-top: 10px;
                        width: 100%;
                      "
                    >
                      <div class="loading-message" style="margin: 0;">
                        Searching for patterns...
                      </div>
                      {#if fetchProgress > 0}
                        <div
                          class="progress-container"
                          style="margin-top: 5px;"
                        >
                          <span style="font-size: 12px; top: 0%"
                            >{fetchProgress} %</span
                          >
                          <progress
                            value={fetchProgress}
                            max={100}
                            style="
                              width: 180px;
                              height: 15px;
                              border-radius: 15px;
                              --progHeight: 15px;
                            "
                          ></progress>
                        </div>
                      {/if}
                    </div>
                  {/if}
                </div>
              {/each}
            </div>
          {:else}
            <div class="no-patterns-selected">
              <p>No patterns selected.</p>
            </div>
          {/if}
        </div>
      </div>
    </div>
    {#if isSave}
      <SavePanel
        name={nameInput}
        color={colorInput}
        displayedCount={saveDefaultCount}
        maxCount={saveMaxCount}
        isSpecSearch={saveIsSpec}
        specCandidates={saveSpecCandidates}
        busy={isSaving || isLoadingMore || isRankingBusy}
        error={saveError}
        on:save={handleSave}
        on:close={handleClose}
      />
    {/if}
    {#if showSavedMessage}
      <div class="saved-message">Saved successfully</div>
    {/if}
    <div
      class="container"
      style="margin-bottom: {showMulti ? '30px' : '70px'}; width: {showMulti
        ? ''
        : '100%'};"
    >
      {#if isOpen}
        <div class="introduction-background">
          <div class="introduction">
            <h2>Welcome to the CoAuthor visualization!</h2>
            <p>
              This platform allows you to explore the <b
                >human-AI collaborative writing process</b
              >
              using the
              <a href="https://coauthor.stanford.edu/" target="_blank"
                >CoAuthor dataset</a
              >. View how writers interacted with GPT-3, analyze AI-generated
              suggestions, and track text evolution in real time.
            </p>
            <p>
              Discover insights into <b>human-AI collaboration</b> and have fun!
            </p>
            <p>
              Want to use your own dataset?
              <a href=" " on:click={openDatasetHelp}> Check here!</a>
            </p>
            <button class="start-button" on:click={open2close}
              >Start Exploring</button
            >
          </div>
        </div>
      {/if}

      {#if currentView === "pattern-detail" && selectedPatternForDetail}
        <div style="margin-top: 70px;">
          <PatternDetailView
            pattern={selectedPatternForDetail}
            searchPatternSet={$searchPatternSet}
            {sessions}
            {chartRefs}
            {selectedDataset}
            on:back={handleBackFromDetail}
            on:apply-pattern={handleApplyPattern}
            on:edit-pattern={handleEditPattern}
            on:delete-pattern={handleDeletePattern}
            on:row-click={handlePatternDetailRowClick}
          >
            <svelte:fragment slot="refine">
              {#if selectedPatternForDetail.searchSpec?.mode === "spec"}
                <!-- Patterns saved before the ranking history existed can be viewed but not re-used. -->
                {#if selectedPatternForDetail.reproducibility && "rankingHistory" in selectedPatternForDetail.reproducibility}
                  <div style="margin-top: 8px;">
                    <button
                      type="button"
                      class="search-pattern-button"
                      title="Load this pattern's reference and specification into the search panel"
                      on:click={() => handleReusePattern(selectedPatternForDetail)}
                    >
                      Reuse in search
                    </button>
                  </div>
                {/if}
                <form class="refine-form" on:submit|preventDefault={handleRefine}>
                  <label for="refine-pattern">Refine pattern</label>
                  <textarea
                    id="refine-pattern"
                    bind:value={refineText}
                    placeholder="Describe what to change…"
                    disabled={Boolean(refineRequest || refineApply)}
                    rows="3"
                  ></textarea>
                  <button class="search-pattern-button" disabled={Boolean(refineRequest || refineApply) || !refineText.trim()}>
                    {refineRequest ? "Refining…" : "Refine"}
                  </button>
                  {#if refineError}
                    <div class="refine-error" role="alert">{refineError}</div>
                  {:else if refineMessage}
                    <div class="refine-notice" role="status">
                      <strong>Unable to apply change:</strong> {refineMessage}
                    </div>
                  {/if}
                  {#if refinePreview}
                    <div role="status">
                      {#if refinePreview.lines.length}
                        <ul>{#each refinePreview.lines as line}<li>{line}</li>{/each}</ul>
                        <button type="button" class="search-pattern-button" disabled={Boolean(refineRequest || refineApply)}
                          on:click={handleApplyRefine}>Apply and search</button>
                      {:else}
                        <p>No change.</p>
                      {/if}
                      <button type="button" class="search-pattern-button" disabled={Boolean(refineApply)}
                        on:click={() => { refinePreview = null; refineError = ""; }}>Cancel</button>
                    </div>
                  {/if}
                </form>
              {/if}
            </svelte:fragment>
          </PatternDetailView>
        </div>
      {:else}
        <div style="margin-top: 70px;" hidden={showMulti}>
          {#if $initData.length > 0}
              <div class="unified-table-container">
                <div class="unified-table-wrapper">
                  <table class="unified-sessions-table">
                    <thead>
                      <tr>
                        {#each Array(3) as _, colIndex}
                          <th
                            class="sortable-header"
                            class:disabled={selectedCategoryFilter}
                            on:click={() => handleSort("topic")}
                            style="min-width: 70px;"
                          >
                            <span style="cursor: pointer;">Topic</span>
                            <span class="sort-icon" style="cursor: pointer;"
                              >{getSortIcon("topic")}</span
                            >
                          </th>
                          <th
                            class="sortable-header"
                            on:click={() => handleSort("score")}
                            style="min-width: 90px;"
                          >
                            <span style="cursor: pointer;">Score</span>
                            <span class="sort-icon" style="cursor: pointer;"
                              >{getSortIcon("score")}</span
                            >
                          </th>
                          {#if showPatternColumn}
                            <th
                              class="sortable-header"
                              on:click={() => handleSort("pattern")}
                              style="min-width: 100px;"
                            >
                              <span style="cursor: pointer;">Pattern</span>
                              <span class="sort-icon" style="cursor: pointer;"
                                >{getSortIcon("pattern")}</span
                              >
                            </th>
                          {/if}
                          <th>Activity</th>
                          {#if colIndex < 2}
                            <th class="spacer" style="width: 8vw;"></th>
                          {/if}
                        {/each}
                      </tr>
                    </thead>
                    <tbody
                      aria-hidden="true"
                      style="
                        visibility:hidden;
                        pointer-events:none;
                      "
                    >
                      {#if vtVisibleRows && vtVisibleRows.length}
                        <tr
                          class="unified-session-row"
                          style="height:0; padding:0; border:0;"
                        >
                          {#each vtVisibleRows as group, colIndex}
                            <SessionCell
                              sessionData={group[0]}
                              {chartRefs}
                              onRowClick={handleRowClick}
                              onCategoryIconClick={handleCategoryIconClick}
                              {getPromptCode}
                              {getCategoryIcon}
                              scoreMax={scoreMaxOf(selectedDataset)}
                              {colIndex}
                              showPatterns={showPatternColumn}
                              patterns={$searchPatternSet}
                              {activePatternId}
                              on:pattern-click={handlePatternClick}
                              on:pattern-contextmenu={handlePatternContextMenu}
                              noRightBorder={true}
                            />
                          {/each}
                        </tr>
                      {/if}
                    </tbody>
                  </table>

                  <!-- Spacer to push rows below sticky header -->
                  <div
                    style="
                      height:{vtHeaderHeight}px;
                      margin-top:-1px;
                    "
                  ></div>

                  <!-- Tall pad to create correct scrollbar height -->
                  <div
                    bind:this={vtPadEl}
                    style="height:{Math.max(0, vtTotalRows * vtRowHeight - vtPadAdjust)}px;"
                  ></div>

                  <!-- Fixed overlay that actually renders only visible rows -->
                  <div
                    style="
                      position:fixed;
                      left:0;
                      right:0;
                      top:0;
                      z-index:2;
                      pointer-events:auto;
                      transform: translateY({vtOverlayY}px);
                      --vt-row-h:{vtRowHeight}px;

                      display: flex;
                      justify-content: center;
                    "
                  >
                    <table class="unified-sessions-table">
                      <thead
                        aria-hidden="true"
                        style="visibility:hidden; height:0; overflow:hidden; pointer-events:none;"
                      >
                        <tr>
                          {#each Array(3) as _, colIndex}
                            <th style="min-width:70px;"></th>
                            <th style="min-width:90px;"></th>
                            {#if showPatternColumn}
                              <th style="min-width:100px;"></th>
                            {/if}
                            <th></th>
                            {#if colIndex < 2}
                              <th class="spacer" style="width:8vw;"></th>
                            {/if}
                          {/each}
                        </tr>
                      </thead>
                      <tbody>
                        {#each Array(Math.ceil(Math.max(...vtVisibleRows.map((group) => group.length)))) as _, rowIndex (rowIndex + sortColumn + sortDirection)}
                          <tr
                            class="unified-session-row"
                            style="height: {vtRowHeight}px;"
                          >
                            {#each vtVisibleRows as group, colIndex}
                              <SessionCell
                                sessionData={group[rowIndex]}
                                {chartRefs}
                                onRowClick={handleRowClick}
                                onCategoryIconClick={handleCategoryIconClick}
                                {getPromptCode}
                                {getCategoryIcon}
                                scoreMax={scoreMaxOf(selectedDataset)}
                                {colIndex}
                                showPatterns={showPatternColumn}
                                patterns={$searchPatternSet}
                                {activePatternId}
                                on:pattern-click={handlePatternClick}
                                on:pattern-contextmenu={handlePatternContextMenu}
                              />
                            {/each}
                          </tr>
                        {/each}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
          {/if}
        </div>

        {#if showMulti}
          <!-- A reference from another dataset is shown in the search panel only. -->
          {#if $clickSession?.sessionId && !$clickSession.savedFromDataset}
            <div style="margin-top: 50px; margin-bottom: 0px;">
              {#if !loadedMap[$clickSession.sessionId]}
                <SkeletonLoading />
              {/if}
              <div class:hide={!loadedMap[$clickSession.sessionId]}>
                <div class="display-box">
                  <div class="content-box">
                    <div class="session-identifier">
                      <h3>
                        {#if sessions && sessions.find((s) => s.session_id === $clickSession.sessionId)}
                          {sessions.find(
                            (s) => s.session_id === $clickSession.sessionId,
                          ).prompt_code} - {$clickSession.sessionId}
                        {:else}
                          Session: {$clickSession.sessionId}
                        {/if}
                      </h3>
                    </div>
                    <div
                      class="session-summary"
                      id="summary-{$clickSession.sessionId}"
                    >
                      <div class="summary-container">
                        <div class="summary-item">
                          <div class="label">Total text</div>
                          <div class="value">
                            {$clickSession.summaryData
                              ?.totalProcessedCharacters || 0}
                          </div>
                          <div class="label">chars</div>
                        </div>

                        <div class="summary-item green">
                          <div class="label">Insertions</div>
                          <div class="value">
                            {$clickSession.summaryData?.totalInsertions || 0}
                          </div>
                          <div class="label">chars</div>
                        </div>

                        <div class="summary-item red">
                          <div class="label">Deletions</div>
                          <div class="value">
                            {$clickSession.summaryData?.totalDeletions || 0}
                          </div>
                          <div class="label">chars</div>
                        </div>

                        <div class="summary-item blue">
                          <div class="label">Suggestions</div>
                          <div class="value">
                            {$clickSession.summaryData?.totalSuggestions || 0}
                          </div>
                          <div class="label">total</div>
                        </div>
                      </div>
                    </div>
                    <div style="display: flex; justify-content: space-between;">
                      <div class="chart-container-split">
                        <!-- Left: BarChart (Semantic Similarity) -->
                        <div class="chart-section">
                          <!-- <h4 class="chart-title">
                          {(barChartAttributeConfig[barChartXAxis]?.label ||
                            barChartXAxis) +
                            " vs " +
                            (barChartAttributeConfig[barChartYAxis]?.label ||
                              barChartYAxis)}
                        </h4> -->
                          <div
                            class="chart-wrapper-independent"
                            role="application"
                            aria-label="Bar chart with pan and zoom"
                            on:wheel={handleChartZoom}
                            on:mousedown={handleBarChartMouseDown}
                            on:mousemove={handleBarChartMouseMove}
                            on:mouseup={handleBarChartMouseUp}
                            on:mouseleave={handleBarChartMouseUp}
                            style="cursor: {barDragState
                              ? 'grabbing'
                              : selectionMode
                                ? 'default'
                                : 'grab'}"
                          >
                            {#if $clickSession.similarityData && Object.keys(barChartAttributeConfig).length > 0}
                              <BarChartY
                                sessionId={$clickSession.sessionId}
                                similarityData={$clickSession.totalSimilarityData ||
                                  $clickSession.similarityData}
                                currentTime={$clickSession.currentTime +
                                  ($clickSession.segmentTimeOffset || 0)}
                                on:barSelected={(e) =>
                                  handleBarSelected(e, $clickSession.sessionId)}
                                on:barCleared={() =>
                                  handleBarCleared($clickSession.sessionId)}
                                {yScale}
                                {height}
                                xAxisField={barChartXAxis}
                                yAxisField={barChartYAxis}
                                bind:zoomTransform={
                                  zoomTransforms[$clickSession.sessionId]
                                }
                                {selectionMode}
                                bind:sharedSelection
                                on:selectionChanged={handleSelectionChanged}
                                on:selectionCleared={handleSelectionCleared}
                                bind:this={
                                  chartRefs[
                                    $clickSession.sessionId + "-barChart"
                                  ]
                                }
                                on:chartLoaded={handleChartLoaded}
                                bind:xScaleBarChartFactor
                              />
                            {/if}
                          </div>
                        </div>

                        <!-- Right: LineChart (Writing Progress) -->
                        <div class="chart-section">
                          <!-- <h4 class="chart-title">
                          {(lineChartAttributeConfig[lineChartXAxis]?.label ||
                            lineChartXAxis) +
                            " vs " +
                            (lineChartAttributeConfig[lineChartYAxis]?.label ||
                              lineChartYAxis)}
                        </h4> -->
                          <div
                            class="chart-wrapper-independent"
                            on:wheel={handleChartZoom}
                          >
                            <LineChart
                              sessionId={$clickSession.sessionId}
                              bind:this={chartRefs[$clickSession.sessionId]}
                              chartData={$clickSession.chartData}
                              similarityData={$clickSession.similarityData}
                              paragraphColor={$clickSession.paragraphColor}
                              on:pointSelected={(e) =>
                                handlePointSelected(e, $clickSession.sessionId)}
                              {yScale}
                              {height}
                              xAxisField={lineChartXAxis}
                              yAxisField={lineChartYAxis}
                              attributeConfig={lineChartAttributeConfig}
                              bind:zoomTransform={
                                zoomTransforms[$clickSession.sessionId]
                              }
                              selectionMode={false}
                              bind:sharedSelection
                              on:selectionChanged={handleSelectionChanged}
                              on:selectionCleared={handleSelectionCleared}
                              bind:xScaleLineChartFactor
                              bind:brushIsX
                            />
                          </div>

                          <!-- Brush toggle: Progress/Time -->
                          <!-- {#if selectionMode}
                          <div class="brush-toggle-container">
                            <span class="label" class:active={!brushIsX}
                              >Progress</span
                            >
                            <label
                              class="switch"
                              aria-label="Toggle brush axis"
                            >
                              <input type="checkbox" bind:checked={brushIsX} />
                              <span class="slider"></span>
                            </label>
                            <span class="label" class:active={brushIsX}
                              >Time</span
                            >
                          </div>
                        {/if} -->
                        </div>
                      </div>
                      <div>
                        <div
                          class="chart-explanation"
                          style="font-size: 12px; align-items: center; display: flex;"
                        >
                          <div style="display: flex;">
                            <span class="triangle-text-accept">▼</span> Accept AI suggestion
                          </div>
                          <div style="display: flex;">
                            <span class="triangle-text-reject">▼</span> Reject AI Suggestions
                          </div>
                          <div style="display: flex;">
                            <span class="user-line">●</span> User
                            <span class="api-line">●</span> AI
                          </div>
                        </div>
                        <!-- Chart Axis Controls -->
                        <div class="chart-axis-controls">
                          <!-- Block -->
                          <div class="axis-group">
                            <div class="axis-control-row">
                              <label class="axis-item">
                                <span class="control-label">Block X: </span>
                                <select bind:value={barChartXAxis}>
                                  {#each availableBarChartFields as field}
                                    <option value={field.key}
                                      >{field.label}</option
                                    >
                                  {/each}
                                </select>
                              </label>
                              <label class="axis-item">
                                <span class="control-label">Block Y: </span>
                                <select bind:value={barChartYAxis}>
                                  {#each availableBarChartFields as field}
                                    <option value={field.key}
                                      >{field.label}</option
                                    >
                                  {/each}
                                </select>
                              </label>
                            </div>
                          </div>

                          <!-- Event -->
                          <div class="axis-group">
                            <div class="axis-control-row">
                              <label class="axis-item">
                                <span class="control-label">Event X: </span>
                                <select bind:value={lineChartXAxis}>
                                  {#each availableLineChartFields as field}
                                    <option value={field.key}
                                      >{field.label}</option
                                    >
                                  {/each}
                                </select>
                              </label>
                              <label class="axis-item">
                                <span class="control-label">Event Y: </span>
                                <select bind:value={lineChartYAxis}>
                                  {#each availableLineChartFields as field}
                                    <option value={field.key}
                                      >{field.label}</option
                                    >
                                  {/each}
                                </select>
                              </label>
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                  <div
                    class="content-box"
                    style="height:65vh; width:35vw; margin-left: 20px;"
                  >
                    <div class="playback-row">
                      <div class="progress-container-new" style="width: 100%;">
                        <input
                          type="range"
                          class="progress-slider"
                          min="0"
                          max={$clickSession?.time100 || 1}
                          step="0.01"
                          bind:value={$clickSession.currentTime}
                          style={`--progress-ratio:${(
                            Math.min(
                              Math.max(
                                ($clickSession?.currentTime || 0) /
                                  ($clickSession?.time100 || 1 || 1),
                                0,
                              ),
                              1,
                            ) * 100
                          ).toFixed(2)}%;`}
                          on:input={handleScrub}
                          aria-label="Playback scrubber"
                        />
                        <span class="progress-label"
                          >{($clickSession?.currentTime || 0).toFixed(2)} mins</span
                        >
                      </div>
                      {#if $clickSession?.chartData?.length}
                        <div class="playback-panel">
                          <div class="playback-controls">
                            <button
                              class="icon-button"
                              on:click={stepBackward}
                              aria-label="Previous"
                            >
                              ⏮
                            </button>

                            <button
                              class="play-button"
                              on:click={togglePlayback}
                              aria-label="Play or pause"
                            >
                              {#if isPlaying}
                                ❚❚
                              {:else}
                                ▶
                              {/if}
                            </button>

                            <button
                              class="icon-button"
                              on:click={stepForward}
                              aria-label="Next"
                            >
                              ⏭
                            </button>
                          </div>

                          <div class="speed-controls">
                            {#each SPEED_OPTIONS as speed}
                              <button
                                class:selected={playbackSpeed === speed}
                                class="speed-pill"
                                on:click={() => (playbackSpeed = speed)}
                              >
                                {speed}×
                              </button>
                            {/each}
                          </div>
                        </div>
                      {/if}
                    </div>
                    <div class="scale-container">
                      <div class="scale" id="scale"></div>
                    </div>
                    <div class="text-container">
                      {#if $clickSession.textElements && $clickSession.textElements.length > 0}
                        {#each $clickSession.textElements as element, _}
                          <span
                            class="text-span"
                            class:block-highlight={element.highlighted}
                            style="color: {element.textColor};{element.highlighted &&
                            element.highlightColor
                              ? ` background-color: color-mix(in srgb, ${element.highlightColor} 16%, white);`
                              : ''}"
                          >
                            {element.text}
                          </span>
                        {/each}
                      {/if}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          {/if}
        {/if}
      {/if}
    </div>
  </header>
</div>

<!-- Confirm Dialog -->
<ConfirmDialog
  show={showDeleteConfirm}
  title="Delete Pattern"
  message={patternToDelete
    ? `Are you sure you want to delete pattern "${patternToDelete.name}"? This action cannot be undone.`
    : ""}
  confirmText="Delete"
  cancelText="Cancel"
  variant="danger"
  on:confirm={confirmDeletePattern}
  on:cancel={cancelDeletePattern}
/>

<!-- Edit Pattern Dialog -->
<EditPatternDialog
  show={showEditDialog}
  pattern={patternToEdit}
  on:save={handleEditSave}
  on:cancel={handleEditCancel}
/>

<!-- Color Settings Panel -->
<ColorSettingsPanel
  bind:show={showColorSettings}
  {knownSources}
  on:save={() => {
    // trigger all charts to re-render to reflect new colors
    initData.update((data) => [...data]);
  }}
  on:close={() => {
    showColorSettings = false;
  }}
/>

<style>
  :root {
    color-scheme: light !important;
    --progColor: hsl(6, 100%, 75%);
    --progHeight: 20px;
    --progBackgroundColor: hsl(6, 100%, 90%);
    --range-handle: #86cecb;
    --range-handle-focus: #137a7f;
  }

  .App {
    overflow-x: hidden;
  }

  * {
    font-family: "Roboto Condensed", sans-serif;
  }

  .container {
    /* width: 100%; */
    margin: 0 5px;
    display: flex;
    justify-content: center;
    padding: 0 10px;
  }

  .display-box {
    display: flex;
    justify-content: space-between;
    align-items: stretch;
    gap: 10px;
    border-radius: 15px;
    padding: 10px 10px 5px;
    box-shadow:
      0px 1px 5px rgba(0, 0, 0, 0.1),
      1px 1px 5px rgba(0, 0, 0, 0.1),
      -1px 1px 5px rgba(0, 0, 0, 0.1);
    font-size: 14px;
    white-space: pre-wrap;
    text-align: left;
    width: 100%;
    margin-top: 30px;
    box-sizing: border-box;
  }

  .content-box {
    flex: 1;
    display: flex;
    position: relative;
    flex-direction: column;
    height: auto;
    min-height: 500px;
    font-size: 14px;
    white-space: pre-wrap;
    text-align: left;
    padding: 15px;
  }

  .content-box:first-child::after {
    content: "";
    position: absolute;
    right: 0;
    top: 50%;
    transform: translateY(-50%);
    width: 1px;
    height: 50%;
    background: #e5e7eb;
  }

  .text-container {
    flex: 1;
    width: 100%;
    max-height: 100%;
    overflow-y: auto;
    scrollbar-gutter: stable;
    margin-top: 4px;
  }

  .text-span {
    display: inline;
  }

  .text-span.block-highlight {
    background-color: #fff2cc;
  }

  .progress-container {
    display: flex;
    justify-content: center;
    align-items: center;
    background-color: hsl(6, 100%, 90%);
    border-radius: 20px;
    color: white;
    width: fit-content;
    position: relative;
  }

  .progress-container span {
    background-color: transparent;
    position: absolute;
    z-index: 1;
    text-align: center;
    top: 10%;
  }

  /* New playback controls styles */
  .progress-container-new {
    display: flex;
    justify-content: center;
    align-items: center;
    width: 100%;
    position: relative;
  }

  .progress-slider {
    width: 100%;
    appearance: none;
    background: var(--progBackgroundColor);
    border-radius: 20px;
    height: var(--progHeight);
    outline: none;
    /* padding: 6px 0; */
    position: relative;
    z-index: 1;
  }

  .progress-slider::-webkit-slider-thumb {
    appearance: none;
    width: 20px;
    height: 20px;
    border-radius: 50%;
    background: #fff;
    cursor: pointer;
    border: 3px solid var(--progColor);
    box-shadow: 0 0 0 4px rgba(255, 255, 255, 0.35);
  }

  .progress-slider::-moz-range-thumb {
    width: 20px;
    height: 20px;
    border-radius: 50%;
    background: #fff;
    cursor: pointer;
    border: 3px solid var(--progColor);
    box-shadow: 0 0 0 4px rgba(255, 255, 255, 0.35);
  }

  .progress-slider::-webkit-slider-runnable-track {
    height: var(--progHeight);
    border-radius: 20px;
    background: linear-gradient(
      to right,
      var(--progColor) 0%,
      var(--progColor) var(--progress-ratio, 0%),
      var(--progBackgroundColor) var(--progress-ratio, 0%),
      var(--progBackgroundColor) 100%
    );
  }

  .progress-slider::-moz-range-track {
    height: var(--progHeight);
    border-radius: 20px;
    background: linear-gradient(
      to right,
      var(--progColor) 0%,
      var(--progColor) var(--progress-ratio, 0%),
      var(--progBackgroundColor) var(--progress-ratio, 0%),
      var(--progBackgroundColor) 100%
    );
  }

  .progress-label {
    position: absolute;
    z-index: 2;
    left: 50%;
    transform: translateX(-50%);
    color: #fff;
    font-weight: 700;
    pointer-events: none;
  }

  .playback-row {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .playback-controls {
    display: flex;
    align-items: center;
    gap: 8px;
    white-space: nowrap;
  }

  progress {
    width: 600px;
    appearance: none;
  }

  progress::-webkit-progress-value {
    height: var(--progHeight);
    border-radius: 20px;
    background: var(--progColor);
  }

  progress::-webkit-progress-bar {
    height: var(--progHeight);
    border-radius: 20px;
    background: var(--progBackgroundColor);
  }

  progress::-moz-progress-bar {
    height: var(--progHeight);
    border-radius: 20px;
    background: var(--progColor);
  }

  .session-identifier {
    padding: 6px 12px;
    border-radius: 4px;
    margin-bottom: 5px;
  }

  .session-identifier h3 {
    margin: 0;
    font-size: 14px;
    color: #333;
  }

  .summary-container {
    display: flex;
    /* justify-content: space-between; */
  }

  .session-summary {
    font-size: 12px;
    line-height: 1.1;
  }

  .brand-section {
    display: flex;
    align-items: flex-start;
    margin-left: 10px;
    margin-top: -5px;
  }

  .brand-content {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .brand-logo {
    display: flex;
    align-items: center;
    gap: 8px;
    font-weight: 600;
  }

  .ink-icon {
    width: 28px;
    height: 28px;
    filter: drop-shadow(0 2px 4px rgba(0, 0, 0, 0.1));
    border-radius: 4px;
  }

  .brand-name {
    font-size: 16px;
    font-weight: 700;
    color: #2563eb;
    letter-spacing: -0.5px;
    background: linear-gradient(135deg, #2563eb 0%, #7c3aed 100%);
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
    background-clip: text;
  }

  /* Search Box Styles */
  .search-input {
    transition: all 0.2s ease;
  }

  .search-input:focus {
    border-color: #2563eb !important;
    box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.1) !important;
  }

  .search-result-item:hover {
    background-color: #f8f9fa !important;
  }

  .search-result-item:last-child {
    border-bottom: none !important;
  }

  .refine-form {
    display: grid;
    gap: 8px;
    max-width: 420px;
    margin-top: 12px;
    color: #5f6368;
    font-size: 13px;
  }

  .refine-form textarea {
    box-sizing: border-box;
    border: 1px solid #ccc;
    border-radius: 4px;
    padding: 0.5rem;
    width: 100%;
    resize: vertical;
  }

  .refine-form button {
    justify-self: start;
  }

  .refine-error {
    color: #b71c1c;
    background: #fef2f2;
    border: 1px solid #fecaca;
    border-radius: 6px;
    padding: 8px 10px;
    font-size: 13px;
  }

  .refine-notice {
    color: #78350f;
    background: #fffbeb;
    border: 1px solid #fcd34d;
    border-radius: 6px;
    padding: 8px 10px;
    font-size: 13px;
    line-height: 1.45;
  }

  .chart-explanation {
    display: flex;
    flex-direction: column;
    gap: 6px;
    border: 1px solid #e0e0e0;
    border-radius: 10px;
    margin-top: 20px;
  }

  .chart-explanation span {
    margin-left: 7px;
  }

  .introduction-background {
    position: fixed;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    background: rgba(0, 0, 0, 0.5);
    display: flex;
    justify-content: center;
    align-items: center;
    z-index: 999;
  }

  .introduction {
    background: white;
    padding: 20px;
    border-radius: 10px;
    max-width: 500px;
    text-align: center;
    box-shadow: 0px 4px 10px rgba(0, 0, 0, 0.1);
  }

  .introduction h2 {
    margin-bottom: 10px;
  }

  nav {
    position: fixed;
    top: 0;
    width: 100%;
    background-color: white;
    padding: 0.5em 0;
    margin: 0px;
    box-shadow: 0 2px 5px rgba(0, 0, 0, 0.1);
    z-index: 600;
    left: 0;
    display: flex;
  }

  nav a {
    color: #333;
    text-decoration: none;
    margin: 0 1em;
    font-weight: 500;
    cursor: pointer;
  }

  thead {
    position: sticky;
    top: 0;
    background: white;
    z-index: 10;
    font-size: 14px;
  }

  table {
    width: 100%;
    border-collapse: collapse;
  }

  tbody tr {
    border-bottom: 1px solid #e0e0e0;
    display: table-row;
  }

  /* Chart axis controls */
  .chart-axis-controls {
    display: inline-grid;
    max-width: 700px;
    padding: 5px 10px 0;
    justify-content: start;
    align-content: start;
    margin: 0;
    row-gap: 12px;
    margin-top: 10px;
  }

  .axis-item {
    display: flex;
    flex-direction: column;
    gap: 4px;
    align-items: flex-start;
  }

  .axis-group {
    display: grid;
    row-gap: 6px;
  }

  .axis-control-row {
    display: grid;
    grid-auto-flow: column;
    grid-auto-columns: max-content;
    column-gap: 8px;
    justify-content: start;
  }
  .axis-control-row label {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
  }

  .control-label {
    white-space: nowrap;
    text-align: left;
  }

  .axis-control-row select {
    padding: 3px 8px;
    border: 1px solid #ccc;
    border-radius: 4px;
    font-size: 11px;
    background: white;
    cursor: pointer;
    min-width: 140px;
  }

  .axis-control-row select:hover {
    border-color: #999;
  }

  .axis-control-row select:focus {
    outline: none;
    border-color: #66c2a5;
    box-shadow: 0 0 0 2px rgba(102, 194, 165, 0.2);
  }

  /* New split layout for charts */
  .chart-container-split {
    display: grid;
    justify-content: flex-start;
    max-width: 700px;
    padding: 5px 10px 0;
    /* margin: 0 auto; */
  }

  .chart-section {
    display: flex;
    flex-direction: column;
    /* border: 1px solid #e0e0e0; */
    border-radius: 8px;
    padding: 10px;
    /* background: #fafafa; */
  }

  .chart-wrapper-independent {
    display: flex;
    justify-content: center;
    align-items: center;
    overflow: visible;
  }

  .pattern-search-panel {
    position: fixed;
    top: 70px;
    right: 20px;
    width: 500px;
    max-height: calc(100vh - 100px);
    background-color: white;
    border-radius: 8px;
    box-shadow: 0 0 20px rgba(0, 0, 0, 0.2);
    overflow: auto;
    z-index: 500;
    display: flex;
    flex-direction: column;
  }

  .pattern-panel-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 12px 16px;
    background-color: #f8f9fa;
    border-bottom: 1px solid #e0e0e0;
    position: sticky;
    top: 0;
  }

  .pattern-panel-header h3 {
    margin: 0;
    font-size: 16px;
    color: #202124;
  }

  .pattern-panel-content {
    padding: 16px;
    overflow-y: auto;
  }

  .pattern-instructions {
    padding-bottom: 12px;
    margin-bottom: 12px;
    border-bottom: 1px solid #e0e0e0;
    color: #5f6368;
    font-size: 14px;
  }

  .pattern-results-summary h4 {
    margin: 0 0 12px 0;
    font-size: 15px;
    color: #202124;
  }

  .pattern-item {
    background-color: #f8f9fa;
    border-radius: 6px;
    padding: 12px;
    margin-bottom: 12px;
  }

  .pattern-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 8px;
  }

  .pattern-header h5 {
    margin: 0;
    font-size: 12px;
    color: #202124;
  }

  .pattern-chart-preview.small-preview {
    width: 190px;
    height: 160px;
  }

  .pattern-details {
    font-size: 13px;
    color: #5f6368;
    margin-bottom: 10px;
  }

  .pattern-chart-preview {
    height: 120px;
    border: 1px solid #e0e0e0;
    border-radius: 4px;
    margin-top: 10px;
    background-color: white;
  }

  .no-patterns-selected {
    color: #5f6368;
    font-size: 14px;
    padding: 16px;
    text-align: center;
    background-color: #f8f9fa;
    border-radius: 6px;
  }

  .hide {
    display: none;
  }

  :global(.rangeSlider) {
    font-size: 4px;
    width: 100px;
  }

  :global(.rangeFloat) {
    font-size: 12px !important;
    opacity: 1 !important;
    background-color: transparent !important;
    color: #99a2a2 !important;
    top: 0 !important;
  }

  .search-result-container {
    transition: background-color 0.2s ease;
    border-radius: 8px;
    margin-top: 10px;
    margin-bottom: 10px;
    cursor: pointer;
  }

  .search-result-container:hover {
    background-color: #e0e0e0;
  }

  .unified-sessions-table {
    width: 80vw;
  }

  .hidden {
    display: none;
  }

  .no-patterns-message {
    padding: 20px;
    text-align: center;
    color: #6b7280;
    font-size: 14px;
    background-color: #f9fafb;
    border-radius: 8px;
    margin-bottom: 10px;
  }

  /* Loading state styles */
  .search-pattern-button.loading {
    opacity: 0.7;
    cursor: not-allowed;
    position: relative;
  }

  .loading-spinner {
    display: inline-block;
    width: 16px;
    height: 16px;
    border: 2px solid transparent;
    border-top: 2px solid currentColor;
    border-radius: 50%;
    animation: spin 1s linear infinite;
    margin-right: 8px;
  }

  @keyframes spin {
    0% {
      transform: rotate(0deg);
    }
    100% {
      transform: rotate(360deg);
    }
  }

  .search-pattern-button:disabled {
    opacity: 0.7;
    cursor: not-allowed;
  }

  /* Export dropdown styles */
  /* CSS caret instead of a ▼ character, whose fallback font made the button taller */
  .export-dropdown .caret {
    display: inline-block;
    margin-left: 4px;
    vertical-align: middle;
    border-left: 4px solid transparent;
    border-right: 4px solid transparent;
    border-top: 5px solid currentColor;
  }

  .export-dropdown {
    position: relative;
    display: inline-block;
  }

  .export-menu {
    position: fixed;
    background: white;
    border: 2px solid #137a7f;
    border-radius: 8px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
    z-index: 9999;
    min-width: 300px;
    max-width: 400px;
    overflow-y: auto;
    background-color: #ffffff;
  }

  .export-option {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    padding: 16px 20px;
    border: none;
    background: none;
    text-align: left;
    cursor: pointer;
    font-size: 14px;
    font-weight: 500;
    transition: background-color 0.2s ease;
    border-radius: 0;
    color: #333;
  }

  .export-option:first-child {
    border-top-left-radius: 8px;
    border-top-right-radius: 8px;
  }

  .export-option:last-child {
    border-bottom-left-radius: 8px;
    border-bottom-right-radius: 8px;
  }

  .export-option:hover {
    background-color: #f5f5f5;
  }

  .export-divider {
    padding: 12px 20px;
    font-size: 12px;
    font-weight: 700;
    color: #666;
    background-color: #f9f9f9;
    border-top: 1px solid #eee;
    border-bottom: 1px solid #eee;
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }

  .pattern-export {
    font-size: 12px;
  }

  .pattern-color {
    width: 16px;
    height: 16px;
    border-radius: 4px;
    display: inline-block;
    flex-shrink: 0;
    border: 1px solid rgba(0, 0, 0, 0.1);
  }

  .export-no-patterns {
    padding: 16px;
    color: #666;
    font-size: 12px;
    text-align: left;
    font-style: italic;
    border-top: 1px solid #eee;
  }

  .export-no-patterns small {
    color: #999;
    font-size: 10px;
    display: block;
    margin-top: 4px;
  }

  .other-dataset-pattern {
    display: block;
    margin-left: 8px;
    margin-top: 2px;
    color: #777;
  }

  .topic-filter-title {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-left: 10px;
    padding: 2px 8px;
    border: none;
    background: none;
    font-size: 15px;
    font-weight: 600;
    color: #555;
    cursor: pointer;
    border-radius: 4px;
  }

  .topic-filter-title:hover {
    background-color: rgba(0, 0, 0, 0.05);
  }

  .sortable-header.disabled {
    opacity: 0.6;
    pointer-events: none;
  }

  .sortable-header.disabled span {
    color: #999 !important;
  }

  /* ✓ and × share one size, weight and hit area so they read as a pair. */
  .search-result-container .close-button {
    font-size: 18px;
    font-weight: 600;
    line-height: 1;
    width: 26px;
    height: 26px;
  }

  .keep-button.kept {
    color: #137a7f;
    background-color: #e6f4f4;
    font-weight: 700;
  }
</style>
