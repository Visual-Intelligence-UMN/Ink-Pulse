<script lang="ts">
  import { createEventDispatcher, afterUpdate, onMount } from "svelte";
  import * as d3 from "d3";
  import { point } from "drizzle-orm/pg-core";

  export let chartData: any[] = [];
  export let paragraphColor: any[] = [];
  export let selectionMode: boolean = false;
  export let sharedSelection;
  export let xScaleLineChartFactor: number;
  export let similarityData: any[] = [];
  export let xAxisField = "time"; // Add：new X axis feature
  export let yAxisField = "progress"; // Add：new Y axis feature
  export let sessionId;
  const TREND_THRESHOLD = 5;
  // console.log("id", sessionId);

  type ChartEvents = {
    pointSelected: {
      time: number;
      percentage: number;
      currentText: string;
      currentColor: string[];
    };
    selectionChanged: {
      range: {
        sc: { min: number; max: number };
        progress: { min: number; max: number };
      };
      dataRange: {
        scRange: { min: number; max: number };
        progressRange: { min: number; max: number };
        timeRange: { min: number; max: number };
        sc: { sc: number[] };
      };
      data: any[];
      wholeData: any[];
      sessionId: string | null;
      sources: string[];
      selectionSource: string | null;
    };
    selectionCleared: {
      sessionId: string | null;
    };
  };
  const dispatch = createEventDispatcher<ChartEvents>();

  let svgContainer: SVGSVGElement;
  let width = 300;
  export let height;
  const margin = { top: 20, right: 0, bottom: 30, left: 50 };

  let xScale: any;
  export let yScale;
  let newYScale: any;
  export let zoomTransform = d3.zoomIdentity;
  let ZoomTransformIsInteral = d3.zoomIdentity;

  let selectedPoint: any = null;
  let hoveredPoint: any = null;

  let zoom: any = null;
  let xAxisG: SVGGElement;
  let yAxisG: SVGGElement;

  const chartWidth = width - margin.left - margin.right;
  const chartHeight = height - margin.top - margin.bottom;
  let brushGroup: any = null;
  let brushY: any = null;
  let brushX: any = null;
  export let brushIsX: boolean = false;

  let processedData: any[] = [];
  let xDomain: [number, number] = [0, 1];
  let yDomain: [number, number] = [0, 1];

  // attribute config for the chart (from parent or use default)
  export let attributeConfig: any = {
    time: {
      label: "Time (min)",
      getValue: (item: any) => item.time,
      domain: null,
    },
    progress: {
      label: "Writing Length",
      getValue: (item: any) => item.percentage,
      domain: [0, 100],
    },
  };

  $: if (brushGroup && brushX && brushY) {
    if (brushIsX) {
      brushGroup.call(brushY.move, null);
      brushGroup.call(brushX);
    } else {
      brushGroup.call(brushX.move, null);
      brushGroup.call(brushY);
    }
  }

  let insidePoints = [];
  $: allBlocks = matchPointsWithSimilarity(insidePoints, similarityData);
  $: allBars = handleLine2Bar(allBlocks);

  onMount(() => {
    initBrushes();
    renderChart();
  });

  // $: {
  //   if (brushGroup && brushX && brushY) {
  //     if (!selectionMode) {
  //       brushGroup.call(brushX.move, null);
  //       brushGroup.call(brushY.move, null);
  //       brushGroup.select(".overlay").style("pointer-events", "none");
  //     } else {
  //       brushGroup.select(".overlay").style("pointer-events", "all");
  //       if (
  //         sharedSelection &&
  //         sharedSelection.selectionSource != "lineChart_y" &&
  //         sharedSelection.selectionSource != "lineChart_x"
  //       ) {
  //         brushGroup.select(".selection").style("display", "none");
  //       } else {
  //         brushGroup.select(".selection").style("display", null);
  //       }
  //     }
  //   }
  // }

  $: if (brushGroup && brushX && brushY) {
    if (!selectionMode) {
      brushGroup.call(brushX.move, null);
      brushGroup.call(brushY.move, null);
      brushGroup.select(".overlay").style("pointer-events", "none");
    } else {
      brushGroup.select(".overlay").style("pointer-events", "all");

      if (brushIsX) {
        brushGroup.call(brushX);
      } else {
        brushGroup.call(brushY);
      }
    }
  }

  // $: if (brushGroup && zoomTransform) {
  //   brushGroup.select(".selection").style("display", "none");
  // }

  $: if (!zoomTransform) {
    zoomTransform = d3.zoomIdentity;
  }

  $: if (xAxisField && yAxisField && chartData.length) {
    renderChart();
  }

  $: if (chartData.length) {
    renderChart();
  }

  function getCircleOpacity(d, sel = sharedSelection) {
    if (!selectionMode && sel?.selectionSource !== "searchResult") {
      // original logic
      return selectedPoint === d || hoveredPoint === d ? 1 : d.opacity;
    }

    if (!sel) {
      // selectionMode active but no brush yet
      return 1;
    }

    // general format: check field matching
    if (
      sel.xMin !== undefined &&
      sel.xMax !== undefined &&
      sel.xField
    ) {
      // X selection
      if (sel.xField === xAxisField) {
        const xVal = getXValue(d);
        const inRange =
          xVal >= sel.xMin && xVal <= sel.xMax;
        return inRange ? 1 : 0.01;
      }
    }

    if (
      sel.yMin !== undefined &&
      sel.yMax !== undefined &&
      sel.yField
    ) {
      // Y axis selection
      if (sel.yField === yAxisField) {
        const yVal = getYValue(d);
        const inRange =
          yVal >= sel.yMin && yVal <= sel.yMax;
        return inRange ? 1 : 0.01;
      }
    }

    // backward compatibility: time-based selection
    if (
      sel.selectionSource === "lineChart_x" &&
      sel.timeMin !== undefined &&
      sel.timeMax !== undefined
    ) {
      const { timeMin, timeMax } = sel;
      const inTimeRange = d.time >= timeMin && d.time <= timeMax;
      return inTimeRange ? 1 : 0.01;
    }

    // backward compatibility: progress-based selection
    if (
      sel.progressMin !== undefined &&
      sel.progressMax !== undefined
    ) {
      const { progressMin, progressMax } = sel;
      const inProgressRange =
        d.percentage >= progressMin && d.percentage <= progressMax;
      return inProgressRange ? 1 : 0.01;
    }

    return 1;
  }

  function matchPointsWithSimilarity(points: any[], similarityData: any[]) {
    if (!similarityData || !similarityData.length) return [];
    return similarityData
      .map((segment) => {
        const ptsInSegment = points
          .filter(
            (p) =>
              p.percentage >= segment.start_progress * 100 &&
              p.percentage <= segment.end_progress * 100,
          )
          .map((p) => ({
            ...p,
            residual_vector_norm: segment.residual_vector_norm ?? 0,
          }));
        return ptsInSegment;
      })
      .filter((arr) => arr.length > 0);
  }

  function handleLine2Bar(blocks: any[][]) {
    if (!blocks || !blocks.length) return [];
    const result: any[] = [];
    for (const block of blocks) {
      if (!block.length) continue;
      let currentBar: any[] = [block[0]];
      let stableTrend = 0;
      let candidateTrend = 0;
      let candidateCount = 0;
      for (let i = 1; i < block.length; i++) {
        const p = block[i];
        const prev = block[i - 1];
        const progress = p.percentage ?? 0;
        const prevProgress = prev.percentage ?? 0;
        let trend = 0;
        if (progress > prevProgress) trend = 1;
        else if (progress < prevProgress) trend = -1;
        let trendChanged = false;
        if (stableTrend === 0) {
          stableTrend = trend;
        } else if (trend === stableTrend || trend === 0) {
          candidateTrend = 0;
          candidateCount = 0;
        } else {
          if (trend === candidateTrend) {
            candidateCount++;
          } else {
            candidateTrend = trend;
            candidateCount = 1;
          }
          if (candidateCount >= TREND_THRESHOLD) {
            trendChanged = true;
            stableTrend = candidateTrend;
            candidateTrend = 0;
            candidateCount = 0;
          }
        }
        if (trendChanged) {
          result.push({
            source: currentBar[0].eventSource,
            start_progress: currentBar[0].percentage ?? 0,
            end_progress: currentBar[currentBar.length - 1].percentage ?? 0,
            start_time: currentBar[0].time ?? 0,
            end_time: currentBar[currentBar.length - 1].time ?? 0,
            last_event_time: currentBar[currentBar.length - 1].time ?? 0,
            residual_vector_norm:
              currentBar[currentBar.length - 1].residual_vector_norm ?? 0,
          });
          currentBar = [];
        }
        currentBar.push(p);
      }
      if (currentBar.length) {
        result.push({
          source: currentBar[0].eventSource,
          start_progress: currentBar[0].percentage ?? 0,
          end_progress: currentBar[currentBar.length - 1].percentage ?? 0,
          start_time: currentBar[0].time ?? 0,
          end_time: currentBar[currentBar.length - 1].time ?? 0,
          last_event_time: currentBar[currentBar.length - 1].time ?? 0,
          residual_vector_norm:
            currentBar[currentBar.length - 1].residual_vector_norm ?? 0,
        });
      }
    }

    // console.log("num: ", result.length);

    return result;
  }

  function initBrushes() {
    brushY = d3
      .brushY()
      .extent([
        [0, 0],
        [chartWidth, chartHeight],
      ])
      .on("start brush end", (event: any) => {
        if (event.sourceEvent) event.sourceEvent.stopPropagation();
      })
      .on("end", brushedY);

    brushX = d3
      .brushX()
      .extent([
        [0, 0],
        [chartWidth, chartHeight],
      ])
      .on("start brush end", (event: any) => {
        if (event.sourceEvent) event.sourceEvent.stopPropagation();
      })
      .on("end", brushedX);
  }

  function buildProcessedData() {
    const xConfig = attributeConfig[xAxisField];
    const yConfig = attributeConfig[yAxisField];

    processedData = chartData.map((item, i) => ({
      ...item,
      index: item.index ?? i,
      xValue: xConfig?.getValue(item) ?? 0,
      yValue: yConfig?.getValue(item) ?? 0,
    }));
  }

  function buildScales() {
    const xConfig = attributeConfig[xAxisField];
    const yConfig = attributeConfig[yAxisField];

    // dynamicly calculate X axis's domain
    let nextXDomain = xConfig.domain;
    if (!nextXDomain) {
      const xValues = processedData.map((d) => d.xValue);
      const minX = Math.min(...xValues);
      const maxX = Math.max(...xValues);
      nextXDomain = [minX, maxX];
    }

    // dynamicly calculate Y axis's domain
    let nextYDomain = yConfig.domain;
    if (!nextYDomain) {
      const yValues = processedData.map((d) => d.yValue);
      const minY = Math.min(...yValues);
      const maxY = Math.max(...yValues);
      nextYDomain = [minY, maxY];
    }

    xDomain = nextXDomain;
    yDomain = nextYDomain;

    xScale = d3.scaleLinear().domain(xDomain).range([0, chartWidth]);

    xScaleLineChartFactor =
      chartWidth /
      ((xDomain[1] - xDomain[0]) * (xAxisField === "time" ? 60 : 1));

    // keep the initial external yScale for progress if needed
    if (yAxisField === "progress" && yScale) {
      newYScale = yScale.copy ? yScale.copy() : yScale;
    } else {
      newYScale = d3.scaleLinear().domain(yDomain).range([chartHeight, 0]);
    }
  }

  function renderChart() {
    if (!chartData?.length) return;
    if (!svgContainer) return;

    buildProcessedData();
    buildScales();
    updateAxes();
    bindZoom();
    refreshBrushLayer();
  }

  function refreshBrushLayer() {
    if (!svgContainer) return;

    const plot = d3
      .select(svgContainer)
      .select("g")
      .select('g[clip-path="url(#clip)"]');

    if (plot.empty()) return;

    if (!brushGroup || brushGroup.empty()) {
      brushGroup = plot.append("g").attr("class", "brush");
    }

    if (brushIsX) {
      brushGroup.call(brushX);
    } else {
      brushGroup.call(brushY);
    }

    if (!selectionMode) {
      brushGroup.call(brushX.move, null);
      brushGroup.call(brushY.move, null);
      brushGroup.select(".overlay")?.style("pointer-events", "none");
    } else {
      brushGroup.select(".overlay")?.style("pointer-events", "all");
    }
  }

  function bindZoom() {
    zoom = d3
      .zoom()
      .scaleExtent([1, 5])
      .translateExtent([
        [0, 0],
        [width, height],
      ])
      .on("zoom", (event) => {
        let transform = event.transform;
        const maxTranslateY = 0;
        const minTranslateY =
          -(height - margin.top - margin.bottom) * (transform.k - 1);
        const clampedY = Math.max(
          minTranslateY,
          Math.min(transform.y, maxTranslateY),
        );
        zoomTransform = d3.zoomIdentity
          .translate(transform.x, clampedY)
          .scale(transform.k);
        ZoomTransformIsInteral = zoomTransform;
        updateAxes();
      });

    d3.select(svgContainer).call(zoom);
  }

  function brushedY(event) {
    // Closing the search panel clears the brush in code; that must not wipe a marked search result.
    if (!event.selection && !event.sourceEvent && sharedSelection?.selectionSource === "searchResult") return;
    if (!event.selection) {
      sharedSelection = null;
      dispatch("selectionCleared", { sessionId: null });
      return;
    }

    const [y0, y1] = event.selection;
    const zx = zoomTransform.rescaleX(xScale);
    const zy = zoomTransform.rescaleY(newYScale);

    const x0 = 0;
    const x1 = chartWidth;

    insidePoints = processedData.filter((d) => {
      const px = zx(d.xValue);
      const py = zy(d.yValue);
      return px >= x0 && px <= x1 && py >= y0 && py <= y1;
    });

    if (!insidePoints.length) {
      sharedSelection = null;
      dispatch("selectionCleared", { sessionId: null });
      return;
    }

    const matchedPoints = insidePoints
      .map((d) => {
        const matchedSim = similarityData.find(
          (s) =>
            s.start_progress * 100 <= d.percentage &&
            s.end_progress * 100 >= d.percentage,
        );

        if (!matchedSim) return null;

        return {
          ...d,
          residual_vector_norm: matchedSim.residual_vector_norm,
        };
      })
      .filter((d) => d !== null);

    // console.log("points", matchedPoints)
    // console.log("converted points", handleLine2Bar(matchedPoints))

    const yMin = d3.min(insidePoints, (d) => d.yValue);
    const yMax = d3.max(insidePoints, (d) => d.yValue);
    const scValues = matchedPoints.map((d) => d.residual_vector_norm || 0);
    const scMin = d3.min(scValues) || 0;
    const scMax = d3.max(scValues) || 1;
    // const sources = insidePoints.map((d) => d.source || "user");
    const tMin = d3.min(insidePoints, (d) => d.time);
    const tMax = d3.max(insidePoints, (d) => d.time);

    sharedSelection = {
      yMin,
      yMax,
      yField: yAxisField,
      xField: xAxisField,
      selectionSource: "lineChart_y",
      progressMin: yAxisField === "progress" ? yMin : null,
      progressMax: yAxisField === "progress" ? yMax : null,
      timeMin: yAxisField === "time" ? yMin : null,
      timeMax: yAxisField === "time" ? yMax : null,
    };

    const blocks = matchPointsWithSimilarity(insidePoints, similarityData);
    const selectedBars = handleLine2Bar(blocks);
    const barSources = selectedBars.map((d) => d.source);

    // dispatch("selectionChanged", {
    //   range: {
    //     sc: { min: scMin, max: scMax },
    //     progress: { min: yMin, max: yMax },
    //   },
    //   dataRange: {
    //     scRange: { min: scMin, max: scMax },
    //     progressRange: { min: yMin, max: yMax },
    //     timeRange: { min: tMin, max: tMax },
    //     sc: { sc: scValues },
    //   },
    //   data: insidePoints,
    //   wholeData: chartData,
    //   sessionId: null,
    //   sources: sources,
    //   selectionSource: "lineChart_y",
    // });

    dispatch("selectionChanged", {
      range: {
        sc: { min: scMin, max: scMax },
        progress: { min: yMin, max: yMax },
      },
      dataRange: {
        scRange: { min: scMin, max: scMax },
        progressRange: { min: yMin, max: yMax },
        timeRange: { min: tMin, max: tMax },
        sc: { sc: scValues },
      },
      data: selectedBars,
      wholeData: allBars,
      sessionId: sessionId,
      sources: barSources,
      selectionSource: "lineChart_y",
    });
  }

  function brushedX(event) {
    if (!event.selection && !event.sourceEvent && sharedSelection?.selectionSource === "searchResult") return;
    if (!event.selection) {
      sharedSelection = null;
      dispatch("selectionCleared", { sessionId: null });
      return;
    }

    const [x0, x1] = event.selection;
    const zx = zoomTransform.rescaleX(xScale);

    const xMin = zx.invert(x0);
    const xMax = zx.invert(x1);
    insidePoints = processedData.filter((d) => {
      const xVal = d.xValue;
      return xVal >= xMin && xVal <= xMax;
    });

    if (!insidePoints.length) {
      sharedSelection = null;
      dispatch("selectionCleared", { sessionId: null });
      return;
    }

    const matchedPoints = insidePoints
      .map((d) => {
        const matchedSim = similarityData.find(
          (s) =>
            s.start_progress * 100 <= d.percentage &&
            s.end_progress * 100 >= d.percentage,
        );

        if (!matchedSim) return null;

        return {
          ...d,
          residual_vector_norm: matchedSim.residual_vector_norm,
        };
      })
      .filter((d) => d !== null);

    const scValues = matchedPoints.map((d) => d.residual_vector_norm || 0);
    const scMin = d3.min(scValues) || 0;
    const scMax = d3.max(scValues) || 1;

    const progressMin = d3.min(insidePoints, (d) => d.percentage);
    const progressMax = d3.max(insidePoints, (d) => d.percentage);
    // const sources = insidePoints.map((d) => d.source || "user");
    const timeMin = d3.min(insidePoints, (d) => d.time);
    const timeMax = d3.max(insidePoints, (d) => d.time);

    sharedSelection = {
      xMin,
      xMax,
      xField: xAxisField,
      yField: yAxisField,
      selectionSource: "lineChart_x",
      progressMin: xAxisField === "progress" ? xMin : progressMin,
      progressMax: xAxisField === "progress" ? xMax : progressMax,
      timeMin: xAxisField === "time" ? xMin : timeMin,
      timeMax: xAxisField === "time" ? xMax : timeMax,
    };

    const blocks = matchPointsWithSimilarity(insidePoints, similarityData);
    const selectedBars = handleLine2Bar(blocks);
    const barSources = selectedBars.map((d) => d.source);

    // dispatch("selectionChanged", {
    //   range: {
    //     sc: { min: scMin, max: scMax },
    //     progress: { min: progressMin, max: progressMax },
    //   },
    //   dataRange: {
    //     scRange: { min: scMin, max: scMax },
    //     progressRange: { min: progressMin, max: progressMax },
    //     timeRange: { min: timeMin, max: timeMax },
    //     sc: { sc: scValues },
    //   },
    //   data: insidePoints,
    //   wholeData: chartData,
    //   sessionId: null,
    //   sources: sources,
    //   selectionSource: "lineChart_x",
    // });

    dispatch("selectionChanged", {
      range: {
        sc: { min: scMin, max: scMax },
        progress: { min: progressMin, max: progressMax },
      },
      dataRange: {
        scRange: { min: scMin, max: scMax },
        progressRange: { min: progressMin, max: progressMax },
        timeRange: { min: timeMin, max: timeMax },
        sc: { sc: scValues },
      },
      data: selectedBars,
      wholeData: allBars,
      sessionId: sessionId,
      sources: barSources,
      selectionSource: "lineChart_x",
    });
  }

  export function resetZoom() {
    d3.select(svgContainer)
      .transition()
      .duration(750)
      .call(zoom.transform, d3.zoomIdentity);
  }

  // $: if (zoom) {
  //   console.log("zoomTransform:", zoomTransform);
  // }

  // helper code for handling zooming from outside the component
  // When getting a zoomTransform from outside the component with only y and k values,
  // x value is calculated based on the data points that have closest y value to the zoomTransform.y.

  $: if (zoomTransform && ZoomTransformIsInteral.k !== zoomTransform.k) {
    // console.log("zooming:", zoomTransform);

    if (ZoomTransformIsInteral.k !== zoomTransform.k) {
      const centerY =
        (zoomTransform.y - ZoomTransformIsInteral.y) /
        (ZoomTransformIsInteral.k - zoomTransform.k);

      const point = findPointAtY(centerY);

      let { x } = point;
      const centerX =
        x * (ZoomTransformIsInteral.k - zoomTransform.k) +
        ZoomTransformIsInteral.x;
      const maxTranslateX = 0;
      const minTranslateX =
        -(width - margin.left - margin.right) * (zoomTransform.k - 1);
      const clampedY = Math.max(
        minTranslateX,
        Math.min(centerX, maxTranslateX),
      );
      zoomTransform.x = clampedY;
      ZoomTransformIsInteral = zoomTransform;
      if (svgContainer && zoom) {
        d3.select(svgContainer).call(zoom.transform, zoomTransform);
      }
      updateAxes();
    }
  }

  afterUpdate(() => {
    if (svgContainer && zoom) {
      d3.select(svgContainer).call(zoom);
    }
  });

  function findPointAtY(yCoordinate: number) {
    let closestPoint = null;
    let minDistance = Infinity;

    for (const d of processedData) {
      const scaledYValue = scaledY(d.yValue);
      const distance = Math.abs(scaledYValue - yCoordinate);

      if (distance < minDistance) {
        minDistance = distance;
        closestPoint = d;
      }
    }

    if (closestPoint) {
      const x = scaledX(closestPoint.xValue);
      const y = scaledY(closestPoint.yValue);
      return { x, y };
    }

    return null;
  }

  function updateAxes() {
    if (!xScale || !newYScale || !xAxisG || !yAxisG) return;

    const xAxis = d3.axisBottom(zoomTransform.rescaleX(xScale)).ticks(5);
    const yAxis = d3.axisLeft(zoomTransform.rescaleY(newYScale)).ticks(5);

    d3.select(xAxisG).call(xAxis);
    d3.select(yAxisG).call(yAxis);

    const ticks = d3.select(xAxisG).selectAll(".tick text");
    ticks
      .filter((_, i) => i === 0)
      .attr("text-anchor", "start")
      .attr("dx", "0.01em");
  }

  function handlePointClick(d) {
    selectedPoint = selectedPoint === d ? null : d;
    dispatch("pointSelected", d);
  }

  function scaledX(val) {
    return xScale ? xScale(val) : 0;
  }

  function scaledY(val) {
    return newYScale ? newYScale(val) : 0;
  }

  // Several suggestion requests can land on (almost) the same pixel (e.g. a burst of requests before one
  // is accepted). Nudge the earlier ones left by a tiny step so the overlap stays visible; the last one
  // (usually the accepted, white one) keeps its position and is drawn on top.
  const OVERLAP_PX = 4;
  const OVERLAP_STEP = 1;
  function suggestionMarkers(data, zt, _xScale, _yScale) {
    const out = data
      .filter((d) => d.isSuggestionOpen)
      .map((d) => ({
        d,
        dx: 0,
        px: zt.applyX(scaledX(d.xValue)),
        py: zt.applyY(scaledY(d.yValue)),
      }));
    let start = 0;
    for (let i = 1; i <= out.length; i++) {
      const sameSpot =
        i < out.length &&
        Math.abs(out[i].px - out[i - 1].px) < OVERLAP_PX &&
        Math.abs(out[i].py - out[i - 1].py) < OVERLAP_PX;
      if (!sameSpot) {
        for (let k = start; k < i; k++) out[k].dx = (k - (i - 1)) * OVERLAP_STEP;
        start = i;
      }
    }
    return out;
  }

  // dynamicly get point's X/Y value
  function getXValue(d: any) {
    return attributeConfig[xAxisField]?.getValue(d) ?? 0;
  }

  function getYValue(d: any) {
    return attributeConfig[yAxisField]?.getValue(d) ?? 0;
  }
