# InkPulse

The repository is for InkPulse, a visual analytics system that supports the identification, search, and analysis of key interactions in human-AI co-writing.

https://github.com/user-attachments/assets/c4500256-7dfd-458b-b395-4ed83af59936

## Table of Contents

- [InkPulse](#inkpulse)
  - [Table of Contents](#table-of-contents)
  - [Getting Started](#getting-started)
    - [API key](#api-key)
  - [Project Structure](#project-structure)
  - [Data Structure](#data-structure)
    - [Detailed Data Specifications](#detailed-data-specifications)
      - [Events (Individual User Actions)](#events-individual-user-actions)
      - [Event Blocks (Grouped Actions)](#event-blocks-grouped-actions)
      - [Session Info (Session-Level Metadata)](#session-info-session-level-metadata)
  - [Demo Datasets](#demo-datasets)
  - [How to import your own dataset](#how-to-import-your-own-dataset)
  - [Saved Patterns](#saved-patterns)

## Getting Started

If running for the first time, ensure you have Node.js **v20 or newer** installed. You can check your version by running:

```bash
node -v
```

Install all dependencies by using: 

```bash
npm install
```

Then, run the development server:

```bash
npm run dev
```

Open [http://localhost:5173/Ink-Pulse/](http://localhost:5173/Ink-Pulse/) with your browser to see the result. The app is served under the `/Ink-Pulse` base path (see `svelte.config.js`), so the trailing path is required.

### API key

Natural-language pattern search needs an LLM API key. When you first use pattern finder, the app asks for a key and offers two providers:

- **OpenAI** (default). The key starts with `sk-`.
- **Amazon Bedrock.** Enter a Bedrock API key. Requests go directly from your browser to Bedrock in `us-east-2`.

The key is kept in your browser's local storage.

## Project Structure

```text
.
├── .github/
│   └── workflows/        # github action files for app building and deployment
│ 
├── scripts/
│   └── import-groups.ts  # builds the SQLite databases in static/db (optional)
│ 
├── src/
│   ├── components/       # Svelte UI components (charts, dialogs, panels)
│   ├── lib/              # Shared utilities/helpers
│   ├── routes/           # SvelteKit routes (pages + endpoints)
│   ├── workers/          # Web workers for background tasks
│   ├── app.d.ts          # App-level TypeScript declarations
│   └── app.html          # HTML template
│ 
├── static/
│   ├── backend/          # Python backend for data processing
│   ├── dataset/          # Processed datasets used by the app
│   ├── db/               # SQLite databases built from static/dataset (optional)
│   ├── import_dataset/   # Raw data and metadata CSVs used as input to preprocessing
│   ├── patterns/         # Pattern files preloaded at start-up
│   └── dataset_name.json # List of datasets registered in the app
│ 
├── package.json
└── README.md
```

## Data Structure

InkPulse organizes writing session data across three hierarchical levels of abstraction: 
**Events** → **Event Blocks** → **Session Info**.

- **Events (Individual User Actions)**: the finest level of granularity captures each individual user action (e.g., insertion, deletion, accept AI suggestion) during a writing session. Each session is stored as a separate JSON file named `[session_id].json`, located at `static/dataset/[dataset_name]/json` folder.
- **Event Blocks (Grouped Actions):** To facilitate analysis, individual events are grouped into event blocks. By default, an event block contains all consecutive actions a user performs while actively writing, ending when the user either requests AI suggestions or accepts an AI insertion, as well as every change of writer. Each session is stored as `[session_id].json` within  `static/dataset/[dataset_name]/segment_results` folder.
- **Session Info (Session-Level Metadata):** this file (`static/dataset/[dataset_name]/session.csv`) contains high-level metadata (e.g., topic, score, AI ratio) for writing sessions. This CSV file contains all the writing sessions from a specific dataset, with each row corresponding to one writing session.

### Detailed Data Specifications

Below is the structure and examples for the three levels.

#### Events (Individual User Actions)

  **Location:** `static/dataset/[dataset_name]/json/[session_id].json`
  Each file is a writing session with the following structure
  
  **Schema:**
  ```typescript

  type Action = {
    // Type of action
    name: "suggestion-open" | "text-insert" | "text-delete" | string;
    text?: string;         // Text content involved in the action (if applicable)
    eventSource: "user" | "api"; // Source of the action
    event_time: string;    // Timestamp, e.g., "YYYY-MM-DD hh:mm:ss"
    progress: number;      // Document-level progress (0–1)
    pos: number;           // Character position in the document
  }

  type SessionEvents = {
    init_text: string;     // Initial text representing the topic
    init_time: string;     // Timestamp when the initial text was presented
    text: number;          // Length of the final text (characters)
    actions: Action[];     // List of all actions in the session
    end_time: string;      // Timestamp of the end of the session
  }
  ```
   **Example**: [/static/dataset/creative/json/016...84f.json](https://github.com/Visual-Intelligence-UMN/Ink-Pulse/blob/main/static/dataset/creative/json/01650a401e614c38a04a904165a5784f.json)
  
#### Event Blocks (Grouped Actions)

  **Location:** `static/dataset/[dataset_name]/segment_results/[session_id].json`
  
  **Schema:**
  ```typescript
    type EventBlock = {
      start_progress: number; // Document progress at segment start (0–1)
      end_progress: number;   // Document progress at segment end (0–1)
      start_time: number;     // Start time in whole seconds since session start
      end_time: number;       // End time in whole seconds since session start

      // Other user-defined attributes (e.g., scores, text length)
      [key: string]: number | string | boolean | number[] | string[] | null;
    };

    type EventBlocksFile = EventBlock[];

  ```
  Additional, user-defined attributes (e.g., scores, text length) can be added as needed.

  **Example**: [/static/dataset/creative/segment_results/016...84f.json](https://github.com/Visual-Intelligence-UMN/Ink-Pulse/blob/main/static/dataset/creative/segment_results/01650a401e614c38a04a904165a5784f.json)


#### Session Info (Session-Level Metadata)

  **Location:** `static/dataset/[dataset_name]/session.csv`

  High-level metadata for all writing sessions. Each row represents one complete session. `session_id` and `prompt_code` are required; every other column is a numeric feature (e.g., `judge_score`, `length`, `AI_ratio`) and is picked up by the app automatically.

  **Columns:**
  ```csv
  session_id,judge_score,length,AI_ratio,sum_semantic_score,prompt_code
  007769c9000e457eae8485221041802d,8,2060.0,0.1493212669683258,7.500452506107925,shapeshifter
  ```

  **Example**: [/static/dataset/creative/session.csv](https://github.com/Visual-Intelligence-UMN/Ink-Pulse/blob/main/static/dataset/creative/session.csv)

## Demo Datasets

The app registers four datasets in [`static/dataset_name.json`](static/dataset_name.json), each placed in `static/dataset/[dataset_name]` and organized as described in [Data Structure](#data-structure):

| Dataset | Sessions | Source format |
|---|---|---|
| `creative` | 830 | [CoAuthor](https://coauthor.stanford.edu) (creative writing) |
| `argumentative` | 615 | [CoAuthor](https://coauthor.stanford.edu) (argumentative writing) |
| `halie_metaphor` | 80 | [HALIE](https://github.com/stanford-crfm/halie/tree/main) (metaphor generation) |
| `halie_dialogue` | 189 | [HALIE](https://github.com/stanford-crfm/halie/tree/main) (dialogue) |

[`static/dataset/feature_catalog.csv`](static/dataset/feature_catalog.csv) lists the session-level features available in the app.

## How to import your own dataset

**Data Preprocessing:** You can use **[`static/backend/index.ipynb`](static/backend/index.ipynb)** to preprocess the data, a Google Colab version is available [here](https://drive.google.com/file/d/1ODkYqNn1siQ_x27KbnhK5h59wIOrjW79/view?usp=sharing). You need to use `[dataset_name].zip` instead of folder `[dataset_name]`.

This script takes in two files (i) `data/session.jsonl`, which saves the complete writing action logs as the format specified in the [CoAuthor Dataset Schema](https://coauthor.stanford.edu) or [HALIE Dataset Schema](https://github.com/stanford-crfm/halie/tree/main), and (ii) `data.csv`, which specifies the session-level data, at least **session_id** and **prompt_code**. Sample can be checked in **[`static/import_dataset/creative.csv`](static/import_dataset/creative.csv)**. The output folder `[dataset_name]` will contain all the files as described in [Data Structure](#data-structure). 

**Loading Data into InkPulse:** 
- Method One: Running InkPulse Locally. Fork this repo and run InkPulse locally following the [Getting Started](#getting-started) instructions. Place the folder generated from last step within `static/dataset` and register your dataset (`[dataset_name]`) at [`static/dataset_name.json`](static/dataset_name.json). You can then start your visual exploration.
- Method Two: Upload Directly to the Website. Direct upload support is currently under testing. You can package the whole folder as a zip file and upload it to the website to test.

**Optional: Build the local database**

The app reads `static/db/[dataset_name]_segment_results.db` first and falls back to the per-session JSON files if it is missing. The database is faster for large datasets.

Use the following command to convert your dataset into a local database. NOTE: only datasets registered in `static/dataset_name.json` (and placed in `static/dataset`) will be processed. To process only some datasets, list their names after the command.

```bash
npx tsx scripts/import-groups.ts
npx tsx scripts/import-groups.ts creative argumentative   # only these datasets
```

Or, you can upload a `.zip` file on the website.

## Saved Patterns

Saved patterns are stored in your browser. Under **Manage Patterns**:

- **Download** saves a pattern (or all) as a `.bin` file.
- **Upload** loads a `.bin` file back. Patterns already in your browser are skipped.

[`static/saved_pattern.zip`](static/saved_pattern.zip) contains example patterns. Unzip it and upload the `.bin` files.

To preload patterns, put the files in `static/patterns/load` and list them in `filelist.json` (generate it with `filelistgen.py`).
