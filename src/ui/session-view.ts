import { ItemView, WorkspaceLeaf, Notice, TFile, MarkdownRenderer, requestUrl, loadPdfJs } from 'obsidian';
import type StudyConductorPlugin from '../main';
import { StudyMethod, SRSRating, NoteStudyData } from '../types';
import { SessionNote, buildSession, computeMastery, updateDueDate, ensureNoteTracked } from '../session/orchestrator';
import { sanitizeFileName, timestamp, quizNoteContent, flashcardsNoteSkeleton, sourceRef } from '../methods/export';
import { scheduleCard, nextIntervalLabel, getDueCards } from '../methods/srs';
import { analyzeFeynman, FeynmanAnalysis } from '../methods/feynman';
import { generateQuestions, scoreAnswer, RecallQuestion } from '../methods/recall';
import { explain, gatherMaterial, ClaudeFailure, ParseFailure, SourceNote, DIRECT_LIMIT } from '../methods/explain';
import { fetchUrlSource, extractPdfText, SourceError, FetchPage, PdfJsLike } from '../methods/sources';
import { mindmapPrompt, parseMindTree, toMermaid, toCanvas, toOutline, countNodes, MindNode, MindSource } from '../methods/mindmap';
import { summarizeNote } from '../methods/summarize';
import { ActivityPanel, PanelAction, makeAsk } from './activity';
import { MODELS, EFFORTS, askClaude } from '../claude';
import { ContextDeps, focusedContext, coverageContext, summaryContext, isLargeNote, hasFreshDigest } from '../methods/context';
import { startSession as startSocratic, answerTurn, overallPercent, SocraticCommand } from '../methods/socratic';
import { Mistake, Verdict } from '../tracking/mistakes';
import { ReviseItem, KIND_LABEL, generateRevisionQuestions, judgeAnswer } from '../methods/revise';
import { generateFlashcards, appendCardsToNote } from '../methods/flashcards';
import { generateQuiz, QuizQuestion } from '../methods/quiz';
import { computeStreak, buildHeatmap } from '../tracking/activity';

export const VIEW_TYPE = 'study-conductor-session';

type Screen = 'dashboard' | 'srs' | 'feynman' | 'recall' | 'socratic' | 'summary' | 'explain' | 'quiz' | 'revise';

const REVISE_BATCH = 8;

const SUMMARY_START = '<!-- sc-summary:start -->';
const SUMMARY_END = '<!-- sc-summary:end -->';

export class SessionView extends ItemView {
  private plugin: StudyConductorPlugin;
  private sessionNotes: SessionNote[] = [];
  private currentIndex = 0;
  private screen: Screen = 'dashboard';
  private masteryBefore: number[] = [];
  private quiz: QuizQuestion[] = [];
  private quizIndex = 0;
  private quizCorrect = 0;
  private quizSaved: TFile | null = null;
  private reviseDue: Mistake[] = [];
  private reviseItems: ReviseItem[] | null = null;
  private reviseIndex = 0;
  private reviseResults: Verdict[] = [];

  constructor(leaf: WorkspaceLeaf, plugin: StudyConductorPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return 'Study Conductor'; }
  getIcon() { return 'graduation-cap'; }

  async onOpen() {
    this.render();
  }

  async onClose() {}

  // Only the dashboard re-renders by default so typed answers on study screens are not wiped.
  refresh(all = false) {
    if (all || this.screen === 'dashboard') this.render();
  }

  private render() {
    const root = this.containerEl.children[1] as HTMLElement;
    root.empty();
    root.addClass('sc-view');

    switch (this.screen) {
      case 'dashboard': this.renderDashboard(root); break;
      case 'srs': this.renderSRS(root, this.sessionNotes[this.currentIndex]); break;
      case 'feynman': this.renderFeynman(root, this.sessionNotes[this.currentIndex]); break;
      case 'recall': this.renderRecall(root, this.sessionNotes[this.currentIndex]); break;
      case 'socratic': this.renderSocratic(root, this.sessionNotes[this.currentIndex]); break;
      case 'summary': this.renderSummary(root); break;
      case 'explain': this.renderExplain(root); break;
      case 'quiz': this.renderQuiz(root, this.sessionNotes[this.currentIndex]); break;
      case 'revise': this.renderRevise(root); break;
    }
  }

