# Study Conductor

Study the notes you already have. Study Conductor picks a study method for each note, keeps your progress in one place, and uses your local [Claude Code](https://claude.com/claude-code) CLI for the AI features, so there is no API key to manage. It runs on your Claude subscription.

- **Spaced repetition** with SM-2 scheduling, from `Q::` / `A::` cards in your notes
- **Feynman technique**: explain a note in your own words and get a gap analysis
- **Active recall**: questions generated from your headings and bold terms, scored by Claude
- **Quizzes**: five multiple-choice questions per note, with an explanation after each answer
- **Flashcards**: Claude writes cards into your note, ready to review
- **Summaries**: a short summary block added to any note
- **Explain**: type a concept, pick vault notes, or both, and get a visual study note (diagrams, tables, callouts) saved to your vault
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
- Each note gets a suggested method, and you can switch with the SRS, FEYNMAN and RECALL chips at the top.

The suggested method is chosen like this:

| Note looks like | Suggested method |
| --- | --- |
| Contains `Q::` lines or `:::card` blocks | SRS |
| Over 300 words with few bullet points | Feynman |
| Anything else | Recall |

Notes are scheduled again based on how you did, and a note's mastery blends the methods you have used on it (SRS 50%, Feynman 30%, recall 20%).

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
| **Cards** | Claude adds flashcards to the note |
| **Summarize** | Claude adds a summary block at the end of the note. Running it again replaces the old one. |
| **Remove** | Stops tracking the note. The note itself is not touched. |

### Explain

Click **Explain concept** on the dashboard.

- **Concept:** type what you want explained, for example "Branch prediction in pipelined CPUs".
- **Leave the concept empty** to have Claude explain the notes you picked as a whole.
- **+ Add vault notes** opens a picker for notes in your vault. **+ Add source material** lets you paste text instead. You can use both.
- **Model and Thinking** choose the Claude model and how much it reasons. The defaults are the cheapest: Haiku at low effort.

The result is shown in the view and saved automatically as a note in the `Study Conductor` folder (you can change it in settings). It includes an overview, key points, an analogy, diagrams (Mermaid flowcharts, sequence diagrams, mind maps and so on), comparison tables and a takeaways callout. **Regenerate** overwrites the same note, and earlier explanations are listed at the bottom of the screen.

#### Long notes and digests

Short inputs (under 40,000 characters) are read directly. Longer ones go through a **digest**: Claude summarizes each section of a note once, saves that summary, and then uses the summaries to decide which sections to read in full. Digests are reused until the note changes, so the second run is much faster.

- With a concept, Claude picks the sections that matter for it.
- Without a concept, every section is read and combined into one explanation. This is slow for very long notes, and you can cancel at any time.

Set **Digest mode** to **Always** if you want the digest path even for short notes.

### Live activity panel

On the Feynman, Recall and Explain screens, a panel shows what Claude is doing: each step, a timer, the text as it arrives, and a Cancel button. If something fails you see the real reason (not signed in, timed out, unreadable reply) with **Retry** and **Self-rate instead**.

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
| Explanations folder | `Study Conductor` | Where explanations are saved |
| Claude executable path | `claude` | Full path to the Claude command |

## What the plugin writes

- **Plugin data** in `.obsidian/plugins/study-conductor/`: `data.json` (progress, settings, activity) and `digests.json` (saved section summaries).
- **Your notes:** only when you ask. **Cards** adds a `## Flashcards` section, and **Summarize** adds a block wrapped in `<!-- sc-summary:start -->` and `<!-- sc-summary:end -->`.
- **New notes** in the explanations folder, with frontmatter listing the source notes.

## Privacy

The text of notes you quiz, summarize, explain or analyze is sent to Claude through the `claude` command on your machine, under your own Claude account. The plugin has no server and sends nothing anywhere else. If you turn off **Enable Claude AI features**, nothing is sent.

## Troubleshooting

**Buttons say Claude is offline.** The plugin could not run `claude`. Set the full path in settings (see [Set up Claude](#set-up-claude)) and reload the plugin.

**"Not logged in" in the activity panel.** Run `claude auth login` in a terminal, then Retry. The plugin uses the same login as the command line.

**Claude took too long.** Try again, pick fewer or shorter notes, or lower the thinking effort. Higher effort and bigger models are slower.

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
