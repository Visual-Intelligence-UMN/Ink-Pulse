<script>
  import { createEventDispatcher, onMount } from "svelte";
  import sourceColorManager from "./sourceColorManager.js";
  import "../components/styles.css";

  export let show = false;
  export let knownSources = [];

  const dispatch = createEventDispatcher();

  let sourceColors = {};
  let originalColors = {};
  // Reset buttons change colors immediately, so charts need a refresh even if Save is not pressed.
  let resetDone = false;

  $: if (show) {
    loadColors();
  }

  function loadColors() {
    sourceColors = {};
    knownSources.forEach((source) => {
      sourceColors[source] = sourceColorManager.getColor(source);
    });
    originalColors = { ...sourceColors };
    resetDone = false;
  }

  function handleColorChange(source, event) {
    sourceColors[source] = event.target.value;
  }

  function handleSave() {
    // save all modified colors
    let changed = resetDone;
    Object.entries(sourceColors).forEach(([source, color]) => {
      if (color !== originalColors[source]) {
        sourceColorManager.setCustomColor(source, color);
        changed = true;
      }
    });
    // Re-rendering every chart is slow, so only do it when a color changed.
    if (changed) dispatch("save");
    resetDone = false;
    handleClose();
  }

  function handleReset(source) {
    sourceColorManager.resetColor(source);
    sourceColors[source] = sourceColorManager.getColor(source);
    resetDone = true;
  }

  function handleClose() {
    if (resetDone) dispatch("save");
    resetDone = false;
    dispatch("close");
    show = false;
  }

  function handleBackdropClick(event) {
    if (event.target === event.currentTarget) {
      handleClose();
    }
  }

  function handleKeydown(event) {
    if (event.key === "Escape") {
      handleClose();
    }
  }

  // format source name for display
  function formatSourceName(source) {
    const nameMap = {
      user: "Human",
      api: "AI",
    };
    return nameMap[source] || source.charAt(0).toUpperCase() + source.slice(1);
  }
</script>

<svelte:window on:keydown={handleKeydown} />

{#if show}
  <div class="dialog-backdrop" on:click={handleBackdropClick}>
    <div class="settings-container">
      <div class="settings-header">
        <h3 class="settings-title">Source Color Settings</h3>
        <button class="dialog-close" on:click={handleClose} aria-label="Close">
          <svg
            width="20"
            height="20"
            viewBox="0 0 20 20"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path
              d="M15 5L5 15M5 5L15 15"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </button>
      </div>

      <div class="settings-content">
        <p class="settings-description">
          Customize colors for different data sources.
        </p>

        <div class="source-list">
          {#each knownSources as source (source)}
            <div class="source-item">
              <div class="source-info">
                <div class="source-name">{formatSourceName(source)}</div>
                <div class="source-id">({source})</div>
              </div>

              <div class="color-controls">
                <label
                  class="color-preview"
                  style="background-color: {sourceColors[source]}"
                  title="Click to change color"
                >
                  <input
                    type="color"
                    value={sourceColors[source]}
                    on:input={(e) => handleColorChange(source, e)}
                    class="color-input"
                  />
                </label>
                <button
                  class="btn-reset-single"
                  on:click={() => handleReset(source)}
                  title="Reset to default color"
                >
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 16 16"
                    fill="none"
                    xmlns="http://www.w3.org/2000/svg"
                  >
                    <path
                      d="M3 8a5 5 0 0 1 9.9-1M13 8A5 5 0 0 1 3.1 9M13 3v4h-4M3 13V9h4"
                      stroke="currentColor"
                      stroke-width="1.5"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    />
                  </svg>
                </button>
              </div>
            </div>
          {/each}
        </div>

        {#if knownSources.length === 0}
          <div class="empty-state">
            <p>
              No data sources detected yet. Load some data to customize colors.
            </p>
          </div>
        {/if}
      </div>

      <div class="settings-actions">
        <div class="actions-right">
          <button class="btn btn-primary" on:click={handleSave}>
            Save Changes
          </button>
        </div>
      </div>
    </div>
  </div>
{/if}

<style>
  .dialog-backdrop {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    bottom: 0;
    background: rgba(0, 0, 0, 0.5);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 1000;
    /* Same font as the page; its font rule is scoped to +page.svelte and does not reach this dialog */
    font-family: "Roboto Condensed", sans-serif;
  }

  .dialog-backdrop button {
    font-family: inherit;
  }

  .settings-container {
    background: white;
    border-radius: 16px;
    box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.25);
    width: 100%;
    max-width: 420px;
    max-height: 80vh;
    margin: 16px;
    border: 1px solid #e5e7eb;
    display: flex;
    flex-direction: column;
  }

  .settings-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 24px 24px 16px 24px;
    border-bottom: 1px solid #e5e7eb;
  }

  .settings-title {
    margin: 0;
    font-size: 20px;
    font-weight: 600;
    color: #111827;
  }

  .dialog-close {
    background: none;
    border: none;
    padding: 8px;
    border-radius: 8px;
    cursor: pointer;
    color: #6b7280;
    transition: all 0.2s ease;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .dialog-close:hover {
    background: #f3f4f6;
    color: #374151;
  }

  .settings-content {
    padding: 24px;
    overflow-y: auto;
    flex: 1;
  }

  .settings-description {
    margin: 0 0 20px 0;
    font-size: 14px;
    line-height: 1.5;
    color: #6b7280;
  }

  .source-list {
    display: flex;
    flex-direction: column;
    gap: 16px;
  }

  .source-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 16px;
    background: #f9fafb;
    border-radius: 12px;
    border: 1px solid #e5e7eb;
  }

  .source-info {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .source-name {
    font-size: 16px;
    font-weight: 500;
    color: #111827;
  }

  .source-id {
    font-size: 12px;
    color: #6b7280;
    font-family: monospace;
  }

  .color-controls {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .color-preview {
    position: relative;
    cursor: pointer;
    width: 40px;
    height: 40px;
    border-radius: 8px;
    border: 2px solid #e5e7eb;
    box-shadow: 0 2px 4px rgba(0, 0, 0, 0.1);
  }

  .color-input {
    position: absolute;
    width: 100%;
    height: 100%;
    border: none;
    cursor: pointer;
    opacity: 0;
  }

  .btn-reset-single {
    background: none;
    border: 1px solid #d1d5db;
    padding: 8px;
    border-radius: 8px;
    cursor: pointer;
    color: #6b7280;
    transition: all 0.2s ease;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .btn-reset-single:hover {
    background: #f3f4f6;
    border-color: #9ca3af;
    color: #374151;
  }

  .empty-state {
    text-align: center;
    padding: 40px 20px;
    color: #6b7280;
    font-style: italic;
  }

  .settings-actions {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 12px;
    padding: 16px 24px;
    border-top: 1px solid #e5e7eb;
  }

  .actions-right {
    display: flex;
    gap: 12px;
  }

  .btn {
    padding: 10px 20px;
    border: none;
    border-radius: 8px;
    font-size: 14px;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .btn-primary {
    background: #137a7f;
    color: white;
  }

  .btn-primary:hover {
    background: #0f6267;
    transform: translateY(-1px);
  }

  @media (max-width: 640px) {
    .settings-container {
      margin: 16px;
      max-width: none;
    }

    .source-item {
      flex-direction: column;
      align-items: flex-start;
      gap: 12px;
    }

    .color-controls {
      width: 100%;
      justify-content: flex-end;
    }

    .settings-actions {
      flex-direction: column;
    }

    .actions-right {
      width: 100%;
    }

    .btn {
      width: 100%;
    }
  }
</style>