  private async loadNote(path: string): Promise<SessionNote | null> {
    const data = this.plugin.store.getNoteData(path);
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!data || !(file instanceof TFile)) {
      new Notice('Note file not found.');
      return null;
    }
    return { file, data, content: await this.app.vault.read(file) };
  }

  private requireClaude(): boolean {
    if (this.plugin.claudeAvailable && this.plugin.store.settings.claudeEnabled) return true;
    new Notice('Claude is not available.');
    return false;
  }

  private asSource(note: SessionNote): SourceNote {
    return { path: note.file.path, title: note.file.basename, content: note.content, mtime: note.file.stat.mtime };
  }

  private contextDeps(panel?: ActivityPanel): ContextDeps {
    const claudePath = this.plugin.store.settings.claudePath;
    return {
      digests: this.plugin.digests,
      ask: panel ? makeAsk(panel, claudePath) : (prompt) => askClaude(prompt, claudePath),
      reporter: panel,
    };
  }

  // Builds the text Claude sees for a note outside a live panel (dashboard buttons). Long notes are read through
  // their digest, which is built once and saved, so warn that the first run takes longer.
  private async dashboardContext(note: SessionNote, build: (src: SourceNote, deps: ContextDeps) => Promise<string>): Promise<string | null> {
    const src = this.asSource(note);
    if (isLargeNote(src.content) && !hasFreshDigest(src, this.plugin.digests)) {
      new Notice(`Reading "${note.file.basename}" section by section for the first time. This can take a minute.`);
    }
    try {
      return await build(src, this.contextDeps());
    } catch (e) {
      const detail = e instanceof ClaudeFailure ? e.result.detail || e.result.error : e instanceof Error ? e.message : String(e);
      new Notice(`Claude could not read this note: ${String(detail).slice(0, 160)}`);
      return null;
    }
  }

  private showFailure(panel: ActivityPanel, e: unknown, actions: PanelAction[]) {
    if (e instanceof ClaudeFailure) panel.showFailure(e.result, actions);
    else if (e instanceof ParseFailure) panel.showParseFailure(e.raw, actions);
    else { panel.finish('failed', 'Something went wrong', e instanceof Error ? e.message : String(e)); console.error(e); }
  }

  // Runs an async action with the button disabled and a busy label, restoring it afterwards.
  private async withBusy(btn: HTMLButtonElement, busyText: string, action: () => Promise<void>) {
    const original = btn.textContent ?? '';
    btn.textContent = busyText;
    btn.setAttribute('disabled', 'true');
    try {
      await action();
    } finally {
      btn.textContent = original;
      btn.removeAttribute('disabled');
    }
  }

  // ---- Dashboard ----

  private renderDashboard(root: HTMLElement) {
    const dash = root.createDiv({ cls: 'sc-dashboard' });

    const dueNotes = this.plugin.store.getDueNotes();
    const allNotes = this.plugin.store.getAllNotes();
    const avgMastery = allNotes.length
      ? Math.round(allNotes.reduce((s, n) => s + n.mastery, 0) / allNotes.length)
      : 0;

    // Header row: title + track current note button
    const headerRow = dash.createDiv({ cls: 'sc-dashboard-header' });
    const greet = headerRow.createDiv({ cls: 'sc-greeting' });
    greet.createDiv({ cls: 'sc-greeting-label', text: new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' }) });
    const title = greet.createEl('h2', { cls: 'sc-greeting-title' });
    title.appendText('Study Conductor');

    const headerBtns = headerRow.createDiv({ cls: 'sc-header-btns' });

    const explainBtn = headerBtns.createEl('button', { cls: 'sc-btn sc-btn-secondary', text: 'Explain concept' });
    explainBtn.addEventListener('click', () => {
      this.explainMode = 'explain';
      this.screen = 'explain';
      this.render();
    });

    const mindmapBtn = headerBtns.createEl('button', { cls: 'sc-btn sc-btn-secondary', text: 'Mind map' });
    mindmapBtn.addEventListener('click', () => {
      this.explainMode = 'mindmap';
      this.screen = 'explain';
      this.render();
    });

    const trackBtn = headerBtns.createEl('button', { cls: 'sc-btn sc-btn-secondary', text: 'Track open note' });
    trackBtn.addEventListener('click', async () => {
      await this.plugin.trackCurrentNote();
      this.render();
    });

    // Stats
    const grid = dash.createDiv({ cls: 'sc-stat-grid' });
    this.statCard(grid, 'Due Now', String(dueNotes.length), '');
    this.statCard(grid, 'Total Tracked', String(allNotes.length), 'notes');
    this.statCard(grid, 'Avg Mastery', `${avgMastery}%`, 'across all notes');
    const activity = this.plugin.store.getActivity();
    const streak = computeStreak(activity);
    this.statCard(grid, 'Streak', String(streak), streak === 1 ? 'day' : 'days');
    const openMistakes = this.plugin.mistakes.open();
    const dueMistakes = this.plugin.mistakes.due();
    this.statCard(grid, 'Mistakes', String(openMistakes.length), `${dueMistakes.length} due to revise`);

    this.renderHeatmap(dash, activity);

    // Start session button
    const startBtn = dash.createEl('button', { cls: 'sc-btn sc-btn-primary', text: 'Start Study Session' });
    startBtn.addEventListener('click', () => this.startSession());
    if (dueNotes.length === 0) startBtn.setAttribute('disabled', 'true');

    if (openMistakes.length > 0) {
      const reviseBtn = dash.createEl('button', {
        cls: 'sc-btn sc-btn-secondary',
        text: dueMistakes.length ? `Revise mistakes (${dueMistakes.length} due)` : 'Revise mistakes (none due yet)',
      });
      if (dueMistakes.length === 0) reviseBtn.setAttribute('disabled', 'true');
      reviseBtn.addEventListener('click', () => this.startRevision());
    }

    // All tracked notes — always shown
    if (allNotes.length === 0) {
      const empty = dash.createDiv({ cls: 'sc-empty' });
      empty.createDiv({ cls: 'sc-empty-title', text: 'No notes tracked yet.' });
      empty.createDiv({ cls: 'sc-empty-sub', text: 'Open a note and click "Track open note" above, or right-click any note in the file explorer.' });
      return;
    }

    dash.createDiv({ cls: 'sc-section-label', text: 'Tracked notes' }).style.marginTop = '20px';
    const list = dash.createDiv({ cls: 'sc-note-queue' });
    const sorted = [...allNotes].sort((a, b) => {
      // Due notes first, then by mastery ascending
      const aDue = a.dueDate <= Date.now();
      const bDue = b.dueDate <= Date.now();
      if (aDue !== bDue) return aDue ? -1 : 1;
      return a.mastery - b.mastery;
    });

    for (const note of sorted) {
      const row = list.createDiv({ cls: 'sc-note-row' });
      const badge = row.createSpan({ cls: `sc-method-badge badge-${note.suggestedMethod}` });
      badge.textContent = note.suggestedMethod.toUpperCase();
      row.createSpan({ cls: 'sc-note-title', text: note.notePath.split('/').pop()?.replace(/\.md$/, '') ?? note.notePath });
      const masteryWrap = row.createDiv({ cls: 'sc-mastery-bar' });
      const fill = masteryWrap.createDiv({ cls: 'sc-mastery-fill' });
      fill.style.width = `${note.mastery}%`;
      row.createSpan({ cls: 'sc-mastery-pct', text: `${note.mastery}%` });
      const dueEl = row.createSpan({ cls: 'sc-note-due' });
      dueEl.textContent = this.formatDueLabel(note.dueDate);
      if (note.dueDate < Date.now()) dueEl.addClass('overdue');

      const actions = row.createDiv({ cls: 'sc-row-actions' });

      const studyNow = actions.createEl('button', { cls: 'sc-btn sc-btn-secondary sc-row-btn', text: 'Study' });
      studyNow.addEventListener('click', async (e) => {
        e.stopPropagation();
        const sessionNote = await this.loadNote(note.notePath);
        if (!sessionNote) return;
        this.sessionNotes = [sessionNote];
        this.currentIndex = 0;
        this.masteryBefore = [note.mastery];
        this.routeToMethod(note.suggestedMethod);
      });

      const quizBtn = actions.createEl('button', { cls: 'sc-btn sc-btn-secondary sc-row-btn', text: 'Quiz' });
      quizBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!this.requireClaude()) return;
        await this.withBusy(quizBtn, 'Generating...', async () => {
          const sessionNote = await this.loadNote(note.notePath);
          if (!sessionNote) return;
          const material = await this.dashboardContext(sessionNote, (src, deps) => coverageContext(src, deps));
          if (material === null) return;
          const questions = await generateQuiz(material, this.plugin.store.settings.claudePath);
          if (questions.length === 0) { new Notice('Could not generate a quiz. Try again.'); return; }
          this.sessionNotes = [sessionNote];
          this.currentIndex = 0;
          this.masteryBefore = [note.mastery];
          this.loadQuiz(questions);
          this.screen = 'quiz';
        });
        if (this.screen === 'quiz') this.render();
      });

      const cardsBtn = actions.createEl('button', { cls: 'sc-btn sc-btn-secondary sc-row-btn', text: 'Cards' });
      cardsBtn.setAttribute('title', 'Generate flashcards with Claude');
      cardsBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!this.requireClaude()) return;
        let added = 0;
        await this.withBusy(cardsBtn, 'Generating...', async () => {
          const f = this.app.vault.getAbstractFileByPath(note.notePath);
          if (!(f instanceof TFile)) { new Notice('Note file not found.'); return; }
          added = await this.generateCards(f);
        });
        if (added > 0) this.render();
      });

      const summarizeBtn = actions.createEl('button', { cls: 'sc-btn sc-btn-secondary sc-row-btn', text: 'Summarize' });
      summarizeBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!this.requireClaude()) return;
        await this.withBusy(summarizeBtn, 'Summarizing...', async () => {
          const sessionNote = await this.loadNote(note.notePath);
          if (!sessionNote) return;
          const material = await this.dashboardContext(sessionNote, (src, deps) => summaryContext(src, deps));
          if (material === null) return;
          const result = await summarizeNote(material, this.plugin.store.settings.claudePath);
          if (!result.success) { new Notice('Summarization failed. Try again.'); return; }
          await this.app.vault.process(sessionNote.file, (existing) => {
            const stripped = existing
              .replace(/\n*<!-- sc-summary:start -->[\s\S]*?<!-- sc-summary:end -->\n?/g, '')
              .replace(/\n*---summary---[\s\S]*?---end-summary---\n?/g, '')
              .trimEnd();
            return `${stripped}\n\n${SUMMARY_START}\n${result.markdown}\n${SUMMARY_END}\n`;
          });
          new Notice(`Summary saved to "${sessionNote.file.basename}".`);
        });
      });

      const untrack = actions.createEl('button', { cls: 'sc-btn sc-btn-danger sc-row-btn', text: 'Remove' });
      untrack.addEventListener('click', async (e) => {
        e.stopPropagation();
        await this.plugin.store.removeNote(note.notePath);
        this.render();
      });
    }

  }

  private statCard(parent: HTMLElement, label: string, value: string, sub: string) {
    const card = parent.createDiv({ cls: 'sc-stat-card' });
    card.createDiv({ cls: 'sc-stat-label', text: label });
    card.createDiv({ cls: 'sc-stat-value', text: value });
    if (sub) card.createDiv({ cls: 'sc-stat-sub', text: sub });
  }

  private renderHeatmap(parent: HTMLElement, activity: Record<string, number>) {
    const wrap = parent.createDiv({ cls: 'sc-heatmap-wrap' });
    const head = wrap.createDiv({ cls: 'sc-heatmap-head' });
    head.createSpan({ cls: 'sc-section-label', text: 'Activity' });
    const days = buildHeatmap(activity, 15);
    const total = days.reduce((s, d) => s + d.count, 0);
    head.createSpan({ cls: 'sc-heatmap-total', text: `${total} reviews in 15 weeks` });

    const grid = wrap.createDiv({ cls: 'sc-heatmap' });
    for (const day of days) {
      const cell = grid.createDiv({ cls: `sc-heat-cell heat-${day.level}` });
      if (day.future) cell.addClass('heat-future');
      cell.setAttribute('title', `${day.key}: ${day.count} review${day.count === 1 ? '' : 's'}`);
    }
  }

  // A note that is not tracked yet: used so the quiz and flashcard tools work on any note.
  private blankNoteData(path: string): NoteStudyData {
    return { notePath: path, mastery: 0, dueDate: Date.now(), lastStudied: 0, suggestedMethod: 'recall', methods: {} };
  }

  private async ensureFolder(folder: string) {
    let current = '';
    for (const part of folder.split('/').filter(Boolean)) {
      current = current ? `${current}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(current)) {
        try { await this.app.vault.createFolder(current); } catch { /* created concurrently */ }
      }
    }
  }

  // The note that holds flashcards when they are kept apart from the source note.
  private async flashcardsNoteFor(source: TFile): Promise<TFile> {
    const folder = `${this.plugin.store.settings.explainFolder}/Flashcards`;
    await this.ensureFolder(folder);
    const path = `${folder}/${sanitizeFileName(source.basename)} flashcards.md`;
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) return existing;
    return await this.app.vault.create(path, flashcardsNoteSkeleton(source.basename, source.path));
  }

  // Writes new flashcards for a note, tracked or not. Returns how many were added. The note that ends up
  // holding the cards (the source note, or a separate flashcards note) is tracked so the cards can be reviewed.
  private async generateCards(file: TFile): Promise<number> {
    const settings = this.plugin.store.settings;
    const content = await this.app.vault.read(file);
    const sessionNote: SessionNote = { file, data: this.plugin.store.getNoteData(file.path) ?? this.blankNoteData(file.path), content };
    const material = await this.dashboardContext(sessionNote, (src, deps) => coverageContext(src, deps));
    if (material === null) return 0;

    const separate = settings.cardsTarget === 'separate';
    const target = separate ? await this.flashcardsNoteFor(file) : file;
    const targetContent = separate ? await this.app.vault.read(target) : content;
    const frontsOf = (text: string) => [...text.matchAll(/^Q::\s*(.+)$/gm)].map(m => m[1].trim());
    const existingFronts = [...new Set([...frontsOf(content), ...frontsOf(targetContent)])];

    const cards = await generateFlashcards(material, settings.claudePath, existingFronts);
    if (cards.length === 0) { new Notice('Could not generate flashcards. Try again.'); return 0; }

    let added = 0;
    let newContent = '';
    await this.app.vault.process(target, (existing) => {
      const result = appendCardsToNote(existing, cards);
      added = result.added;
      newContent = result.content;
      return result.content;
    });
    if (added === 0) { new Notice('No new flashcards: all generated cards already exist.'); return 0; }

    const hadCards = (this.plugin.store.getNoteData(target.path)?.methods.srs?.cards.length ?? 0) > 0;
    const synced = await ensureNoteTracked(target, newContent, this.plugin.store);
    const updated = {
      ...synced,
      suggestedMethod: hadCards ? synced.suggestedMethod : 'srs' as StudyMethod,
      dueDate: Math.min(synced.dueDate, Date.now()),
    };
    await this.plugin.store.setNoteData(updated);
    new Notice(separate
      ? `Added ${added} flashcards to "${target.path}".`
      : `Added ${added} flashcards to "${file.basename}".`);
    return added;
  }

  private loadQuiz(questions: QuizQuestion[]) {
    this.quiz = questions;
    this.quizIndex = 0;
    this.quizCorrect = 0;
    this.quizSaved = null;
  }

  // Quiz and flashcards for any note, from the file menu or the command palette.
  async quickQuiz(file: TFile) {
    if (!this.requireClaude()) return;
    const content = await this.app.vault.read(file);
    const data = this.plugin.store.getNoteData(file.path) ?? this.blankNoteData(file.path);
    const sessionNote: SessionNote = { file, data, content };
    new Notice(`Writing a quiz for "${file.basename}"...`);
    const material = await this.dashboardContext(sessionNote, (src, deps) => coverageContext(src, deps));
    if (material === null) return;
    const questions = await generateQuiz(material, this.plugin.store.settings.claudePath);
    if (questions.length === 0) { new Notice('Could not generate a quiz. Try again.'); return; }
    this.sessionNotes = [sessionNote];
    this.currentIndex = 0;
    this.masteryBefore = [data.mastery];
    this.loadQuiz(questions);
    this.screen = 'quiz';
    this.render();
  }

  async quickCards(file: TFile) {
    if (!this.requireClaude()) return;
    new Notice(`Writing flashcards for "${file.basename}"...`);
    const added = await this.generateCards(file);
    if (added > 0) this.refresh();
  }

  private async saveQuizAsNote(note: SessionNote, finished: boolean): Promise<TFile | null> {
    if (this.quizSaved) return this.quizSaved;
    const folder = `${this.plugin.store.settings.explainFolder}/Quizzes`;
    await this.ensureFolder(folder);
    const stamp = new Date();
    const fileStamp = timestamp(stamp).replace(':', '');
    const path = `${folder}/${sanitizeFileName(note.file.basename)} quiz ${fileStamp}.md`;
    const score = finished ? { correct: this.quizCorrect, total: this.quiz.length } : null;
    const content = quizNoteContent(note.file.basename, note.file.path, this.quiz, score, timestamp(stamp));
    try {
      const file = await this.app.vault.create(path, content);
      this.quizSaved = file;
      new Notice(`Quiz saved to "${path}".`);
      return file;
    } catch (e) {
      new Notice(`Could not save the quiz: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  // The score counts toward mastery only for tracked notes; any note's quiz still counts toward the streak.
  private async recordQuizScore(note: SessionNote, pct: number) {
    if (this.plugin.store.getNoteData(note.file.path)) await this.saveRecallResult(note, pct);
    else await this.plugin.store.logActivity();
  }

  // ---- Session start ----

  private async startSession() {
    const notes = await buildSession(
      this.plugin.store,
      this.app.vault,
      this.plugin.store.settings.sessionSize,
    );
    if (notes.length === 0) {
      new Notice('No notes due. Add notes to the study queue first.');
      return;
    }
    this.sessionNotes = notes;
    this.currentIndex = 0;
    this.masteryBefore = notes.map(n => n.data.mastery);
    this.routeToMethod(notes[0].data.suggestedMethod);
  }

  private routeToMethod(method: StudyMethod) {
    this.screen = method;
    this.render();
  }

  private nextNote() {
    this.currentIndex += 1;
    if (this.currentIndex >= this.sessionNotes.length) {
      this.screen = 'summary';
      this.render();
    } else {
      const note = this.sessionNotes[this.currentIndex];
      this.routeToMethod(note.data.suggestedMethod);
    }
  }

  // ---- Session header helpers ----

  private sessionHeader(parent: HTMLElement, method: StudyMethod): void {
    const header = parent.createDiv({ cls: 'sc-session-header' });
    const meta = header.createDiv({ cls: 'sc-session-meta' });
    const pill = meta.createSpan({ cls: 'sc-session-pill' });
    pill.textContent = method.toUpperCase();
    if (method === 'feynman') pill.addClass('pill-feynman');
    if (method === 'recall') pill.addClass('pill-recall');
    if (method === 'socratic') pill.addClass('pill-socratic');
    meta.createSpan({
      cls: 'sc-session-progress-text',
      text: `Note ${this.currentIndex + 1} of ${this.sessionNotes.length}`,
    });
    const close = header.createDiv({ cls: 'sc-session-close', text: 'x' });
    close.addEventListener('click', () => { this.screen = 'dashboard'; this.render(); });
  }

  private progressBar(parent: HTMLElement) {
    const bar = parent.createDiv({ cls: 'sc-progress-bar' });
    const fill = bar.createDiv({ cls: 'sc-progress-fill' });
    const pct = this.sessionNotes.length
      ? Math.round((this.currentIndex / this.sessionNotes.length) * 100)
      : 0;
    fill.style.width = `${pct}%`;
  }

  private methodChips(parent: HTMLElement, activeMethod: StudyMethod, note: SessionNote) {
    const chips = parent.createDiv({ cls: 'sc-method-chips' });
    const methods: StudyMethod[] = ['srs', 'feynman', 'recall', 'socratic'];
    for (const m of methods) {
      const chip = chips.createSpan({ cls: 'sc-chip', text: m.toUpperCase() });
      if (m === activeMethod) chip.addClass(`chip-active-${m}`);
      chip.addEventListener('click', () => {
        note.data.suggestedMethod = m;
        this.routeToMethod(m);
      });
    }
  }

  // ---- SRS screen ----

  private renderSRS(root: HTMLElement, note: SessionNote) {
    const screen = root.createDiv({ cls: 'sc-session-screen' });
    this.sessionHeader(screen, 'srs');
    this.progressBar(screen);
    this.methodChips(screen, 'srs', note);

    const cards = note.data.methods.srs?.cards ?? [];
    const dueCards = getDueCards(cards);

    if (dueCards.length === 0) {
      screen.createDiv({ cls: 'sc-empty' }).createDiv({ cls: 'sc-empty-title', text: 'No cards due in this note.' });
      const next = screen.createEl('button', { cls: 'sc-btn sc-btn-primary', text: 'Next Note' });
      next.addEventListener('click', () => this.nextNote());
      return;
    }

    const card = dueCards[0];
    let revealed = false;

    // Context pill
    const pill = screen.createDiv({ cls: 'sc-note-context-pill' });
    pill.createSpan({ text: note.file.basename });

    // Card
    const cardEl = screen.createDiv({ cls: 'sc-flashcard' });
    cardEl.createSpan({ cls: 'sc-card-side-label', text: 'Front' });
    cardEl.createSpan({ cls: 'sc-card-ref', text: `${dueCards.length} due` });
    const question = cardEl.createDiv({ cls: 'sc-card-question' });
    question.textContent = card.front;
    const hint = cardEl.createDiv({ cls: 'sc-card-hint', text: 'Click to reveal answer' });

    // Answer panel (hidden until reveal)
    const answerPanel = screen.createDiv({ cls: 'sc-card-answer-panel' });
    answerPanel.style.display = 'none';
    answerPanel.createDiv({ cls: 'sc-answer-label', text: 'Answer' });
    const answerText = answerPanel.createDiv({ cls: 'sc-answer-text' });
    answerText.textContent = card.back;

    // Rating (hidden until reveal)
    screen.createDiv({ cls: 'sc-section-label', text: 'How well did you remember?' });
    const ratingGrid = screen.createDiv({ cls: 'sc-rating-grid' });
    ratingGrid.style.display = 'none';

    const ratings: Array<{ label: string; cls: string; rating: SRSRating }> = [
      { label: 'Again', cls: 'rating-again', rating: 0 },
      { label: 'Hard', cls: 'rating-hard', rating: 1 },
      { label: 'Good', cls: 'rating-good', rating: 2 },
      { label: 'Easy', cls: 'rating-easy', rating: 3 },
    ];

    for (const r of ratings) {
      const btn = ratingGrid.createDiv({ cls: `sc-rating-btn ${r.cls}` });
      btn.createDiv({ cls: 'sc-rating-label', text: r.label });
      btn.createDiv({ cls: 'sc-rating-interval', text: nextIntervalLabel(card, r.rating) });
      btn.addEventListener('click', async () => {
        const updatedCard = scheduleCard(card, r.rating);
        const srsData = note.data.methods.srs!;
        srsData.cards = srsData.cards.map(c => c.front === card.front ? updatedCard : c);
        srsData.lastReviewed = Date.now();
        const updated = updateDueDate(note.data, 'srs');
        updated.mastery = computeMastery(updated);
        note.data = updated;
        this.sessionNotes[this.currentIndex] = note;
        await this.plugin.store.setNoteData(updated);
        await this.plugin.store.logActivity();
        // Stay on this note while it still has due cards
        if (getDueCards(srsData.cards).length > 0) this.render();
        else this.nextNote();
      });
    }

    // Reveal on click
    const reveal = () => {
      if (revealed) return;
      revealed = true;
      hint.style.display = 'none';
      cardEl.style.cursor = 'default';
      answerPanel.style.display = 'block';
      ratingGrid.style.display = 'grid';
      cardEl.removeEventListener('click', reveal);
    };
    cardEl.addEventListener('click', reveal);
  }

  // ---- Feynman screen ----

  private renderFeynman(root: HTMLElement, note: SessionNote) {
    const screen = root.createDiv({ cls: 'sc-session-screen' });
    this.sessionHeader(screen, 'feynman');
    this.progressBar(screen);
    this.methodChips(screen, 'feynman', note);

    const layout = screen.createDiv({ cls: 'sc-feynman-layout' });

    // Source panel
    const sourcePanel = layout.createDiv({ cls: 'sc-feynman-panel' });
    const sourceTitleRow = sourcePanel.createDiv({ cls: 'sc-feynman-source-title-row' });
    sourceTitleRow.createSpan({ cls: 'sc-panel-title', text: 'Source Note' });
    const sourceActions = sourceTitleRow.createDiv({ cls: 'sc-feynman-source-actions' });

    const openBtn = sourceActions.createEl('button', { cls: 'sc-icon-btn', title: 'Open in new tab' });
    openBtn.textContent = 'open';
    openBtn.addEventListener('click', () => {
      this.app.workspace.getLeaf('tab').openFile(note.file);
    });

    let sourceVisible = true;
    const hideBtn = sourceActions.createEl('button', { cls: 'sc-icon-btn', title: 'Hide source' });
    hideBtn.textContent = 'hide';
    const excerpt = sourcePanel.createDiv({ cls: 'sc-source-excerpt' });
    excerpt.textContent = note.content.slice(0, 1500);
    hideBtn.addEventListener('click', () => {
      sourceVisible = !sourceVisible;
      excerpt.style.display = sourceVisible ? 'block' : 'none';
      hideBtn.textContent = sourceVisible ? 'hide' : 'show';
    });

    // Explanation panel
    const explainPanel = layout.createDiv({ cls: 'sc-feynman-panel' });
    explainPanel.createDiv({ cls: 'sc-panel-title', text: 'Explain It Simply' });
    const textarea = explainPanel.createEl('textarea', { cls: 'sc-textarea' });
    textarea.placeholder = 'Explain this concept as if teaching someone with no background. Use an analogy if you can...';

    // Capture availability once at render time so button text and click handler agree
    const useClaudeFeynman = this.plugin.claudeAvailable && this.plugin.store.settings.claudeEnabled;

    const analyzeBtn = explainPanel.createEl('button', { cls: 'sc-btn sc-btn-primary' });
    analyzeBtn.textContent = useClaudeFeynman ? 'Analyze with Claude' : 'Analyze (Claude offline - self-rate)';

    // Live Claude activity (shown while analyzing, kept afterwards)
    const panelHost = layout.createDiv();

    // Gap analysis (shown after analyze)
    const gapSection = layout.createDiv({ cls: 'sc-gap-analysis' });
    gapSection.style.display = 'none';

    const complete = async (analysis: FeynmanAnalysis, fromClaude = true) => {
      // Gaps Claude found are remembered as mistakes to revise later (critical ones first)
      if (fromClaude) {
        const gaps = analysis.gaps.filter(g => g.severity !== 'ok').sort((a, b) => (a.severity === 'critical' ? 0 : 1) - (b.severity === 'critical' ? 0 : 1)).slice(0, 3);
        void this.plugin.mistakes.addMany(gaps.map(g => ({
          notePath: note.file.path, noteTitle: note.file.basename, kind: 'feynman' as const, text: g.text,
        })));
      }

      // Update feynman data
      const feynman = note.data.methods.feynman ?? { attempts: 0, lastClarityScore: 0, lastStudied: 0 };
      feynman.attempts += 1;
      feynman.lastClarityScore = analysis.clarityScore;
      feynman.lastStudied = Date.now();
      note.data.methods.feynman = feynman;
      const updated = updateDueDate(note.data, 'feynman');
      updated.mastery = computeMastery(updated);
      note.data = updated;
      this.sessionNotes[this.currentIndex] = note;
      await this.plugin.store.setNoteData(updated);
      await this.plugin.store.logActivity();

      // Show gap analysis
      gapSection.empty();
      gapSection.style.display = 'block';

      const titleRow = gapSection.createDiv({ cls: 'sc-gap-title-row' });
      titleRow.createSpan({ cls: 'sc-gap-title', text: 'Gap Analysis' });
      const scoreWrap = titleRow.createDiv();
      scoreWrap.createSpan({ cls: 'sc-clarity-score-label', text: 'Clarity score' });
      scoreWrap.createSpan({ cls: 'sc-clarity-value', text: `${analysis.clarityScore}%` });

      const gapList = gapSection.createDiv({ cls: 'sc-gap-list' });
      for (const gap of analysis.gaps) {
        const item = gapList.createDiv({ cls: `sc-gap-item gap-${gap.severity}` });
        item.createDiv({ cls: `sc-gap-dot dot-${gap.severity}` });
        item.createDiv({ cls: 'sc-gap-text', text: gap.text });
      }
      if (analysis.feedback) gapSection.createDiv({ cls: 'sc-score-feedback', text: analysis.feedback });

      const actions = gapSection.createDiv({ cls: 'sc-feynman-actions' });
      const revise = actions.createEl('button', { cls: 'sc-btn sc-btn-secondary', text: 'Revise explanation' });
      revise.addEventListener('click', () => {
        gapSection.style.display = 'none';
        analyzeBtn.textContent = 'Analyze again';
        analyzeBtn.removeAttribute('disabled');
      });
      const cont = actions.createEl('button', { cls: 'sc-btn sc-btn-primary', text: 'Mark and continue' });
      cont.addEventListener('click', () => this.nextNote());
    };

    const selfRated = (score: number): FeynmanAnalysis => ({
      clarityScore: score,
      gaps: [{ severity: 'moderate', text: 'Self-rated. Claude did not score this explanation.' }],
      feedback: '',
    });

    analyzeBtn.addEventListener('click', async () => {
      const explanation = textarea.value.trim();
      if (!explanation) { new Notice('Please write your explanation first.'); return; }
      analyzeBtn.textContent = useClaudeFeynman ? 'Analyzing...' : 'Processing...';
      analyzeBtn.setAttribute('disabled', 'true');
      gapSection.style.display = 'none';
      panelHost.empty();

      if (!useClaudeFeynman) {
        await complete({
          clarityScore: 50,
          gaps: [{ severity: 'moderate', text: 'Claude unavailable. Self-rate your explanation.' }],
          feedback: 'Claude is not available. Rate how well you think you explained the concept.',
        }, false);
        return;
      }

      const panel = new ActivityPanel(panelHost, 'Claude is working', 'Analyzing your explanation against the source note');
      const ask = makeAsk(panel, this.plugin.store.settings.claudePath);

      const actionsOnFailure = (): PanelAction[] => [
        { label: 'Retry', primary: true, onClick: () => { analyzeBtn.removeAttribute('disabled'); analyzeBtn.click(); } },
        { label: 'Self-rate instead', onClick: () => panel.addSelfRate(async (score) => { await complete(selfRated(score), false); }) },
      ];

      let material: string;
      try {
        material = await focusedContext(this.asSource(note), explanation, this.contextDeps(panel));
      } catch (e) {
        analyzeBtn.textContent = 'Analyze again';
        analyzeBtn.removeAttribute('disabled');
        this.showFailure(panel, e, actionsOnFailure());
        return;
      }
      const outcome = await analyzeFeynman(material, explanation, (p) => ask(p));

      if (outcome.ok === false) {
        analyzeBtn.textContent = 'Analyze again';
        analyzeBtn.removeAttribute('disabled');
        if (outcome.reason === 'claude') panel.showFailure(outcome.result, actionsOnFailure());
        else panel.showParseFailure(outcome.raw, actionsOnFailure());
        return;
      }

      panel.step('Read result').done(`score ${outcome.analysis.clarityScore}`);
      panel.complete();
      await complete(outcome.analysis);
    });
  }

  // ---- Recall screen ----

  private renderRecall(root: HTMLElement, note: SessionNote) {
    const screen = root.createDiv({ cls: 'sc-session-screen' });
    this.sessionHeader(screen, 'recall');
    this.progressBar(screen);
    this.methodChips(screen, 'recall', note);

    const questions = generateQuestions(note.content);
    if (questions.length === 0) {
      screen.createDiv({ cls: 'sc-empty' }).createDiv({
        cls: 'sc-empty-title',
        text: 'No questions could be generated from this note. Try adding headings or bold terms.',
      });
      const next = screen.createEl('button', { cls: 'sc-btn sc-btn-primary', text: 'Next Note' });
      next.addEventListener('click', () => this.nextNote());
      return;
    }

    const q: RecallQuestion = questions[Math.floor(Math.random() * questions.length)];
    screen.createDiv({ cls: 'sc-question-box', text: q.question });

    const textarea = screen.createEl('textarea', { cls: 'sc-textarea' });
    textarea.placeholder = 'Type your answer here...';

    const scorePanel = screen.createDiv({ cls: 'sc-score-panel' });
    scorePanel.style.display = 'none';

    const revealBtn = screen.createEl('button', { cls: 'sc-btn sc-btn-primary', text: 'Reveal and Score' });
    revealBtn.addEventListener('click', async () => {
      if (!textarea.value.trim()) { new Notice('Write your answer first.'); return; }

      // Capture at click time is fine here — button renders after claudeAvailable settles for recall
      const useClaudeRecall = this.plugin.claudeAvailable && this.plugin.store.settings.claudeEnabled;
      revealBtn.textContent = useClaudeRecall ? 'Scoring with Claude...' : 'Revealing...';
      revealBtn.setAttribute('disabled', 'true');

      scorePanel.empty();
      scorePanel.style.display = 'block';

      if (useClaudeRecall) {
        const panel = new ActivityPanel(scorePanel, 'Claude is scoring your answer', 'Comparing your answer with the source note');
        const ask = makeAsk(panel, this.plugin.store.settings.claudePath);

        const showScore = async (score: number, feedback: string) => {
          await this.saveRecallResult(note, score);
          this.recordRecallMistake(note, q.question, textarea.value, score, feedback);
          const scoreEl = scorePanel.createDiv({ cls: 'sc-score-value' });
          scoreEl.textContent = `${score}/100`;
          scoreEl.style.color = score >= 70 ? 'var(--color-green)' : score >= 40 ? 'var(--color-orange)' : 'var(--color-red)';
          if (feedback) scorePanel.createDiv({ cls: 'sc-score-feedback', text: feedback });
          revealBtn.style.display = 'none';
          const nextBtn = screen.createEl('button', { cls: 'sc-btn sc-btn-primary', text: 'Next Note' });
          nextBtn.addEventListener('click', () => this.nextNote());
        };

        const actions: PanelAction[] = [
          { label: 'Retry', primary: true, onClick: () => revealBtn.click() },
          { label: 'Self-rate instead', onClick: () => panel.addSelfRate(async (score) => {
            panel.destroy();
            await showScore(score, 'Self-rated.');
          }) },
        ];

        let material: string;
        try {
          material = await focusedContext(this.asSource(note), q.question, this.contextDeps(panel));
        } catch (e) {
          revealBtn.textContent = 'Reveal and Score';
          revealBtn.removeAttribute('disabled');
          this.showFailure(panel, e, actions);
          return;
        }
        const outcome = await scoreAnswer(q.question, material, textarea.value, (p) => ask(p));

        if (outcome.ok === false) {
          revealBtn.textContent = 'Reveal and Score';
          revealBtn.removeAttribute('disabled');
          if (outcome.reason === 'claude') panel.showFailure(outcome.result, actions);
          else panel.showParseFailure(outcome.raw, actions);
          return;
        }
        panel.step('Read result').done(`score ${outcome.score.score}`);
        panel.complete();
        await showScore(outcome.score.score, outcome.score.feedback);
      } else {
        // Self-rate: show input 0–100
        scorePanel.createDiv({ cls: 'sc-score-feedback', text: 'Claude is not available. Rate your answer from 0 to 100:' });
        const rateRow = scorePanel.createDiv({ cls: 'sc-self-rate-row' });
        const input = rateRow.createEl('input', { cls: 'sc-self-rate-input', type: 'number' });
        input.min = '0'; input.max = '100'; input.value = '70'; input.placeholder = '0–100';
        const confirmBtn = rateRow.createEl('button', { cls: 'sc-btn sc-btn-primary', text: 'Save' });
        confirmBtn.addEventListener('click', async () => {
          const score = Math.min(100, Math.max(0, parseInt(input.value, 10) || 0));
          await this.saveRecallResult(note, score);
          this.recordRecallMistake(note, q.question, textarea.value, score, '');
          scorePanel.empty();
          const scoreEl = scorePanel.createDiv({ cls: 'sc-score-value' });
          scoreEl.textContent = `${score}/100`;
          scoreEl.style.color = score >= 70 ? 'var(--color-green)' : score >= 40 ? 'var(--color-orange)' : 'var(--color-red)';
          revealBtn.style.display = 'none';
          const nextBtn = screen.createEl('button', { cls: 'sc-btn sc-btn-primary', text: 'Next Note' });
          nextBtn.addEventListener('click', () => this.nextNote());
        });
      }
    });
  }

  // A recall answer under 70 is remembered as a mistake to revise later.
  private recordRecallMistake(note: SessionNote, question: string, answer: string, score: number, feedback: string) {
    if (score >= 70) return;
    void this.plugin.mistakes.addMany([{
      notePath: note.file.path, noteTitle: note.file.basename, kind: 'recall',
      text: question, wrong: answer, key: feedback,
    }]);
  }

  private async saveRecallResult(note: SessionNote, score: number) {
    const recall = note.data.methods.recall ?? { questionsAnswered: 0, lastScore: 0, lastStudied: 0 };
    recall.questionsAnswered += 1;
    recall.lastScore = score;
    recall.lastStudied = Date.now();
    note.data.methods.recall = recall;
    const updated = updateDueDate(note.data, 'recall');
    updated.mastery = computeMastery(updated);
    note.data = updated;
    this.sessionNotes[this.currentIndex] = note;
    await this.plugin.store.setNoteData(updated);
    await this.plugin.store.logActivity();
  }

  // ---- Socratic screen ----

  private renderSocratic(root: HTMLElement, note: SessionNote) {
    const screen = root.createDiv({ cls: 'sc-session-screen' });
    this.sessionHeader(screen, 'socratic');
    this.progressBar(screen);
    this.methodChips(screen, 'socratic', note);

    if (!this.plugin.claudeAvailable || !this.plugin.store.settings.claudeEnabled) {
      const empty = screen.createDiv({ cls: 'sc-empty' });
      empty.createDiv({ cls: 'sc-empty-title', text: 'The Socratic tutor needs Claude.' });
      empty.createDiv({ cls: 'sc-empty-sub', text: 'Make sure Claude is enabled and available in the plugin settings, then reopen this screen.' });
      const next = screen.createEl('button', { cls: 'sc-btn sc-btn-primary', text: 'Next Note' });
      next.addEventListener('click', () => this.nextNote());
      return;
    }

    const claudePath = this.plugin.store.settings.claudePath;
    const title = note.file.basename;
    let state = note.data.methods.socratic ?? null;

    const intro = screen.createDiv({ cls: 'sc-tutor-intro' });
    const mapHost = screen.createDiv({ cls: 'sc-skillmap' });
    const transcript = screen.createDiv({ cls: 'sc-transcript' });
    const panelHost = screen.createDiv();
    const inputWrap = screen.createDiv({ cls: 'sc-tutor-input' });
    const answerArea = inputWrap.createEl('textarea', { cls: 'sc-textarea' });
    answerArea.placeholder = 'Your answer... (Ctrl+Enter to send)';
    const row = inputWrap.createDiv({ cls: 'sc-tutor-actions' });
    const sendBtn = row.createEl('button', { cls: 'sc-btn sc-btn-primary', text: 'Send' });
    const tellBtn = row.createEl('button', { cls: 'sc-btn sc-btn-secondary', text: 'Just tell me' });
    const harderBtn = row.createEl('button', { cls: 'sc-btn sc-btn-secondary', text: 'Harder' });
    const easierBtn = row.createEl('button', { cls: 'sc-btn sc-btn-secondary', text: 'Easier' });
    const exitBtn = row.createEl('button', { cls: 'sc-btn sc-btn-secondary', text: 'Save and exit' });
    exitBtn.addEventListener('click', () => { this.screen = 'dashboard'; this.render(); });
    const nextBtn = row.createEl('button', { cls: 'sc-btn sc-btn-secondary', text: 'Next note' });
    nextBtn.style.display = this.sessionNotes.length > 1 ? '' : 'none';
    nextBtn.addEventListener('click', () => this.nextNote());
    const controls = [sendBtn, tellBtn, harderBtn, easierBtn];

    const setBusy = (busy: boolean) => {
      for (const b of controls) { if (busy) b.setAttribute('disabled', 'true'); else b.removeAttribute('disabled'); }
      answerArea.disabled = busy;
    };

    const renderMap = () => {
      mapHost.empty();
      mapHost.style.display = state ? 'block' : 'none';
      if (!state) return;
      const head = mapHost.createDiv({ cls: 'sc-skillmap-head' });
      head.createSpan({ cls: 'sc-skillmap-title', text: title });
      const pct = overallPercent(state.skills);
      head.createSpan({ cls: 'sc-skillmap-pct', text: `${pct}%` });
      mapHost.createDiv({ cls: 'sc-skillmap-bar' }).createDiv({ cls: 'sc-skillmap-fill' }).style.width = `${pct}%`;
      for (const s of state.skills) {
        const r = mapHost.createDiv({ cls: `sc-skill-row${s.name === state.focus ? ' focus' : ''}` });
        r.createSpan({ cls: 'sc-skill-name', text: s.name });
        const blocks = r.createDiv({ cls: 'sc-skill-blocks' });
        for (let i = 0; i < 5; i++) blocks.createSpan({ cls: `sc-skill-block${i < s.level ? ' on' : ''}` });
        r.createSpan({ cls: 'sc-skill-level', text: `${s.level}/5` });
      }
      const phases = { diagnostic: 'Diagnostic', teaching: 'Teaching', assessment: 'Final assessment', complete: 'Complete' };
      const foot = mapHost.createDiv({ cls: 'sc-skillmap-foot' });
      foot.createSpan({ text: `${phases[state.phase]}. Target level ${state.target} on every subskill.` });
      const restart = foot.createEl('button', { cls: 'sc-icon-btn', text: 'start over', title: 'Reset the skill map and begin again' });
      let armed = false;
      restart.addEventListener('click', () => {
        if (!armed) { armed = true; restart.textContent = 'click again to confirm'; return; }
        void runStart();
      });
    };

    const renderTranscript = () => {
      transcript.empty();
      transcript.style.display = state ? 'flex' : 'none';
      if (!state) return;
      const showAlways = this.plugin.store.settings.tutorShowAnswers === 'always';
      for (const t of state.history) {
        const msg = transcript.createDiv({ cls: `sc-msg ${t.role}` });
        const who = msg.createDiv({ cls: 'sc-msg-who' });
        who.createSpan({ text: t.role === 'tutor' ? 'Tutor' : 'You' });
        if (t.verdict) {
          const labels = { correct: 'Correct', partial: 'Partly right', wrong: 'Not quite' };
          who.createSpan({ cls: `sc-verdict-badge ${t.verdict}`, text: labels[t.verdict] });
        }
        msg.createDiv({ cls: 'sc-msg-text', text: t.text });
        if (t.answer) {
          const reveal = msg.createDiv({ cls: 'sc-msg-answer' });
          reveal.createDiv({ cls: 'sc-msg-answer-label', text: 'Correct answer' });
          reveal.createDiv({ cls: 'sc-msg-text', text: t.answer });
          const toggle = msg.createEl('button', { cls: 'sc-icon-btn', text: 'show the correct answer' });
          const setOpen = (open: boolean) => {
            reveal.style.display = open ? 'block' : 'none';
            toggle.textContent = open ? 'hide the answer' : 'show the correct answer';
          };
          let open = showAlways;
          setOpen(open);
          toggle.addEventListener('click', () => { open = !open; setOpen(open); });
        }
      }
      if (state.phase === 'complete') {
        transcript.createDiv({ cls: 'sc-msg tutor' }).createDiv({ cls: 'sc-msg-text', text: 'Session complete. Every subskill has reached the target level.' });
      }
      transcript.scrollTop = transcript.scrollHeight;
    };

    const refresh = () => {
      intro.style.display = state ? 'none' : 'flex';
      inputWrap.style.display = state && state.phase !== 'complete' ? 'flex' : 'none';
      renderMap();
      renderTranscript();
    };

    const save = async () => {
      if (!state) return;
      const withState = { ...note.data, methods: { ...note.data.methods, socratic: state } };
      const updated = updateDueDate(withState, 'socratic');
      updated.mastery = computeMastery(updated);
      note.data = updated;
      this.sessionNotes[this.currentIndex] = note;
      await this.plugin.store.setNoteData(updated);
    };

    const runStart = async () => {
      setBusy(true);
      panelHost.empty();
      const panel = new ActivityPanel(panelHost, 'Tutor is preparing', 'Reading the note and choosing subskills');
      const ask = makeAsk(panel, claudePath);
      const retry: PanelAction[] = [{ label: 'Retry', primary: true, onClick: () => { void runStart(); } }];
      try {
        const material = await summaryContext(this.asSource(note), this.contextDeps(panel));
        const outcome = await startSocratic(title, material, (p) => ask(p), (state?.sessions ?? 0) + 1);
        if (outcome.ok === false) {
          if (outcome.reason === 'claude') panel.showFailure(outcome.result, retry);
          else panel.showParseFailure(outcome.raw, retry);
          setBusy(false);
          return;
        }
        state = outcome.state;
        panel.destroy();
        await save();
        refresh();
      } catch (e) {
        this.showFailure(panel, e, retry);
      }
      setBusy(false);
    };

    const runTurn = async (answer: string, command?: SocraticCommand) => {
      if (!state) return;
      const current = state;
      setBusy(true);
      panelHost.empty();
      const panel = new ActivityPanel(panelHost, 'Tutor is thinking', 'Judging your answer');
      const ask = makeAsk(panel, claudePath);
      const retry: PanelAction[] = [{ label: 'Retry', primary: true, onClick: () => { void runTurn(answer, command); } }];
      try {
        const material = await focusedContext(this.asSource(note), `${current.focus} ${answer}`, this.contextDeps(panel));
        const outcome = await answerTurn(title, material, current, answer, (p) => ask(p), command);
        if (outcome.ok === false) {
          if (outcome.reason === 'claude') panel.showFailure(outcome.result, retry);
          else panel.showParseFailure(outcome.raw, retry);
          setBusy(false);
          return;
        }
        // New misunderstandings the tutor found are remembered for revision sessions
        const known = new Set(current.misconceptions.map(m => m.toLowerCase()));
        const fresh = outcome.state.misconceptions.filter(m => !known.has(m.toLowerCase()));
        if (fresh.length) {
          void this.plugin.mistakes.addMany(fresh.map(text => ({
            notePath: note.file.path, noteTitle: note.file.basename, kind: 'socratic' as const, text,
          })));
        }
        state = outcome.state;
        panel.destroy();
        answerArea.value = '';
        await save();
        await this.plugin.store.logActivity();
        refresh();
      } catch (e) {
        this.showFailure(panel, e, retry);
      }
      setBusy(false);
      if (state && state.phase !== 'complete') answerArea.focus();
    };

    const send = (command?: SocraticCommand) => {
      const text = answerArea.value.trim();
      if (!command && !text) { new Notice('Write your answer first.'); return; }
      void runTurn(text, command);
    };
    sendBtn.addEventListener('click', () => send());
    tellBtn.addEventListener('click', () => send('tell'));
    harderBtn.addEventListener('click', () => send('harder'));
    easierBtn.addEventListener('click', () => send('easier'));
    answerArea.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); }
    });

    intro.createDiv({ cls: 'sc-tutor-intro-title', text: 'Learn this note by being questioned' });
    intro.createDiv({
      cls: 'sc-tutor-intro-text',
      text: 'The tutor splits the note into subskills, asks a few questions to see what you already know, then teaches by asking one question at a time. It does not hand you answers, and a level is only raised after you show it more than once.',
    });
    const startBtn = intro.createEl('button', { cls: 'sc-btn sc-btn-primary', text: 'Start tutoring' });
    startBtn.addEventListener('click', () => { void runStart(); });

    refresh();
  }

  // ---- Revise mistakes ----

  private revisePreparing = false;

  private startRevision() {
    if (!this.requireClaude()) return;
    const due = this.plugin.mistakes.due().slice(0, REVISE_BATCH);
    if (due.length === 0) { new Notice('No mistakes are due yet.'); return; }
    this.reviseDue = due;
    this.reviseItems = null;
    this.reviseIndex = 0;
    this.reviseResults = [];
    this.screen = 'revise';
    this.render();
  }

  // Writes a fresh question for each due mistake, one Claude call per note it came from.
  private async prepareRevision(panel: ActivityPanel) {
    const claudePath = this.plugin.store.settings.claudePath;
    const ask = makeAsk(panel, claudePath);
    const retry: PanelAction[] = [{ label: 'Retry', primary: true, onClick: () => { this.reviseItems = null; this.render(); } }];
    const byNote = new Map<string, Mistake[]>();
    for (const m of this.reviseDue) byNote.set(m.notePath, [...(byNote.get(m.notePath) ?? []), m]);

    const items: ReviseItem[] = [];
    try {
      for (const [path, ms] of byNote) {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile)) continue;
        const step = panel.step(`Prepare questions: ${file.basename}`);
        const src: SourceNote = { path: file.path, title: file.basename, content: await this.app.vault.read(file), mtime: file.stat.mtime };
        const context = await focusedContext(src, ms.map(m => `${m.text} ${m.key}`).join(' '), this.contextDeps(panel));
        const out = await generateRevisionQuestions(file.basename, context, ms, (p) => ask(p, step));
        if (out.ok === false) {
          step.fail();
          if (out.reason === 'claude') panel.showFailure(out.result, retry); else panel.showParseFailure(out.raw, retry);
          return;
        }
        step.done(`${out.items.length} questions`);
        items.push(...out.items);
      }
    } catch (e) {
      this.showFailure(panel, e, retry);
      return;
    }

    if (items.length === 0) {
      panel.finish('warn', 'Nothing to revise', 'The notes these mistakes came from could not be found.');
      return;
    }
    panel.destroy();
    this.reviseItems = items;
    this.render();
  }

  private renderRevise(root: HTMLElement) {
    const screen = root.createDiv({ cls: 'sc-session-screen' });
    const header = screen.createDiv({ cls: 'sc-session-header' });
    const meta = header.createDiv({ cls: 'sc-session-meta' });
    meta.createSpan({ cls: 'sc-session-pill pill-revise', text: 'REVISE' });
    const close = header.createDiv({ cls: 'sc-session-close', text: 'x' });
    close.addEventListener('click', () => { this.screen = 'dashboard'; this.render(); });

    if (this.reviseItems === null) {
      if (this.revisePreparing) {
        screen.createDiv({ cls: 'sc-empty-sub', text: 'Preparing your questions...' });
        return;
      }
      this.revisePreparing = true;
      const panel = new ActivityPanel(screen.createDiv(), 'Preparing your revision', `${this.reviseDue.length} mistakes to revise`);
      void this.prepareRevision(panel).finally(() => { this.revisePreparing = false; });
      return;
    }

    const items = this.reviseItems;
    meta.createSpan({ cls: 'sc-session-progress-text', text: `${Math.min(this.reviseIndex + 1, items.length)} of ${items.length}` });
    screen.createDiv({ cls: 'sc-progress-bar' }).createDiv({ cls: 'sc-progress-fill' }).style.width = `${Math.round((this.reviseIndex / items.length) * 100)}%`;

    if (this.reviseIndex >= items.length) {
      this.renderReviseSummary(screen, items);
      return;
    }

    const item = items[this.reviseIndex];
    screen.createDiv({ cls: 'sc-revise-origin', text: `${item.mistake.noteTitle}, from ${KIND_LABEL[item.mistake.kind]}` });
    screen.createDiv({ cls: 'sc-question-box', text: item.question });
    const textarea = screen.createEl('textarea', { cls: 'sc-textarea' });
    textarea.placeholder = 'Answer in a sentence or two...';
    const resultHost = screen.createDiv();
    const checkBtn = screen.createEl('button', { cls: 'sc-btn sc-btn-primary', text: 'Check answer' });
    const claudePath = this.plugin.store.settings.claudePath;

    const finishItem = async (verdict: Verdict, feedback: string) => {
      this.reviseResults.push(verdict);
      await this.plugin.mistakes.record(item.mistake.id, verdict);
      await this.plugin.store.logActivity();
      resultHost.empty();
      const box = resultHost.createDiv({ cls: 'sc-score-panel' });
      const labels = { correct: 'Correct', partial: 'Partly', wrong: 'Not yet' };
      const verdictEl = box.createDiv({ cls: 'sc-quiz-verdict', text: labels[verdict] });
      verdictEl.addClass(verdict === 'wrong' ? 'verdict-wrong' : 'verdict-correct');
      if (verdict === 'partial') verdictEl.style.color = 'var(--color-orange)';
      if (feedback) box.createDiv({ cls: 'sc-score-feedback', text: feedback });
      box.createDiv({ cls: 'sc-score-feedback', text: `Ideal answer: ${item.ideal}` });
      checkBtn.style.display = 'none';
      textarea.disabled = true;
      const isLast = this.reviseIndex === items.length - 1;
      const next = screen.createEl('button', { cls: 'sc-btn sc-btn-primary', text: isLast ? 'Finish' : 'Next' });
      next.addEventListener('click', () => { this.reviseIndex += 1; this.render(); });
    };

    checkBtn.addEventListener('click', async () => {
      const answer = textarea.value.trim();
      if (!answer) { new Notice('Write your answer first.'); return; }
      checkBtn.setAttribute('disabled', 'true');
      textarea.disabled = true;
      resultHost.empty();
      const panel = new ActivityPanel(resultHost, 'Checking your answer', 'Comparing it with the note');
      const ask = makeAsk(panel, claudePath);
      const outcome = await judgeAnswer(item, answer, (p) => ask(p));
      if (outcome.ok === false) {
        checkBtn.removeAttribute('disabled');
        textarea.disabled = false;
        const actions: PanelAction[] = [
          { label: 'Retry', primary: true, onClick: () => checkBtn.click() },
          { label: 'I got it', onClick: () => { panel.destroy(); void finishItem('correct', 'Self-judged.'); } },
          { label: 'Partly', onClick: () => { panel.destroy(); void finishItem('partial', 'Self-judged.'); } },
          { label: 'Not yet', onClick: () => { panel.destroy(); void finishItem('wrong', 'Self-judged.'); } },
        ];
        if (outcome.reason === 'claude') panel.showFailure(outcome.result, actions);
        else panel.showParseFailure(outcome.raw, actions);
        return;
      }
      panel.destroy();
      await finishItem(outcome.verdict, outcome.feedback);
    });
  }

  private renderReviseSummary(screen: HTMLElement, items: ReviseItem[]) {
    const count = (v: Verdict) => this.reviseResults.filter(r => r === v).length;
    const retired = items.filter(i => this.plugin.mistakes.all().find(m => m.id === i.mistake.id)?.mastered).length;

    const box = screen.createDiv({ cls: 'sc-quiz-result' });
    box.createDiv({ cls: 'sc-summary-title', text: 'Revision complete' });
    box.createDiv({ cls: 'sc-summary-subtitle', text: `${count('correct')} correct, ${count('partial')} partly, ${count('wrong')} not yet` });
    if (retired > 0) {
      box.createDiv({ cls: 'sc-summary-subtitle', text: `${retired} ${retired === 1 ? 'mistake is' : 'mistakes are'} now fully learned and will stop coming back.` });
    }
    const actions = box.createDiv({ cls: 'sc-feynman-actions' });
    if (this.plugin.mistakes.due().length > 0) {
      const more = actions.createEl('button', { cls: 'sc-btn sc-btn-secondary', text: 'Revise more' });
      more.addEventListener('click', () => this.startRevision());
    }
    const done = actions.createEl('button', { cls: 'sc-btn sc-btn-primary', text: 'Done' });
    done.addEventListener('click', () => { this.screen = 'dashboard'; this.render(); });
  }

  // ---- Quiz screen ----

  private renderQuiz(root: HTMLElement, note: SessionNote) {
    const screen = root.createDiv({ cls: 'sc-session-screen' });
    const header = screen.createDiv({ cls: 'sc-session-header' });
    const meta = header.createDiv({ cls: 'sc-session-meta' });
    meta.createSpan({ cls: 'sc-session-pill pill-quiz', text: 'QUIZ' });
    meta.createSpan({ cls: 'sc-session-progress-text', text: note.file.basename });
    const headerRight = header.createDiv({ cls: 'sc-header-btns' });
    const saveBtn = headerRight.createEl('button', { cls: 'sc-icon-btn', text: this.quizSaved ? 'saved' : 'save as note', title: 'Save this quiz as a note in your vault' });
    if (this.quizSaved) saveBtn.setAttribute('disabled', 'true');
    saveBtn.addEventListener('click', async () => {
      const file = await this.saveQuizAsNote(note, this.quizIndex >= this.quiz.length);
      if (file) { saveBtn.textContent = 'saved'; saveBtn.setAttribute('disabled', 'true'); }
    });
    const close = headerRight.createDiv({ cls: 'sc-session-close', text: 'x' });
    close.addEventListener('click', () => { this.screen = 'dashboard'; this.render(); });

    const bar = screen.createDiv({ cls: 'sc-progress-bar' });
    bar.createDiv({ cls: 'sc-progress-fill' }).style.width = `${Math.round((this.quizIndex / this.quiz.length) * 100)}%`;

    if (this.quizIndex >= this.quiz.length) {
      this.renderQuizResult(screen, note);
      return;
    }

    const q = this.quiz[this.quizIndex];
    screen.createDiv({ cls: 'sc-quiz-counter', text: `Question ${this.quizIndex + 1} of ${this.quiz.length}` });
    screen.createDiv({ cls: 'sc-question-box', text: q.question });

    const optionsEl = screen.createDiv({ cls: 'sc-quiz-options' });
    const feedback = screen.createDiv({ cls: 'sc-score-panel' });
    feedback.style.display = 'none';

    const letters = ['A', 'B', 'C', 'D', 'E', 'F'];
    const buttons: HTMLButtonElement[] = [];
    q.options.forEach((opt, i) => {
      const btn = optionsEl.createEl('button', { cls: 'sc-quiz-option' });
      btn.createSpan({ cls: 'sc-quiz-letter', text: letters[i] ?? String(i + 1) });
      btn.createSpan({ cls: 'sc-quiz-text', text: opt });
      buttons.push(btn);
      btn.addEventListener('click', () => {
        if (optionsEl.hasClass('answered')) return;
        optionsEl.addClass('answered');
        const correct = i === q.answer;
        if (correct) this.quizCorrect += 1;
        else {
          void this.plugin.mistakes.addMany([{
            notePath: note.file.path, noteTitle: note.file.basename, kind: 'quiz',
            text: q.question, wrong: opt, key: `${q.options[q.answer]}. ${q.explanation}`,
          }]);
        }
        buttons[q.answer].addClass('is-correct');
        if (!correct) btn.addClass('is-wrong');
        buttons.forEach(b => b.setAttribute('disabled', 'true'));

        feedback.style.display = 'block';
        const verdict = feedback.createDiv({ cls: 'sc-quiz-verdict', text: correct ? 'Correct' : 'Not quite' });
        verdict.addClass(correct ? 'verdict-correct' : 'verdict-wrong');
        feedback.createDiv({ cls: 'sc-score-feedback', text: q.explanation });

        const isLast = this.quizIndex === this.quiz.length - 1;
        const next = screen.createEl('button', { cls: 'sc-btn sc-btn-primary', text: isLast ? 'See results' : 'Next question' });
        next.addEventListener('click', async () => {
          next.setAttribute('disabled', 'true');
          if (isLast) {
            // Quiz score counts toward recall mastery (for tracked notes)
            await this.recordQuizScore(note, Math.round((this.quizCorrect / this.quiz.length) * 100));
          }
          this.quizIndex += 1;
          this.render();
        });
      });
    });
  }

  private renderQuizResult(screen: HTMLElement, note: SessionNote) {
    const total = this.quiz.length;
    const pct = Math.round((this.quizCorrect / total) * 100);

    const result = screen.createDiv({ cls: 'sc-quiz-result' });
    result.createDiv({ cls: 'sc-summary-title', text: `${this.quizCorrect} / ${total} correct` });
    const scoreEl = result.createDiv({ cls: 'sc-score-value', text: `${pct}%` });
    scoreEl.style.color = pct >= 70 ? 'var(--color-green)' : pct >= 40 ? 'var(--color-orange)' : 'var(--color-red)';
    result.createDiv({
      cls: 'sc-summary-subtitle',
      text: pct >= 80 ? 'Strong grasp. This note moves further out in your schedule.'
        : pct >= 50 ? 'Decent. Review the explanations for the ones you missed.'
          : 'Worth another pass. This note will come back soon.',
    });

    const untracked = !this.plugin.store.getNoteData(note.file.path);
    if (untracked) {
      result.createDiv({ cls: 'sc-summary-subtitle', text: 'This note is not tracked, so the score was not saved to its mastery.' });
    }

    const actions = result.createDiv({ cls: 'sc-feynman-actions' });
    if (untracked) {
      const track = actions.createEl('button', { cls: 'sc-btn sc-btn-secondary', text: 'Track note and save score' });
      track.addEventListener('click', async () => {
        await this.plugin.trackFile(note.file);
        const data = this.plugin.store.getNoteData(note.file.path);
        if (!data) return;
        note.data = data;
        await this.saveRecallResult(note, pct);
        track.textContent = 'Tracked';
        track.setAttribute('disabled', 'true');
      });
    }
    const saveQuiz = actions.createEl('button', { cls: 'sc-btn sc-btn-secondary', text: this.quizSaved ? 'Saved as note' : 'Save as note' });
    if (this.quizSaved) saveQuiz.setAttribute('disabled', 'true');
    saveQuiz.addEventListener('click', async () => {
      const file = await this.saveQuizAsNote(note, true);
      if (file) { saveQuiz.textContent = 'Saved as note'; saveQuiz.setAttribute('disabled', 'true'); }
    });
    const again = actions.createEl('button', { cls: 'sc-btn sc-btn-secondary', text: 'New quiz' });
    again.addEventListener('click', async () => {
      let ready = false;
      await this.withBusy(again, 'Generating...', async () => {
        const material = await this.dashboardContext(note, (src, deps) => coverageContext(src, deps));
        if (material === null) return;
        const questions = await generateQuiz(material, this.plugin.store.settings.claudePath);
        if (questions.length === 0) { new Notice('Could not generate a quiz. Try again.'); return; }
        this.loadQuiz(questions);
        ready = true;
      });
      if (ready) this.render();
    });
    const done = actions.createEl('button', { cls: 'sc-btn sc-btn-primary', text: 'Done' });
    done.addEventListener('click', () => { this.screen = 'dashboard'; this.render(); });
  }

  // ---- Explain screen ----

  private explainConcept = '';
  private explainPasted = '';
  private explainSelected = new Set<string>();
  private explainVaultOpen = false;
  private explainPasteOpen = false;
  private explainFolderFilter = 'All';
  private explainQuery = '';
  private explainMode: 'explain' | 'mindmap' = 'explain';
  private explainExtras: SourceNote[] = [];
  private explainUrlOpen = false;
  private explainPdfOpen = false;

  private explainTitle(concept: string, notes: SourceNote[]): string {
    if (concept) return concept;
    if (notes.length === 0) return 'Pasted material';
    const names = notes.slice(0, 2).map(n => n.title).join(', ');
    return notes.length > 2 ? `${names} and ${notes.length - 2} more` : names;
  }

  private async saveExplanation(title: string, concept: string, notes: SourceNote[], markdown: string, usedDigest: boolean): Promise<TFile> {
    const folder = this.plugin.store.settings.explainFolder;
    if (!this.app.vault.getAbstractFileByPath(folder)) {
      try { await this.app.vault.createFolder(folder); } catch { /* created concurrently */ }
    }
    const name = title.replace(/[\\/:*?"<>|#^[\]]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Explanation';
    const path = `${folder}/${name}.md`;
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const front = [
      '---',
      concept ? `concept: ${JSON.stringify(concept)}` : null,
      notes.length ? 'sources:' : null,
      ...notes.map(n => `  - ${JSON.stringify(sourceRef(n.path))}`),
      `digest: ${usedDigest}`,
      `generated: ${JSON.stringify(stamp)}`,
      '---',
    ].filter((l): l is string => l !== null).join('\n');
    const content = `${front}\n\n# ${title}\n\n${markdown}\n`;

    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) {
      await this.app.vault.modify(existing, content);
      return existing;
    }
    return await this.app.vault.create(path, content);
  }

  private async readVaultPdf(file: TFile, panel: ActivityPanel): Promise<SourceNote> {
    const step = panel.step(`Read PDF: ${file.basename}`);
    try {
      const pdfjs = await loadPdfJs();
      const out = await extractPdfText(pdfjs as PdfJsLike, await this.app.vault.readBinary(file), file.basename, (p, n) => step.meta(`page ${p} of ${n}`));
      step.done(`${out.pages} pages`);
      return { path: file.path, title: out.title || file.basename, content: out.text, mtime: file.stat.mtime };
    } catch (e) {
      step.fail();
      throw e;
    }
  }

  // Saves a mind map twice from the same tree: a note with a Mermaid diagram (renders inline) and a canvas (editable).
  private async saveMindMap(title: string, concept: string, notes: SourceNote[], tree: MindNode, usedDigest: boolean): Promise<{ note: TFile; canvas: TFile }> {
    const folder = `${this.plugin.store.settings.explainFolder}/Mind maps`;
    await this.ensureFolder(folder);
    const name = sanitizeFileName(title);
    const notePath = `${folder}/${name}.md`;
    const canvasPath = `${folder}/${name}.canvas`;

    const sources: MindSource[] = notes.map(n => ({
      title: n.title,
      vaultPath: this.app.vault.getAbstractFileByPath(n.path) instanceof TFile ? n.path : undefined,
      url: /^https?:\/\//.test(n.path) ? n.path : undefined,
    }));
    const front = [
      '---',
      'type: mindmap',
      concept ? `concept: ${JSON.stringify(concept)}` : null,
      notes.length ? 'sources:' : null,
      ...notes.map(n => `  - ${JSON.stringify(sourceRef(n.path))}`),
      `canvas: ${JSON.stringify(`[[${canvasPath}]]`)}`,
      `digest: ${usedDigest}`,
      `generated: ${JSON.stringify(timestamp())}`,
      '---',
    ].filter((l): l is string => l !== null).join('\n');
    const noteContent = `${front}\n\n# ${title} mind map\n\n\`\`\`mermaid\n${toMermaid(tree)}\n\`\`\`\n\n## Outline\n\n${toOutline(tree)}\n`;
    const canvasContent = toCanvas(tree, sources);

    const write = async (path: string, content: string): Promise<TFile> => {
      const existing = this.app.vault.getAbstractFileByPath(path);
      if (existing instanceof TFile) { await this.app.vault.modify(existing, content); return existing; }
      return await this.app.vault.create(path, content);
    };
    return { note: await write(notePath, noteContent), canvas: await write(canvasPath, canvasContent) };
  }

  private async renderMindMapResult(host: HTMLElement, o: { title: string; tree: MindNode; note: TFile; canvas: TFile; sources: number; usedDigest: boolean; regenerate: () => void }) {
    const wrap = host.createDiv({ cls: 'sc-explain-result' });
    const head = wrap.createDiv({ cls: 'sc-result-head' });
    head.createSpan({ cls: 'ttl', text: `${o.title} mind map` });
    const openNote = head.createEl('button', { cls: 'sc-act-btn', text: 'Open note' });
    openNote.addEventListener('click', () => { void this.app.workspace.getLeaf('tab').openFile(o.note); });
    const openCanvas = head.createEl('button', { cls: 'sc-act-btn', text: 'Open canvas' });
    openCanvas.addEventListener('click', () => { void this.app.workspace.getLeaf('tab').openFile(o.canvas); });
    const regen = head.createEl('button', { cls: 'sc-act-btn', text: 'Regenerate' });
    regen.addEventListener('click', o.regenerate);

    const bar = wrap.createDiv({ cls: 'sc-saved-bar' });
    bar.createSpan({ cls: 'ok', text: 'Saved' });
    bar.createSpan({ cls: 'path', text: o.note.path });
    bar.createSpan({ cls: 'path', text: o.canvas.path });
    bar.createSpan({ text: `${countNodes(o.tree)} nodes from ${o.sources} ${o.sources === 1 ? 'source' : 'sources'}${o.usedDigest ? ', used digest' : ''}` });

    const md = wrap.createDiv({ cls: 'sc-md-host markdown-rendered' });
    await MarkdownRenderer.render(this.app, `\`\`\`mermaid\n${toMermaid(o.tree)}\n\`\`\``, md, o.note.path, this);
  }

  private renderSavedList(host: HTMLElement) {
    host.empty();
    const folder = this.plugin.store.settings.explainFolder;
    const files = this.app.vault.getMarkdownFiles()
      .filter(f => f.path.startsWith(`${folder}/`))
      .sort((a, b) => b.stat.mtime - a.stat.mtime)
      .slice(0, 8);
    if (files.length === 0) return;
    host.createDiv({ cls: 'sc-section-label', text: 'Saved by Study Conductor' }).style.marginTop = '8px';
    const list = host.createDiv({ cls: 'sc-note-queue' });
    for (const f of files) {
      const row = list.createDiv({ cls: 'sc-note-row' });
      row.createSpan({ cls: 'sc-note-title', text: f.basename });
      row.createSpan({ cls: 'sc-note-due', text: new Date(f.stat.mtime).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) });
      row.addEventListener('click', () => { void this.app.workspace.getLeaf('tab').openFile(f); });
    }
  }

  private async renderExplainResult(host: HTMLElement, o: { title: string; file: TFile; markdown: string; notes: number; usedDigest: boolean; read: number; total: number; regenerate: () => void }) {
    const wrap = host.createDiv({ cls: 'sc-explain-result' });
    const head = wrap.createDiv({ cls: 'sc-result-head' });
    head.createSpan({ cls: 'ttl', text: o.title });
    const open = head.createEl('button', { cls: 'sc-act-btn', text: 'Open note' });
    open.addEventListener('click', () => { void this.app.workspace.getLeaf('tab').openFile(o.file); });
    const regen = head.createEl('button', { cls: 'sc-act-btn', text: 'Regenerate' });
    regen.addEventListener('click', o.regenerate);

    const bar = wrap.createDiv({ cls: 'sc-saved-bar' });
    bar.createSpan({ cls: 'ok', text: 'Saved' });
    bar.createSpan({ cls: 'path', text: o.file.path });
    const parts: string[] = [];
    if (o.notes > 0) parts.push(`${o.notes} source ${o.notes === 1 ? 'note' : 'notes'}`);
    parts.push(o.usedDigest ? `used digest, ${o.read} of ${o.total} sections read in full` : 'read in full');
    bar.createSpan({ text: parts.join(', ') });

    const md = wrap.createDiv({ cls: 'sc-md-host markdown-rendered' });
    await MarkdownRenderer.render(this.app, o.markdown, md, o.file.path, this);
  }

  private renderExplain(root: HTMLElement) {
    const screen = root.createDiv({ cls: 'sc-session-screen' });

    const header = screen.createDiv({ cls: 'sc-session-header' });
    const mindmap = this.explainMode === 'mindmap';
    header.createDiv({ cls: 'sc-session-meta' }).createSpan({ cls: 'sc-session-pill', text: mindmap ? 'MIND MAP' : 'EXPLAIN' });
    const close = header.createDiv({ cls: 'sc-session-close', text: 'x' });
    close.addEventListener('click', () => { this.screen = 'dashboard'; this.render(); });

    const modeChips = screen.createDiv({ cls: 'sc-method-chips' });
    for (const [id, label] of [['explain', 'EXPLAIN'], ['mindmap', 'MIND MAP']] as const) {
      const chip = modeChips.createSpan({ cls: 'sc-chip', text: label });
      if (this.explainMode === id) chip.addClass('chip-active-srs');
      chip.addEventListener('click', () => { this.explainMode = id; this.render(); });
    }

    const settings = this.plugin.store.settings;
    const useClaudeExplain = this.plugin.claudeAvailable && settings.claudeEnabled;
    const fmt = (n: number) => n.toLocaleString('en-US');

    screen.createDiv({
      cls: 'sc-explain-label',
      text: mindmap
        ? 'What should the mind map be about? Leave empty to map the selected sources as a whole.'
        : 'What concept do you want Claude to explain? Leave empty to explain the selected sources.',
    });
    const conceptInput = screen.createEl('input', { cls: 'sc-explain-concept-input', type: 'text' });
    conceptInput.placeholder = 'e.g. "Self-attention in Transformers"';
    conceptInput.value = this.explainConcept;

    const toggles = screen.createDiv({ cls: 'sc-source-toggles' });
    // Plain text links rather than buttons, so a theme's button styling cannot shift them out of line.
    const linkToggle = (): HTMLElement => {
      const el = toggles.createSpan({ cls: 'sc-link-toggle' });
      el.setAttribute('role', 'button');
      el.setAttribute('tabindex', '0');
      el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.click(); } });
      return el;
    };
    const togPaste = linkToggle();
    const togVault = linkToggle();
    const togUrl = linkToggle();
    const togPdf = linkToggle();

    const urlWrap = screen.createDiv({ cls: 'sc-explain-source-wrap' });
    urlWrap.createDiv({ cls: 'sc-explain-source-label', text: 'Add a web page to use as reference. The plugin downloads it and reads the main text.' });
    const urlRow = urlWrap.createDiv({ cls: 'sc-url-row' });
    const urlInput = urlRow.createEl('input', { type: 'text' });
    urlInput.placeholder = 'https://example.com/article';
    const urlBtn = urlRow.createEl('button', { cls: 'sc-btn sc-btn-secondary', text: 'Add page' });
    const urlStatus = urlWrap.createDiv({ cls: 'sc-source-status' });

    const pdfWrap = screen.createDiv({ cls: 'sc-explain-source-wrap' });
    pdfWrap.createDiv({ cls: 'sc-explain-source-label', text: 'Add a PDF from your computer. PDFs that are already in your vault show up in the vault notes list.' });
    const pdfRow = pdfWrap.createDiv({ cls: 'sc-url-row' });
    const pdfBtn = pdfRow.createEl('button', { cls: 'sc-btn sc-btn-secondary', text: 'Choose PDF' });
    const pdfInput = pdfRow.createEl('input', { type: 'file' });
    pdfInput.accept = '.pdf,application/pdf';
    pdfInput.style.display = 'none';
    const pdfStatus = pdfWrap.createDiv({ cls: 'sc-source-status' });

    const extrasHost = screen.createDiv();

    const pasteWrap = screen.createDiv({ cls: 'sc-explain-source-wrap' });
    pasteWrap.createDiv({ cls: 'sc-explain-source-label', text: 'Paste notes, textbook excerpts, or any reference material (up to 40,000 characters):' });
    const sourceArea = pasteWrap.createEl('textarea', { cls: 'sc-textarea sc-explain-source-area' });
    sourceArea.placeholder = 'Paste source material here...';
    sourceArea.value = this.explainPasted;

    const vaultWrap = screen.createDiv({ cls: 'sc-explain-source-wrap' });
    vaultWrap.createDiv({ cls: 'sc-explain-source-label', text: 'Pick notes from your vault to use as reference:' });
    const picker = vaultWrap.createDiv({ cls: 'sc-picker' });
    const top = picker.createDiv({ cls: 'sc-picker-top' });
    const search = top.createEl('input', { type: 'text' });
    search.placeholder = 'Search notes by title...';
    search.value = this.explainQuery;
    const folderFilters = top.createDiv({ cls: 'sc-folder-filters' });
    const list = picker.createDiv({ cls: 'sc-picker-list' });
    const budget = vaultWrap.createDiv({ cls: 'sc-budget-text' });
    const budLeft = budget.createSpan();
    const budRight = budget.createSpan({ cls: 'warn' });
    const digestRow = vaultWrap.createDiv({ cls: 'sc-digest-row' });
    digestRow.createSpan({ cls: 'sc-digest-label', text: 'Digest' });
    const digestSel = digestRow.createEl('select');
    digestSel.createEl('option', { value: 'auto', text: 'Only when notes are too long' });
    digestSel.createEl('option', { value: 'always', text: 'Always' });
    digestSel.value = settings.digestMode;
    digestRow.createSpan({ cls: 'sc-digest-hint', text: 'A digest is a saved summary of each section. Claude uses it to pick what to read in full.' });
    digestSel.addEventListener('change', async () => {
      await this.plugin.store.updateSettings({ digestMode: digestSel.value as 'auto' | 'always' });
      updateBudget();
    });

    const modelRow = screen.createDiv({ cls: 'sc-digest-row' });
    modelRow.createSpan({ cls: 'sc-digest-label', text: 'Model' });
    const modelSel = modelRow.createEl('select');
    for (const m of MODELS) modelSel.createEl('option', { value: m.id, text: m.label });
    modelSel.value = settings.model;
    modelSel.addEventListener('change', () => { void this.plugin.store.updateSettings({ model: modelSel.value }); });
    modelRow.createSpan({ cls: 'sc-digest-label', text: 'Thinking' });
    const effortSel = modelRow.createEl('select');
    for (const e of EFFORTS) effortSel.createEl('option', { value: e.id, text: e.label });
    effortSel.value = settings.effort;
    effortSel.addEventListener('change', () => { void this.plugin.store.updateSettings({ effort: effortSel.value }); });
    modelRow.createSpan({ cls: 'sc-digest-hint', text: 'Higher settings are slower and use more of your plan limit.' });

    const generateBtn = screen.createEl('button', { cls: 'sc-btn sc-btn-primary sc-explain-generate-btn' });
    const outHost = screen.createDiv();
    const savedHost = screen.createDiv();

    const files = this.app.vault.getFiles()
      .filter(f => (f.extension === 'md' || f.extension === 'pdf') && !f.path.startsWith(`${settings.explainFolder}/`))
      .sort((a, b) => b.stat.mtime - a.stat.mtime);
    const topFolder = (path: string) => (path.includes('/') ? path.split('/')[0] : '(root)');

    const updateGenerate = () => {
      const hasConcept = conceptInput.value.trim() !== '';
      const n = this.explainSelected.size + this.explainExtras.length;
      const verb = mindmap ? 'Map' : 'Explain';
      let label = 'Enter a concept or add a source';
      let enabled = false;
      if (hasConcept) { label = mindmap ? 'Build mind map with Claude' : 'Explain with Claude'; enabled = true; }
      else if (n > 0) { label = n === 1 ? `${verb} this source` : `${verb} these ${n} sources`; enabled = true; }
      else if (sourceArea.value.trim()) { label = `${verb} the pasted text`; enabled = true; }
      if (!useClaudeExplain) { label = 'Claude offline'; enabled = false; }
      generateBtn.textContent = label;
      if (enabled) generateBtn.removeAttribute('disabled'); else generateBtn.setAttribute('disabled', 'true');
    };

    const updateToggles = () => {
      togVault.textContent = this.explainVaultOpen ? '- Hide vault notes'
        : this.explainSelected.size ? `+ Vault notes (${this.explainSelected.size} selected)` : '+ Add vault notes';
      togPaste.textContent = this.explainPasteOpen ? '- Hide source material' : '+ Add source material';
      togUrl.textContent = this.explainUrlOpen ? '- Hide web page' : '+ Add web page';
      togPdf.textContent = this.explainPdfOpen ? '- Hide PDF' : '+ Add PDF';
      vaultWrap.style.display = this.explainVaultOpen ? 'block' : 'none';
      pasteWrap.style.display = this.explainPasteOpen ? 'block' : 'none';
      urlWrap.style.display = this.explainUrlOpen ? 'block' : 'none';
      pdfWrap.style.display = this.explainPdfOpen ? 'block' : 'none';
    };

    const updateBudget = () => {
      const picked = files.filter(f => this.explainSelected.has(f.path));
      const pdfs = picked.filter(f => f.extension === 'pdf').length;
      const total = picked.filter(f => f.extension !== 'pdf').reduce((s, f) => s + f.stat.size, 0)
        + this.explainExtras.reduce((s, e) => s + e.content.length, 0);
      const count = picked.length + this.explainExtras.length;
      budLeft.setText(count
        ? `${count} ${count === 1 ? 'source' : 'sources'} selected${pdfs ? ` (${pdfs} vault PDF${pdfs === 1 ? '' : 's'} read when you start)` : ''}, ${fmt(total)} characters`
        : 'Nothing selected');
      budRight.setText(!count ? ''
        : settings.digestMode === 'always' ? 'Digest on: Claude reads summaries first'
          : total > DIRECT_LIMIT ? 'Too long to read in full: Claude will use a digest'
            : pdfs ? '' : 'Fits: Claude reads all of it');
      updateToggles();
      updateGenerate();
    };

    const renderExtras = () => {
      extrasHost.empty();
      if (this.explainExtras.length === 0) return;
      extrasHost.createDiv({ cls: 'sc-section-label', text: 'Added sources' }).style.marginTop = '4px';
      const rows = extrasHost.createDiv({ cls: 'sc-note-queue' });
      for (const e of this.explainExtras) {
        const row = rows.createDiv({ cls: 'sc-note-row' });
        row.createSpan({ cls: 'sc-digest-tag', text: e.path.startsWith('pdf:') ? 'pdf' : 'web' });
        row.createSpan({ cls: 'sc-note-title', text: e.title });
        row.createSpan({ cls: 'sc-note-due', text: `${fmt(e.content.length)} chars` });
        const rm = row.createEl('button', { cls: 'sc-btn sc-btn-danger sc-row-btn', text: 'Remove' });
        rm.addEventListener('click', () => {
          this.explainExtras = this.explainExtras.filter(x => x.path !== e.path);
          renderExtras();
          updateBudget();
        });
      }
    };

    const addExtra = (src: SourceNote) => {
      this.explainExtras = [...this.explainExtras.filter(x => x.path !== src.path), src];
      renderExtras();
      updateBudget();
    };

    const fetchPage: FetchPage = async (url) => {
      const r = await requestUrl({ url, throw: false });
      const type = Object.entries(r.headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? '';
      return { status: r.status, text: r.text, contentType: type };
    };
    const parseHtml = (html: string) => new DOMParser().parseFromString(html, 'text/html');

    urlBtn.addEventListener('click', async () => {
      urlStatus.removeClass('err');
      urlStatus.setText('Fetching the page...');
      urlBtn.setAttribute('disabled', 'true');
      try {
        const src = await fetchUrlSource(urlInput.value, fetchPage, parseHtml);
        addExtra(src);
        urlInput.value = '';
        urlStatus.setText(`Added "${src.title}", ${fmt(src.content.length)} characters.`);
      } catch (e) {
        urlStatus.addClass('err');
        urlStatus.setText(e instanceof Error ? e.message : String(e));
      }
      urlBtn.removeAttribute('disabled');
    });
    urlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') urlBtn.click(); });

    pdfBtn.addEventListener('click', () => pdfInput.click());
    pdfInput.addEventListener('change', async () => {
      const file = pdfInput.files?.[0];
      if (!file) return;
      pdfStatus.removeClass('err');
      pdfStatus.setText('Reading the PDF...');
      try {
        const pdfjs = await loadPdfJs();
        const out = await extractPdfText(pdfjs as PdfJsLike, await file.arrayBuffer(), file.name, (p, n) => pdfStatus.setText(`Reading page ${p} of ${n}...`));
        addExtra({ path: `pdf:${file.name}`, title: out.title || file.name, content: out.text, mtime: file.lastModified });
        pdfStatus.setText(`Added "${out.title || file.name}", ${out.pages} pages, ${fmt(out.text.length)} characters.`);
      } catch (e) {
        pdfStatus.addClass('err');
        pdfStatus.setText(e instanceof Error ? e.message : String(e));
      }
      pdfInput.value = '';
    });

    const renderFolders = () => {
      folderFilters.empty();
      const counts = new Map<string, number>();
      files.forEach(f => counts.set(topFolder(f.path), (counts.get(topFolder(f.path)) ?? 0) + 1));
      const names = ['All', ...[...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(e => e[0])];
      for (const name of names) {
        const b = folderFilters.createEl('button', { text: name });
        if (name === this.explainFolderFilter) b.addClass('on');
        b.addEventListener('click', () => { this.explainFolderFilter = name; renderFolders(); renderList(); });
      }
    };

    const renderList = () => {
      list.empty();
      const q = this.explainQuery.toLowerCase();
      const rows = files.filter(f =>
        (this.explainFolderFilter === 'All' || topFolder(f.path) === this.explainFolderFilter) && f.path.toLowerCase().includes(q));
      if (rows.length === 0) list.createDiv({ cls: 'sc-picker-empty', text: 'No notes match.' });
      for (const f of rows.slice(0, 200)) {
        const isPdf = f.extension === 'pdf';
        const row = list.createDiv({ cls: `sc-picker-row${this.explainSelected.has(f.path) ? ' sel' : ''}` });
        row.createSpan({ cls: 'sc-check' });
        const main = row.createDiv({ cls: 'sc-picker-main' });
        main.createDiv({ cls: 'sc-picker-title', text: isPdf ? f.name : f.basename });
        main.createDiv({ cls: 'sc-picker-path', text: f.path });
        if (isPdf) row.createSpan({ cls: 'sc-digest-tag', text: 'pdf' });
        if (this.plugin.digests.isFresh(f.path, f.stat.mtime)) row.createSpan({ cls: 'sc-digest-tag', text: 'digest ready' });
        if (this.plugin.store.getNoteData(f.path)) row.createSpan({ cls: 'sc-tracked-tag', text: 'tracked' });
        row.createSpan({ cls: 'sc-picker-size', text: isPdf ? `${fmt(Math.round(f.stat.size / 1024))} KB` : `${fmt(f.stat.size)} chars` });
        row.addEventListener('click', () => {
          if (this.explainSelected.has(f.path)) this.explainSelected.delete(f.path); else this.explainSelected.add(f.path);
          renderList();
          updateBudget();
        });
      }
      if (rows.length > 200) list.createDiv({ cls: 'sc-picker-empty', text: `Showing 200 of ${rows.length}. Search to narrow down.` });
    };

    togVault.addEventListener('click', () => { this.explainVaultOpen = !this.explainVaultOpen; updateToggles(); });
    togPaste.addEventListener('click', () => { this.explainPasteOpen = !this.explainPasteOpen; updateToggles(); });
    togUrl.addEventListener('click', () => { this.explainUrlOpen = !this.explainUrlOpen; updateToggles(); });
    togPdf.addEventListener('click', () => { this.explainPdfOpen = !this.explainPdfOpen; updateToggles(); });
    search.addEventListener('input', () => { this.explainQuery = search.value; renderList(); });
    conceptInput.addEventListener('input', () => { this.explainConcept = conceptInput.value; updateGenerate(); });
    sourceArea.addEventListener('input', () => { this.explainPasted = sourceArea.value; updateGenerate(); });

    const run = async () => {
      const concept = conceptInput.value.trim();
      const pasted = sourceArea.value;
      const hasSources = this.explainSelected.size > 0 || this.explainExtras.length > 0;
      if (!concept && !hasSources && !pasted.trim()) { new Notice('Enter a concept or add a source first.'); return; }

      outHost.empty();
      generateBtn.setAttribute('disabled', 'true');
      generateBtn.textContent = 'Generating...';
      const panel = new ActivityPanel(outHost, 'Claude is working', concept ? `${mindmap ? 'Mapping' : 'Explaining'} "${concept}"` : 'Reading your sources');
      const ask = makeAsk(panel, settings.claudePath);
      const retry: PanelAction[] = [{ label: 'Retry', primary: true, onClick: () => { void run(); } }];

      try {
        const notes: SourceNote[] = [];
        for (const path of this.explainSelected) {
          const f = this.app.vault.getAbstractFileByPath(path);
          if (!(f instanceof TFile)) continue;
          if (f.extension === 'pdf') notes.push(await this.readVaultPdf(f, panel));
          else notes.push({ path: f.path, title: f.basename, content: await this.app.vault.read(f), mtime: f.stat.mtime });
        }
        notes.push(...this.explainExtras);
        const title = this.explainTitle(concept, notes);
        const input = { concept, notes, pasted, digestMode: settings.digestMode, digests: this.plugin.digests, reporter: panel, ask };

        if (mindmap) {
          const gathered = await gatherMaterial(input);
          const step = panel.step('Build the mind map');
          const res = await ask(mindmapPrompt(concept, gathered.material, gathered.label), step);
          if (!res.success) { step.fail(); throw new ClaudeFailure(res); }
          const tree = parseMindTree(res.text);
          if (!tree) { step.fail(); throw new ParseFailure(res.text, 'building the mind map'); }
          step.done(`${countNodes(tree)} nodes`);
          const saveStep = panel.step('Save to your vault');
          const saved = await this.saveMindMap(title, concept, notes, tree, gathered.usedDigest);
          saveStep.done(saved.note.path);
          panel.complete();
          await this.renderMindMapResult(outHost, {
            title, tree, note: saved.note, canvas: saved.canvas, sources: notes.length, usedDigest: gathered.usedDigest, regenerate: () => { void run(); },
          });
        } else {
          const out = await explain(input);
          const saveStep = panel.step('Save to your vault');
          const file = await this.saveExplanation(title, concept, notes, out.markdown, out.usedDigest);
          saveStep.done(file.path);
          panel.complete();
          await this.renderExplainResult(outHost, {
            title, file, markdown: out.markdown, notes: notes.length, usedDigest: out.usedDigest,
            read: out.sectionsRead, total: out.sectionsTotal, regenerate: () => { void run(); },
          });
        }
        await this.plugin.store.logActivity();
        this.renderSavedList(savedHost);
        renderList();
      } catch (e) {
        if (e instanceof SourceError) panel.finish('warn', 'Could not read a source', e.message);
        else this.showFailure(panel, e, retry);
      } finally {
        updateGenerate();
      }
    };
    generateBtn.addEventListener('click', () => { void run(); });

    renderFolders();
    renderList();
    renderExtras();
    updateBudget();
    this.renderSavedList(savedHost);
  }

  // ---- Summary screen ----

  private renderSummary(root: HTMLElement) {
    const summary = root.createDiv({ cls: 'sc-summary' });
    summary.createDiv({ cls: 'sc-summary-title', text: 'Session Complete' });

    const reviewed = this.sessionNotes.length;
    let masteryDelta = 0;
    for (let i = 0; i < this.sessionNotes.length; i++) {
      masteryDelta += this.sessionNotes[i].data.mastery - (this.masteryBefore[i] ?? 0);
    }
    const avgDelta = reviewed > 0 ? Math.round(masteryDelta / reviewed) : 0;
    const sign = avgDelta >= 0 ? '+' : '';

    summary.createDiv({
      cls: 'sc-summary-subtitle',
      text: `Avg mastery change: ${sign}${avgDelta}%`,
    });

    const stats = summary.createDiv({ cls: 'sc-summary-stats' });
    const s1 = stats.createDiv();
    s1.createDiv({ cls: 'sc-summary-stat-value', text: String(reviewed) });
    s1.createDiv({ cls: 'sc-summary-stat-label', text: 'notes reviewed' });

    const done = summary.createEl('button', { cls: 'sc-btn sc-btn-primary', text: 'Done' });
    done.style.maxWidth = '200px';
    done.style.margin = '0 auto';
    done.addEventListener('click', () => { this.screen = 'dashboard'; this.render(); });
  }

  // ---- Helpers ----

  private formatDueLabel(dueDate: number): string {
    const now = Date.now();
    const diffMs = dueDate - now;
    const diffDays = Math.round(diffMs / (24 * 60 * 60 * 1000));
    if (diffDays < -1) return `${Math.abs(diffDays)} days ago`;
    if (diffDays === -1) return 'Yesterday';
    if (diffDays === 0) return 'Today';
    if (diffDays === 1) return 'Tomorrow';
    return `In ${diffDays} days`;
  }
}
