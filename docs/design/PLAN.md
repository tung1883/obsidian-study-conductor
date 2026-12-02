# Obsidian Study Conductor — Implementation Plan

## Vision
A meta-layer plugin that orchestrates multiple study methods within Obsidian. Not another SRS clone — a unified study session experience that picks the right method per note and tracks mastery across all methods.

---

## Phase 1 — Foundation (Week 1–2)

### 1.1 Project Scaffold
- `npm init` with Obsidian plugin template (TypeScript)
- `esbuild` bundler, hot reload via `npm run dev`
- Folder structure:
  ```
  src/
    main.ts            # Plugin entry, registers commands/views
    session/           # Session orchestrator logic
    methods/           # One file per study method
    tracking/          # Mastery store
    ui/                # Svelte or vanilla TS components
    claude/            # CLI subprocess wrapper
  ```

### 1.2 Data Model
```ts
interface NoteStudyData {
  notePath: string;
  mastery: number;           // 0–100 composite score
  lastStudied: number;       // unix timestamp
  dueDate: number;
  methods: {
    srs?: SRSData;           // SR interval, ease factor
    feynman?: FeynmanData;   // attempts, gaps identified
    recall?: RecallData;     // Q&A history
  };
}
```
- Stored in `.obsidian/plugins/study-conductor/data.json`

### 1.3 Plugin Shell
- Register ribbon icon: "Start Study Session"
- Register commands: `study-session:start`, `study-session:review-note`
- Leaf view: `StudySessionView` (full-screen panel)

---

## Phase 2 — Study Methods (Week 3–5)

### 2.1 Spaced Repetition (SRS)
- FSRS algorithm (port or wrap `ts-fsrs`)
- Parse `#flashcard` or `:::card` blocks from notes
- Front/back flip card UI
- Rating: Again / Hard / Good / Easy → updates interval

### 2.2 Feynman Method
- User types an explanation of the concept in their own words
- Claude CLI compares explanation to source note → identifies gaps
- Gap list displayed inline; user can click to jump to source
- Offline fallback: self-rating (1–5) with no AI

### 2.3 Active Recall
- Auto-generates questions from note headings + bold text
- User answers in a text box
- Claude CLI scores answer quality (optional)
- Offline fallback: self-rate after reveal

### 2.4 Method Router
```ts
function suggestMethod(note: TFile): StudyMethod {
  if (hasFlashcardBlocks(note)) return 'srs';
  if (isConceptualNote(note)) return 'feynman';  // heuristic: long prose, few lists
  return 'recall';
}
```

---

## Phase 3 — Session Orchestrator (Week 6)

### 3.1 Session Planner
- Collect all notes with `dueDate <= now`
- Sort by: overdue first, then mastery ascending
- Cap session at user-configured note count (default: 20)

### 3.2 Session Flow
```
Start Session
  → Pick next note
  → Suggest method (overrideable)
  → Run method UI
  → Record result → update mastery
  → Repeat until done or user stops
  → Session summary screen
```

### 3.3 Mastery Score Formula
```
mastery = 0.5 * srs_retention + 0.3 * feynman_clarity + 0.2 * recall_accuracy
```
- Each sub-score is an exponential moving average over last 5 sessions

---

## Phase 4 — Claude CLI Integration (Week 7)

### 4.1 Subprocess Wrapper
```ts
async function askClaude(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('claude', ['-p', prompt]);
    let out = '';
    child.stdout.on('data', d => out += d);
    child.on('close', code => code === 0 ? resolve(out.trim()) : reject());
  });
}
```

### 4.2 AI Feature Flags
- Detect `claude` on PATH at startup; set `claudeAvailable: boolean`
- All AI features degrade gracefully to self-rating when unavailable
- Settings toggle: "Use Claude for AI features"

### 4.3 Prompt Templates
- Feynman gap analysis prompt
- Active recall scoring prompt
- "Suggest a question from this note" prompt

---

## Phase 5 — Progress & Analytics (Week 8)

- Per-note mastery timeline (sparkline in note metadata panel)
- Heatmap calendar (GitHub-style) for study activity
- "Weakest notes" dashboard widget
- Export stats to CSV / markdown table

---

## Phase 6 — Polish & Publish (Week 9–10)

- Settings tab: session size, default method, Claude path, theme
- Mobile graceful degradation (no Claude CLI, no child_process)
- README, screenshots, demo GIF
- Submit to Obsidian community plugin list

---

## Tech Stack

| Concern | Choice |
|---|---|
| Language | TypeScript |
| Bundler | esbuild (Obsidian standard) |
| UI | Vanilla TS + Obsidian API (no framework overhead) |
| SRS algorithm | `ts-fsrs` |
| AI | `claude -p` subprocess |
| Storage | Plugin data JSON (Obsidian API) |
| Testing | Jest + mock Obsidian API |

---

## Open Questions
1. Should flashcard syntax be compatible with existing SR plugin (migration path for existing users)?
2. Feynman offline fallback UX — just a self-rating slider, or structured prompts?
3. Is a Svelte UI worth the bundle size for the session panel?
