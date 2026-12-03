<script>
  import { onMount, createEventDispatcher } from "svelte";
  import * as d3 from "d3";
  export let sessionId;
  export let similarityData;
  let lastBarClick = { id: null, time: 0 };
  const BUILT_IN_BLOCK_FIELDS = ["start_progress", "end_progress", "start_time", "end_time", "last_event_time", "residual_vector_norm"];
  export let width = 300;
  export let height;
  export let yScale;
  export let xAxisField = "progress"; // default x axis field
  export let yAxisField = "semantic_change"; // default y axis field
  export let selectionMode = false;
  export let readOnly = false;
  export let sharedSelection = null;
  export let xScaleBarChartFactor = 1;
  // Playback time in minutes (same base as start_time / 60). When set, bars
  // finished after it are faded and clicking a bar dispatches "barSelected".
  /** @type {number | null} */
  export let currentTime = null;
  const uniqueId = Math.random().toString(36).substring(2, 9);

  let container;
  const dispatch = createEventDispatcher();
  let brush;
  let brushGroup;
  let svg;
  let bars;
  let currentSelection = null;
  export let zoomTransform = d3.zoomIdentity;

  let processedData = [];
  let xScale;
  let newyScale;

  // attribute config
  const attributeConfig = {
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
      getEnd: (item) => {
        const startTime = item.start_time / 60;
        const endTime = item.end_time / 60;
        // if the source is api and the start time is the same as the end time, add a small time span (0.05 minutes = 3 seconds)
        if (item.source === "api" && startTime === endTime) {
          return endTime + 0.05;
        }
        return endTime;
      },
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

  import sourceColorManager from "./sourceColorManager.js";

  // use color manager to get color
  function getSourceColor(source) {
    return sourceColorManager.getColor(source);
  }

  onMount(() => {
    if (similarityData && container) {
      renderChart();
      dispatch("chartLoaded", sessionId);
    }
  });

  $: if (!zoomTransform) {
    zoomTransform = d3.zoomIdentity;
  }

  // listen to axis field changes and re-render
  $: if (xAxisField && yAxisField && similarityData && container) {
    renderChart();
  }

  // Replay frames have whole-second times, but a block's end time can sit up to a few tenths of a second
  // after its frame (blocks that end in the same second are nudged apart by 0.1 s so their times stay unique).
  // Allow just under a second, so a selected block is never faded because of that nudge; whole-second data
  // (CoAuthor) behaves exactly as before.
  const BAR_TIME_TOLERANCE = 0.9 / 60; // minutes
  $: barOpacity = (d) =>
    currentTime !== null && d.endTime > currentTime + BAR_TIME_TOLERANCE ? 0.15 : 0.5;

  $: if ((similarityData && container) || zoomTransform !== d3.zoomIdentity) {
    renderChart();
  }

  $: if (bars && !sharedSelection) {
    bars.attr("opacity", barOpacity);
  }

  $: if (svg && brushGroup) {
    if (selectionMode) {
      if (sharedSelection && sharedSelection.selectionSource != "barChart_y") {
        brushGroup.select(".selection").style("display", "none");
      } else {
        brushGroup.select(".selection").style("display", null);
      }

      if (!brushGroup.select(".overlay").node()) {
        brushGroup.call(brush);
      }

      brushGroup.style("pointer-events", "all");

      if (!svg.select(".selection-mode-indicator").size()) {
        svg
          .append("text")
          .attr("class", "selection-mode-indicator")
          .attr("x", width / 2 - 50)
          .attr("y", 10)
          .attr("text-anchor", "middle")
          .style("font-size", "10px")
          .style("fill", "#e74c3c")
          .style("font-weight", "bold");
      }
    } else {
      if (brushGroup && brush) {
        brushGroup.call(brush.move, null);
        brushGroup.selectAll("*").remove();
      }

      brushGroup.style("pointer-events", "none");

      svg.select(".selection-mode-indicator").remove();
    }
  }

  $: if (sharedSelection) {
    currentTime; // the faded blocks after the replay point follow it
    sharedSelectionChanged();
  } else {
    // Only run if svg, brushGroup, brush exist
    if (svg && brushGroup && brush) {
      if (bars) {
        bars.attr("opacity", barOpacity).attr("stroke-width", 0.1);
      }

      if (currentSelection) {
        brushGroup.call(brush.move, null);
        currentSelection = null;
      }
    }
  }

  function sharedSelectionChanged() {
    // console.log("Shared selection changed:", sharedSelection);
    if (!sharedSelection) return;
    if (!processedData) return;
    if (!bars) return;
    if (!newyScale) return;
    if (!xScale) return;

    const xConfig = attributeConfig[xAxisField];

    // matched blocks stand out, other blocks are faint, and blocks after the replay point are the faintest
    // (still visible, so they differ from both and the bars never disappear)
    function highlightBars(filteredData) {
      const selectedIds = new Set(filteredData.map((d) => d.id));
      bars.attr("opacity", (d) =>
        selectedIds.has(d.id)
          ? 0.9
          : currentTime !== null && d.endTime > currentTime + BAR_TIME_TOLERANCE
            ? 0.1
            : 0.25,
      );
    }

    // A search result names its blocks exactly, so highlight those blocks. A range test on the x-axis
    // would also pick up a neighbouring block that only touches the window's edge (for example when a
    // block in the window has zero width on the progress axis). The range test below is the fallback.
    if (
      sharedSelection.selectionSource === "searchResult" &&
      Array.isArray(sharedSelection.segmentTimes)
    ) {
      const filteredData = processedData.filter((d) =>
        sharedSelection.segmentTimes.some(
          ([st, et]) =>
            Math.abs(d.startTime * 60 - st) < 1e-6 &&
            Math.abs(d.endTime * 60 - et) < 1e-6,
        ),
      );
      if (filteredData.length) {
        highlightBars(filteredData);
        return;
      }
      if (xAxisField !== "progress" && xAxisField !== "time") {
        bars.attr("opacity", barOpacity).attr("stroke-width", 0.1);
        return;
      }
    }

    // genral: xMin/xMax/xField first
    let selectionMin, selectionMax;

    if (sharedSelection.xField && sharedSelection.xField === xAxisField) {
      // new type
      selectionMin = sharedSelection.xMin;
      selectionMax = sharedSelection.xMax;
    } else if (
      sharedSelection.progressMin !== null &&
      xAxisField === "progress"
    ) {
      // progressMin/progressMax
      selectionMin = sharedSelection.progressMin;
      selectionMax = sharedSelection.progressMax;
    } else if (sharedSelection.timeMin !== null && xAxisField === "time") {
      // timeMin/timeMax
      selectionMin = sharedSelection.timeMin;
      selectionMax = sharedSelection.timeMax;
    } else {
      // no match
      bars.attr("opacity", barOpacity).attr("stroke-width", 0.1);
      return;
    }

    if (selectionMin === null || selectionMax === null) {
      bars.attr("opacity", barOpacity).attr("stroke-width", 0.1);
      return;
    }

    const x0 = xScale(selectionMin);
    const x1 = xScale(selectionMax);

    const filteredData = processedData.filter((d) => {
      if (xConfig.hasRange) {
        // X axis is range type
        const barX = Math.min(xScale(d.xStart), xScale(d.xEnd));
        const barWidth = Math.abs(xScale(d.xStart) - xScale(d.xEnd));
        return barX + barWidth >= x0 && barX <= x1;
      } else {
        // X axis is point value type (semantic_change)
        const barX = xScale(d.xValue);
        return barX >= x0 && barX <= x1;
      }
    });

    if (!filteredData.length) {
      bars.attr("opacity", barOpacity).attr("stroke-width", 0.1);
      return;
    }

    const scMin = d3.min(filteredData, (d) => d.residual_vector_norm) ?? 0;
    const scMax = d3.max(filteredData, (d) => d.residual_vector_norm) ?? 0;

    highlightBars(filteredData);

    if (sharedSelection.selectionSource != "barChart_y") return;

    dispatch("selectionChanged", {
      selection: {
        xMin: selectionMin,
        xMax: selectionMax,
        xField: xAxisField,
        yField: yAxisField,
      },
      range: {
        sc: { min: scMin, max: scMax },
        progress: {
          min:
            xAxisField === "progress"
              ? selectionMin
              : d3.min(filteredData, (d) => d.startProgress),
          max:
            xAxisField === "progress"
              ? selectionMax
              : d3.max(filteredData, (d) => d.endProgress),
        },
      },
      dataRange: {
        scRange: {
          min: d3.min(filteredData, (d) => d.residual_vector_norm),
          max: d3.max(filteredData, (d) => d.residual_vector_norm),
        },
        progressRange: {
          min: d3.min(filteredData, (d) => d.startProgress),
          max: d3.max(filteredData, (d) => d.endProgress),
        },
        timeRange: {
          min: filteredData[0]?.startTime ?? 0,
          max: filteredData[filteredData.length - 1]?.endTime ?? 0,
        },
        sc: {
          sc: filteredData.map((d) => d.residual_vector_norm),
        },
      },
      data: filteredData,
      wholeData: processedData,
      sessionId: sessionId,
      sources: filteredData.map((d) => d.source),
      selectionSource: "barChart_y",
    });
  }

  function renderChart() {
    d3.select(container).selectAll("svg").remove();

    const xConfig = attributeConfig[xAxisField];
    const yConfig = attributeConfig[yAxisField];

    // process the data, calculate all the attribute values
    processedData = similarityData.map((item, i) => {
      // Numeric block columns beyond the built-in ones (custom catalog features) travel with the
      // selection so the interpreter can read their values.
      const extras = Object.fromEntries(
        Object.entries(item).filter(
          ([key, value]) => typeof value === "number" && !BUILT_IN_BLOCK_FIELDS.includes(key),
        ),
      );
      const dataPoint = {
        extras,
        id: i,
        startProgress: item.start_progress * 100,
        endProgress: item.end_progress * 100,
        residual_vector_norm: item.residual_vector_norm,
        source: item.source,
        startTime: item.start_time / 60,
        endTime: item.end_time / 60,
        // calculate selected X/Y values
        xValue: xConfig.getValue(item),
        yValue: yConfig.getValue(item),
      };

      // if the x axis is range type, add the range values
      if (xConfig.hasRange) {
        dataPoint.xStart = xConfig.getStart(item);
        dataPoint.xEnd = xConfig.getEnd(item);
      }
      if (yConfig.hasRange) {
        dataPoint.yStart = yConfig.getStart(item);
        dataPoint.yEnd = yConfig.getEnd(item);
      }

      return dataPoint;
    });

    const margin = { top: 20, right: 10, bottom: 35, left: 50 };
    const chartWidth = width - margin.left - margin.right;
    const chartHeight = height - margin.top - margin.bottom;

    svg = d3
      .select(container)
      .append("svg")
      .style("display", "block")
      .style("vertical-align", "top")
      .attr("width", width)
      .attr("height", chartHeight + margin.top + margin.bottom)
      .append("g")
      .attr("transform", `translate(${margin.left}, ${margin.top})`);

    // dynamically calculate the domain
    let xDomain = xConfig.domain;
    if (!xDomain) {
      // automatically calculate the domain (e.g. time)
      const xValues = processedData.flatMap((d) =>
        xConfig.hasRange ? [d.xStart, d.xEnd] : [d.xValue]
      );
      xDomain = [Math.min(...xValues), Math.max(...xValues)];
    }

    let yDomain = yConfig.domain;
    if (!yDomain) {
      const yValues = processedData.flatMap((d) =>
        yConfig.hasRange ? [d.yStart, d.yEnd] : [d.yValue]
      );
      yDomain = [Math.min(...yValues), Math.max(...yValues)];
    }

    // create scale
    const baseXScale = d3.scaleLinear().domain(xDomain).range([0, chartWidth]);
    xScale = zoomTransform.rescaleX(baseXScale);
    xScaleBarChartFactor = chartWidth / (xDomain[1] - xDomain[0]);

    newyScale = d3.scaleLinear().domain(yDomain).range([chartHeight, 0]);

    svg
      .append("defs")
      .append("clipPath")
      .attr("id", `clip_bar_${uniqueId}`)
      .append("rect")
      .attr("x", 0)
      .attr("y", 0)
      .attr("width", chartWidth)
      .attr("height", chartHeight);

    svg
      .append("g")
      .attr("transform", `translate(0, ${chartHeight})`)
      .call(d3.axisBottom(xScale).ticks(5))
      .append("text")
      .attr("x", chartWidth / 2)
      .attr("y", 30)
      .attr("fill", "black")
      .attr("text-anchor", "middle")
      .style("font-size", "10px")
      .text(xConfig.label);

    svg
      .append("g")
      .call(d3.axisLeft(newyScale).ticks(5))
      .append("text")
      .attr("transform", "rotate(-90)")
      .attr("y", -35)
      .attr("x", -chartHeight / 2)
      .attr("fill", "black")
      .attr("text-anchor", "middle")
      .style("font-size", "10px")
      .text(yConfig.label);

    // calculate the fixed bar width/height (for point value)
    const fixedBarWidth = chartWidth * 0.02;
    const fixedBarHeight = chartHeight * 0.02;

    bars = svg
      .selectAll(".bar")
      .data(processedData)
      .enter()
      .append("rect")
      .attr("class", "bar")
      .attr("x", (d) => {
        if (xConfig.hasRange) {
          // X axis is range: use the start point
          return Math.min(xScale(d.xStart), xScale(d.xEnd));
        } else {
          // X axis is point value: center
          return xScale(d.xValue) - fixedBarWidth / 2;
        }
      })
      .attr("y", (d) => {
        if (yConfig.hasRange) {
          // Y axis is range: use the end point (larger Y coordinate)
          return Math.min(newyScale(d.yStart), newyScale(d.yEnd));
        } else {
          // Y axis is point value: extend from the point downward
          return newyScale(d.yValue);
        }
      })
      .attr("width", (d) => {
        if (xConfig.hasRange) {
          // X axis is range: width = range span; blocks that add no text still get a thin sliver
          return Math.max(1.5, Math.abs(xScale(d.xEnd) - xScale(d.xStart)));
        } else {
          // X axis is point value: fixed width
          return fixedBarWidth;
        }
      })
      .attr("height", (d) => {
        if (yConfig.hasRange) {
          // Y axis is range: height = range span
          return Math.abs(newyScale(d.yStart) - newyScale(d.yEnd));
        } else {
          // Y axis is point value: extend from the point downward
          return newyScale(yDomain[0]) - newyScale(d.yValue);
        }
      })
      .attr("fill", (d) => getSourceColor(d.source))
      .attr("stroke", (d) => getSourceColor(d.source))
      .attr("opacity", barOpacity)
      .attr("stroke-width", 0.1)
      .attr("clip-path", `url(#clip_bar_${uniqueId})`);

    if (currentTime !== null) {
      bars
        .style("cursor", "pointer")
        .on("click", (event, d) => {
          // Clicking selects the bar and redraws the chart, which replaces every bar element, so the
          // browser's own dblclick event is unreliable. A second click on the same bar index within
          // 500 ms removes the highlight that the first click left in the text.
          if (lastBarClick.id === d.id && event.timeStamp - lastBarClick.time < 500) {
            lastBarClick = { id: null, time: 0 };
            dispatch("barCleared");
            return;
          }
          lastBarClick = { id: d.id, time: event.timeStamp };
          dispatch("barSelected", similarityData[d.id]);
        });
    }

    brush = d3
      .brushX()
      .extent([
        [0, 0],
        [chartWidth, chartHeight],
      ])
      .on("end", brushed);

    brushGroup = svg.append("g").attr("class", "brush");
    brushGroup.call(brush);

    if (selectionMode && !readOnly) {
      brushGroup.style("pointer-events", "all");
    } else {
      brushGroup.style("pointer-events", "none");
    }

    function brushed(event) {
      if (readOnly) {
        return;
      }

      if (!event.selection) {
        // With the selection mode off, the code above clears the brush programmatically. That also fires
        // this handler, which must not wipe the bars a search result or saved pattern has just marked.
        if (!event.sourceEvent && sharedSelection?.selectionSource === "searchResult") return;
        resetBars();
        sharedSelection = null;
        // currentSelection = null;
        // dispatch("selectionCleared", { sessionId });
        return;
      }

      currentSelection = event.selection;
      const [x0, x1] = event.selection;

      const xMin = xScale.invert(x0);
      const xMax = xScale.invert(x1);

      // general format: contains field information
      sharedSelection = {
        xMin,
        xMax,
        xField: xAxisField,
        yField: yAxisField,
        selectionSource: "barChart_y",
        // backward compatibility: if the x axis is progress, keep the old field
        progressMin: xAxisField === "progress" ? xMin : null,
        progressMax: xAxisField === "progress" ? xMax : null,
        timeMin: xAxisField === "time" ? xMin : null,
        timeMax: xAxisField === "time" ? xMax : null,
      };
    }

    function resetBars() {
      bars.attr("opacity", barOpacity).attr("stroke-width", 0.1);
    }

    if (!selectionMode) {
      svg.select(".brush-instructions").remove();
    }

    // Every redraw creates new bars with the default opacity. Opening a session from a saved pattern or a
    // search result marks the matched bars first and then jumps the text, which redraws the chart, so put
    // that marking back. A brush selection is left alone: re-applying it would send selectionChanged again.
    if (sharedSelection?.selectionSource === "searchResult") sharedSelectionChanged();
  }

  export function clearSelection() {
    if (brushGroup && brush) {
      brushGroup.call(brush.move, null);
      currentSelection = null;
    }
  }

  export function restoreSelection() {
    if (brushGroup && brush && currentSelection) {
      brushGroup.call(brush.move, currentSelection);
    }
  }
</script>

<div bind:this={container} data-session-id={sessionId}></div>

<style>
  div {
    position: relative;
  }

  :global(.brush .selection) {
    stroke: #000;
    stroke-opacity: 0.3;
    fill: #000;
    fill-opacity: 0.1;
  }
</style>
