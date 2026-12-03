# Study Conductor

Study the notes you already have. Study Conductor picks a study method for each note, keeps your progress in one place, and uses your local [Claude Code](https://claude.com/claude-code) CLI for the AI features, so there is no API key to manage. It runs on your Claude subscription.

- **Spaced repetition** with SM-2 scheduling, from `Q::` / `A::` cards in your notes
- **Feynman technique**: explain a note in your own words and get a gap analysis
- **Active recall**: questions generated from your headings and bold terms, scored by Claude
- **Socratic tutor**: Claude teaches a note by asking one question at a time, tracks a skill map, and does not hand you answers
- **Quizzes**: five multiple-choice questions per note, with an explanation after each answer
- **Flashcards**: Claude writes cards into your note, ready to review
- **Summaries**: a short summary block added to any note
- **Explain**: type a concept and/or add sources (vault notes, pasted text, web pages, PDFs) and get a visual study note (diagrams, tables, callouts) saved to your vault
- **Mind maps**: the same sources turned into a Mermaid mind map note and an editable Obsidian canvas
- **Mistake revision**: wrong quiz answers, low recall scores, Feynman gaps and tutor-found misconceptions are remembered and replayed as fresh questions on a spaced schedule
- **Streak and activity heatmap** on the dashboard

> Desktop only. The plugin starts the `claude` command-line tool, which is not available on mobile.

## Requirements

- Obsidian 1.4.0 or newer, on desktop
- [Claude Code](https://claude.com/claude-code) installed and signed in (a Pro or Max plan works)
- Developed and tested on Windows. macOS and Linux should work but are untested.

## Install

### Manual

1. Download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/tung1883/obsidian-study-conductor/releases/latest).
2. Create the folder `<your vault>/.obsidian/plugins/study-conductor/` and put the three files in it.
3. In Obsidian, open **Settings > Community plugins**, turn off **Restricted mode** if it is on, and enable **Study Conductor**.

### From source

```bash
git clone https://github.com/tung1883/obsidian-study-conductor.git
cd obsidian-study-conductor
npm install
npm run build
```

Copy `main.js`, `manifest.json` and `styles.css` into `<your vault>/.obsidian/plugins/study-conductor/`, then enable the plugin.

## Set up Claude

The AI features need the Claude Code CLI. The study methods that do not use AI (spaced repetition and self-rated Feynman and recall) work without it.

1. Install Claude Code and sign in once from a terminal:
   ```bash
   claude auth login
   ```
2. Find the full path to the command:
   - **Windows:** run `where claude` in a terminal. It is usually `C:\Users\<you>\AppData\Roaming\npm\claude.cmd`.
   - **macOS and Linux:** run `which claude`.
3. In Obsidian, open **Settings > Study Conductor** and paste that path into **Claude executable path**.

Use the full path. Obsidian often does not inherit the PATH from your shell, so plain `claude` may not be found.

When the plugin loads you should see a notice saying Claude is available. If a button says Claude is offline, see [Troubleshooting](#troubleshooting).

## Use it

### Track notes

A note is studied once you track it. Any of these work:

- Open a note and run the command **Study Conductor: Add current note to study queue**
- Click **Track open note** on the dashboard
- Right-click a note in the file explorer and choose **Study Conductor: track note**

### Study

Open the dashboard from the graduation-cap icon in the ribbon, or run **Study Conductor: Open study session**.

- **Start Study Session** goes through your due notes one by one.
- **Study** on a note row studies just that note.
- Each note gets a suggested method, and you can switch with the SRS, FEYNMAN, RECALL and SOCRATIC chips at the top.

The suggested method is chosen like this:

| Note looks like | Suggested method |
| --- | --- |
| Contains `Q::` lines or `:::card` blocks | SRS |
| Over 300 words with few bullet points | Feynman |
| Anything else | Recall |

Socratic is never suggested automatically. Pick it with its chip.

Notes are scheduled again based on how you did, and a note's mastery blends the methods you have used on it (SRS 50%, Feynman 30%, Socratic 30%, recall 20%, weighted over the methods you actually used).

### Socratic tutor

Switch to the **SOCRATIC** chip on a note and click **Start tutoring**.

1. Claude splits the note into 4 to 10 subskills and asks a few questions, one at a time, to see what you already know. It teaches nothing until this diagnostic is done.
2. It then teaches by questioning. When you are wrong or vague it does not give the answer: it asks a narrower question that exposes the contradiction. Only after a few failed attempts does it explain directly, and then it re-tests the idea from another angle. When you are right it sometimes pushes back to see if you can defend the answer.
3. A skill map shows each subskill at a level from 0 to 5 (0 unaware, 3 can do with help, 4 can do independently, 5 can teach it and handle edge cases). Levels are earned: a level only goes up after more than one independent check, and never by more than one step per turn.
4. When every subskill reaches level 4, there is a final mixed assessment. Passing it completes the session.

Every tutor reply starts with a badge telling you whether your last answer was **Correct**, **Partly right** or **Not quite**. When it was not fully right, a **show the correct answer** button reveals the right answer from your note. If you would rather see it straight away, set **Tutor shows correct answers** to **Always** in settings.

Buttons while tutoring: **Just tell me** (answers the current question, then re-tests it), **Harder**, **Easier**, and **Save and exit**. Progress is saved after every turn, so you can come back to the same note and continue. **start over** resets the skill map. Press Ctrl+Enter to send your answer.

The tutor uses your note as its only source, so it never asks about things the note does not cover.

### Spaced repetition cards

Write cards in any tracked note, in either format:

```markdown
Q:: What does pipelining improve?
A:: Throughput, not the latency of a single instruction.

:::card
What is a data hazard?
---
An instruction needs a result that an earlier instruction has not written yet.
:::
```

Or click **Cards** on a note row and let Claude write them. They are added under a `## Flashcards` heading, and cards already in the note are skipped.

### Buttons on each note row

| Button | What it does |
| --- | --- |
| **Study** | Study the note with its suggested method |
| **Quiz** | Claude writes five multiple-choice questions. Your score counts toward the note's recall mastery. |
| **Cards** | Claude adds flashcards, to the note or to a separate note (see **Flashcard destination** in settings) |
| **Summarize** | Claude adds a summary block at the end of the note. Running it again replaces the old one. |
| **Remove** | Stops tracking the note. The note itself is not touched. |

### Quiz or flashcards from any note

You do not have to track a note first. For any note:

- Right-click it in the file explorer and choose **Study Conductor: quiz this note** or **Study Conductor: make flashcards**, or
- Open it and run **Quiz me on the current note** or **Make flashcards from the current note** from the command palette.

A quiz on an untracked note does not change any mastery score, but it still counts toward your streak. When the quiz ends you can click **Track note and save score** to start tracking the note and keep the result. Flashcards always end up tracked, because the point is to review them.

**Keeping the results as notes:**

- **Quiz:** click **save as note** while taking the quiz, or **Save as note** on the results screen. The quiz is written to `Study Conductor/Quizzes/<note> quiz <date>.md` as a study sheet. Each answer is folded inside a callout, and the score is recorded if you finished.
- **Flashcards:** set **Flashcard destination** to **In a separate note** in settings. Cards then go to `Study Conductor/Flashcards/<note> flashcards.md` and your source note is left untouched. Running it again adds only new cards.

### Explain

Click **Explain concept** on the dashboard.

- **Concept:** type what you want explained, for example "Branch prediction in pipelined CPUs".
- **Leave the concept empty** to have Claude explain the sources you added as a whole.
- **Sources** (use any mix):
  - **+ Add vault notes** opens a picker for notes and PDFs in your vault.
  - **+ Add source material** lets you paste text.
  - **+ Add web page** downloads a page by its address and keeps the main text (menus, footers and scripts are dropped). Pages that need a login or build their content with JavaScript may come back nearly empty, and you will be told.
  - **+ Add PDF** reads a PDF from your computer. Headings are found from the font sizes, so a long paper is split into real sections. Scanned PDFs without a text layer cannot be read.
- **Model and Thinking** choose the Claude model and how much it reasons. The defaults are the cheapest: Haiku at low effort.

The result is shown in the view and saved automatically as a note in the `Study Conductor` folder (you can change it in settings). It includes an overview, key points, an analogy, diagrams (Mermaid flowcharts, sequence diagrams, mind maps and so on), comparison tables and a takeaways callout. **Regenerate** overwrites the same note, and earlier explanations are listed at the bottom of the screen.

#### Long notes and digests

Short inputs (under 40,000 characters) are read directly. Longer ones go through a **digest**: Claude summarizes each section of a note once, saves that summary, and then uses the summaries to decide which sections to read in full. Digests are reused until the note changes, so the second run is much faster.

Digests are also how the other features handle long notes. A note over about 12,000 characters is never cut off:
- **Feynman, Recall and the Socratic tutor** show Claude the note's overview, every section summary, and the full text of the sections that best match what you wrote or were asked.
- **Quiz and Cards** use the overview plus a different set of sections each time, so repeated runs cover different parts of the note.
- **Summarize** summarizes the whole note from its digest.

The first time you use one of these on a long note, building the digest takes extra time (the Feynman, Recall, Explain and tutor screens show it as a step). After that it is instant.

- With a concept, Claude picks the sections that matter for it.
- Without a concept, every section is read and combined into one explanation. This is slow for very long notes, and you can cancel at any time.

Set **Digest mode** to **Always** if you want the digest path even for short notes.

### Mind maps

Click **Mind map** on the dashboard (or switch the **MIND MAP** chip at the top of the Explain screen). Choose sources and an optional topic exactly as for Explain, then build. Claude returns the structure (a central topic, 4 to 8 branches, up to 4 levels), and the plugin turns that one structure into two files in `Study Conductor/Mind maps/`:

- **`<title>.md`**: a note with a Mermaid `mindmap` diagram that renders inline, plus the same content as an outline you can search.
- **`<title>.canvas`**: an Obsidian canvas with one color per main branch. You can drag nodes around, edit them, and link them. Your vault notes appear as file nodes on the left, connected to the root, and web pages as links.

Both are generated from the same structure, so the Mermaid syntax is always valid. The canvas needs Obsidian's core **Canvas** plugin to be enabled.

#### Keeping the note and the canvas in sync

Because both describe the same tree, either one can rebuild the other:

- **Canvas to note.** Edit the canvas: rename a node, add a node and connect it with an arrow from its parent, delete one, or drag a branch above another to reorder. Then right-click the canvas file and choose **Study Conductor: update mind map note from this canvas** (or run **Mind map: update the note from this canvas**). The Mermaid diagram and the Outline in the note are rewritten, and everything else in the note, including its frontmatter and your own text, is left alone.
- **Note to canvas.** Edit the Mermaid block, then right-click the note and choose **Study Conductor: update canvas from this mind map** (or run **Mind map: update the canvas from this note**). The canvas is rebuilt from the diagram, so node positions and colors are reset.

Details: the order of sibling nodes follows their vertical position on the canvas. Only text nodes joined by arrows from parent to child are read, and file nodes and the source nodes beside the root are ignored. Only the first Mermaid `mindmap` in a note is read.

### Mistakes and revision

Study Conductor remembers what you get wrong:

- a quiz question you answered incorrectly,
- a recall answer scored under 70,
- a gap Claude found in a Feynman explanation (critical and moderate ones),
- a misconception the Socratic tutor recorded.

The dashboard shows how many mistakes are open and how many are due. Click **Revise mistakes** to start a session of up to 8 due items. For each one, Claude writes a **new question** on the same idea, from a different angle and using only your note, so you cannot pass by remembering the old wording. You answer in your own words and Claude judges it strictly, showing the ideal answer afterwards.

A correct answer pushes the mistake out to 1 day, then 3, then 7. Three correct answers in a row retire it. A partly right answer comes back tomorrow, and a wrong one resets its progress and comes back tomorrow. Making the same mistake again later reopens a retired one. Mistakes are stored in `mistakes.json` in the plugin folder.

### Live activity panel

On the Feynman, Recall, Socratic and Explain screens, a panel shows what Claude is doing: each step, a timer, the text as it arrives, and a Cancel button. If something fails you see the real reason (not signed in, timed out, unreadable reply) with **Retry** and **Self-rate instead**.

### Streak and activity

The dashboard shows your current streak and a 15-week heatmap. Every review, analysis, quiz or explanation counts as one activity for the day.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| Session size | 20 | Maximum notes per study session |
| Default study method | SRS | Fallback when a method cannot be detected |
| Enable Claude AI features | On | Turns the AI features on or off |
| Claude model | Haiku 5.5 | Haiku (fastest, cheapest), Sonnet or Opus |
| Thinking effort | Low | Low to Max. Higher is slower and uses more of your plan limit. |
| Digest mode | Only when notes are too long | Or Always |
| Tutor shows correct answers | When I ask | Or Always |
| Flashcard destination | In the note itself | Or in a separate note |
| Explanations folder | `Study Conductor` | Where explanations, saved quizzes and separate flashcard notes are kept |
| Claude executable path | `claude` | Full path to the Claude command |

## What the plugin writes

- **Plugin data** in `.obsidian/plugins/study-conductor/`: `data.json` (progress, settings, activity), `digests.json` (saved section summaries) and `mistakes.json` (the mistakes to revise).
- **Your notes:** only when you ask. **Cards** adds a `## Flashcards` section, and **Summarize** adds a block wrapped in `<!-- sc-summary:start -->` and `<!-- sc-summary:end -->`.
- **New notes** in the explanations folder, with frontmatter linking the source notes: explanations, plus saved quizzes in `Quizzes/` and flashcard notes in `Flashcards/` when you choose those options.

## Privacy

The text of notes, web pages and PDFs you quiz, summarize, explain, map or analyze is sent to Claude through the `claude` command on your machine, under your own Claude account. The plugin has no server and sends nothing anywhere else. When you add a web page, the plugin itself downloads it from the address you typed, and that is the only network request it makes besides Claude. If you turn off **Enable Claude AI features**, nothing is sent.

## Troubleshooting

**Buttons say Claude is offline.** The plugin could not run `claude`. Set the full path in settings (see [Set up Claude](#set-up-claude)) and reload the plugin.

**"Not logged in" in the activity panel.** Run `claude auth login` in a terminal, then Retry. The plugin uses the same login as the command line.

**Claude took too long.** Try again, pick fewer or shorter notes, or lower the thinking effort. Higher effort and bigger models are slower.

**A web page comes back with almost no text, or an error.** The site may need a login, build its content with JavaScript, or block automated requests. Copy the text and use **+ Add source material** instead, or save the page as a PDF.

**A PDF says it has no readable text.** It is probably a scan. Run it through OCR first so it has a text layer.

**A diagram shows an error box.** Claude occasionally writes invalid Mermaid. Click **Regenerate**.

**An error mentions "The batch file cannot be found".** This is a Windows quirk when the Claude command is replaced while it runs, for example by an auto-update. The plugin accepts a finished answer anyway. If it keeps happening, reload the plugin.

**It stopped working after a Claude update.** Check that the path in settings still points to the command.

## Development

```bash
npm install
npm run dev     # rebuilds main.js on every change
npm run build   # type-check and produce a minified main.js
```

Symlink or copy the build output into a test vault's `.obsidian/plugins/study-conductor/` folder and reload the plugin after each build. Design mockups and the original plan are in [`docs/design`](docs/design).

### Release

```bash
npm version patch   # or minor / major: updates manifest.json and versions.json
git push --follow-tags
```

Pushing the tag runs the release workflow, which builds the plugin and attaches `main.js`, `manifest.json` and `styles.css` to a GitHub release. The tag must match the version in `manifest.json` exactly, with no leading `v`.

## License

[MIT](LICENSE)