</script>

<svg bind:this={svgContainer} {width} {height} style="vertical-align: top">
  <defs>
    <clipPath id="clip">
      <rect
        x="0"
        y="0"
        width={width - margin.left - margin.right}
        height={height - margin.top - margin.bottom}
      />
    </clipPath>
  </defs>

  <g transform={`translate(${margin.left},${margin.top})`}>
    <g clip-path="url(#clip)">
      <!-- {#each paragraphColor as d}
        <rect
          x={zoomTransform.applyX(scaledX(d.xMin))}
          width={zoomTransform.k * (scaledX(d.xMax) - scaledX(d.xMin))}
          y={zoomTransform.applyY(scaledY(d.yMax))}
          height={zoomTransform.k * (scaledY(d.yMin) - scaledY(d.yMax))}
          fill={d.backgroundColor}
        />
      {/each} -->

      <g>
        {#each processedData.filter((d) => !d.isSuggestionOpen) as d (d.index)}
          <circle
            cx={zoomTransform.applyX(scaledX(d.xValue))}
            cy={zoomTransform.applyY(scaledY(d.yValue))}
            r={selectedPoint?.index === d.index
              ? 5
              : hoveredPoint?.index === d.index
                ? 5
                : 2}
            fill={d.color}
            opacity={getCircleOpacity(d, sharedSelection)}
            on:click={() => handlePointClick(d)}
            on:mouseover={() => (hoveredPoint = d)}
            on:mouseout={() => (hoveredPoint = null)}
            style="cursor: pointer;"
          />
        {/each}

        {#each suggestionMarkers(processedData, zoomTransform, xScale, newYScale) as m}
          <path
            d={d3.symbol().type(d3.symbolTriangle).size(40)()}
            fill={m.d.isSuggestionAccept ? "#ffffff" : "#cccccc"}
            stroke="#aaaaaa"
            stroke-width="1"
            opacity={m.d.opacity + 0.29}
            transform={`translate(${m.px + m.dx},${m.py - 6}) rotate(180)`}
          />
        {/each}
      </g>
    </g>

    <g
      class="x-axis"
      transform={`translate(0, ${height - margin.top - margin.bottom})`}
      bind:this={xAxisG}
    ></g>
    <text
      x={width / 2}
      y={height - margin.top - 5}
      text-anchor="middle"
      font-size="10px"
      fill="black"
    >
      {attributeConfig[xAxisField]?.label ?? "X"}
    </text>
    <g class="y-axis" bind:this={yAxisG} transform="translate(0, 0)"></g>

<text
  transform="rotate(-90)"
  x={-chartHeight / 2}
  y={-30}
  text-anchor="middle"
  font-size="10px"
  fill="black"
>
  {attributeConfig[yAxisField]?.label ?? "Y"}
</text>
  </g>
</svg>

<style>
</style>
