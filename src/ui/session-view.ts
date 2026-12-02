import { ItemView, WorkspaceLeaf, Notice, TFile, MarkdownRenderer } from 'obsidian';
import type StudyConductorPlugin from '../main';
import { StudyMethod, SRSRating } from '../types';
import { SessionNote, buildSession, computeMastery, updateDueDate, ensureNoteTracked } from '../session/orchestrator';
import { scheduleCard, nextIntervalLabel, getDueCards } from '../methods/srs';
import { analyzeFeynman, FeynmanAnalysis } from '../methods/feynman';
import { generateQuestions, scoreAnswer, RecallQuestion } from '../methods/recall';
import { explain, ClaudeFailure, ParseFailure, SourceNote, DIRECT_LIMIT } from '../methods/explain';
import { summarizeNote } from '../methods/summarize';
import { ActivityPanel, PanelAction, makeAsk } from './activity';
import { MODELS, EFFORTS } from '../claude';
import { generateFlashcards, appendCardsToNote } from '../methods/flashcards';
import { generateQuiz, QuizQuestion } from '../methods/quiz';
import { computeStreak, buildHeatmap } from '../tracking/activity';

export const VIEW_TYPE = 'study-conductor-session';

type Screen = 'dashboard' | 'srs' | 'feynman' | 'recall' | 'summary' | 'explain' | 'quiz';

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
      case 'summary': this.renderSummary(root); break;
      case 'explain': this.renderExplain(root); break;
      case 'quiz': this.renderQuiz(root, this.sessionNotes[this.currentIndex]); break;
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

    this.renderHeatmap(dash, activity);

    // Start session button
    const startBtn = dash.createEl('button', { cls: 'sc-btn sc-btn-primary', text: 'Start Study Session' });
    startBtn.addEventListener('click', () => this.startSession());
    if (dueNotes.length === 0) startBtn.setAttribute('disabled', 'true');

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
      const nameEl = row.createSpan({ cls: 'sc-note-title', text: note.notePath.split('/').pop()?.replace(/\.md$/, '') ?? note.notePath });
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
        this.routeToMethod(sessionNote, note.suggestedMethod);
      });

      const quizBtn = actions.createEl('button', { cls: 'sc-btn sc-btn-secondary sc-row-btn', text: 'Quiz' });
      quizBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!this.requireClaude()) return;
        await this.withBusy(quizBtn, 'Generating...', async () => {
          const sessionNote = await this.loadNote(note.notePath);
          if (!sessionNote) return;
          const questions = await generateQuiz(sessionNote.content, this.plugin.store.settings.claudePath);
          if (questions.length === 0) { new Notice('Could not generate a quiz. Try again.'); return; }
          this.sessionNotes = [sessionNote];
          this.currentIndex = 0;
          this.masteryBefore = [note.mastery];
          this.quiz = questions;
          this.quizIndex = 0;
          this.quizCorrect = 0;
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
          added = await this.generateCardsFor(note.notePath);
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
          const result = await summarizeNote(sessionNote.content, this.plugin.store.settings.claudePath);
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

  // Returns the number of new cards added to the note.
  private async generateCardsFor(path: string): Promise<number> {
    const sessionNote = await this.loadNote(path);
    if (!sessionNote) return 0;
    const cards = await generateFlashcards(sessionNote.content, this.plugin.store.settings.claudePath);
    if (cards.length === 0) { new Notice('Could not generate flashcards. Try again.'); return 0; }

    let added = 0;
    let newContent = '';
    await this.app.vault.process(sessionNote.file, (existing) => {
      const result = appendCardsToNote(existing, cards);
      added = result.added;
      newContent = result.content;
      return result.content;
    });
    if (added === 0) { new Notice('No new flashcards: all generated cards already exist.'); return 0; }

    const hadCards = (sessionNote.data.methods.srs?.cards.length ?? 0) > 0;
    const synced = await ensureNoteTracked(sessionNote.file, newContent, this.plugin.store);
    const updated = {
      ...synced,
      suggestedMethod: hadCards ? synced.suggestedMethod : 'srs' as StudyMethod,
      dueDate: Math.min(synced.dueDate, Date.now()),
    };
    await this.plugin.store.setNoteData(updated);
    new Notice(`Added ${added} flashcards to "${sessionNote.file.basename}".`);
    return added;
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
    this.routeToMethod(notes[0], notes[0].data.suggestedMethod);
  }

  private routeToMethod(note: SessionNote, method: StudyMethod) {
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
      this.routeToMethod(note, note.data.suggestedMethod);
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
    const methods: StudyMethod[] = ['srs', 'feynman', 'recall'];
    for (const m of methods) {
      const chip = chips.createSpan({ cls: 'sc-chip', text: m.toUpperCase() });
      if (m === activeMethod) chip.addClass(`chip-active-${m}`);
      chip.addEventListener('click', () => {
        note.data.suggestedMethod = m;
        this.routeToMethod(note, m);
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

    const complete = async (analysis: FeynmanAnalysis) => {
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
        });
        return;
      }

      const panel = new ActivityPanel(panelHost, 'Claude is working', 'Analyzing your explanation against the source note');
      const ask = makeAsk(panel, this.plugin.store.settings.claudePath);
      const outcome = await analyzeFeynman(note.content, explanation, (p) => ask(p));

      const actionsOnFailure = (): PanelAction[] => [
        { label: 'Retry', primary: true, onClick: () => { analyzeBtn.removeAttribute('disabled'); analyzeBtn.click(); } },
        { label: 'Self-rate instead', onClick: () => panel.addSelfRate(async (score) => { await complete(selfRated(score)); }) },
      ];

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
        const outcome = await scoreAnswer(q.question, note.content, textarea.value, (p) => ask(p));

        const showScore = async (score: number, feedback: string) => {
          await this.saveRecallResult(note, score);
          const scoreEl = scorePanel.createDiv({ cls: 'sc-score-value' });
          scoreEl.textContent = `${score}/100`;
          scoreEl.style.color = score >= 70 ? 'var(--color-green)' : score >= 40 ? 'var(--color-orange)' : 'var(--color-red)';
          if (feedback) scorePanel.createDiv({ cls: 'sc-score-feedback', text: feedback });
          revealBtn.style.display = 'none';
          const nextBtn = screen.createEl('button', { cls: 'sc-btn sc-btn-primary', text: 'Next Note' });
          nextBtn.addEventListener('click', () => this.nextNote());
        };

        if (outcome.ok === false) {
          revealBtn.textContent = 'Reveal and Score';
          revealBtn.removeAttribute('disabled');
          const actions: PanelAction[] = [
            { label: 'Retry', primary: true, onClick: () => revealBtn.click() },
            { label: 'Self-rate instead', onClick: () => panel.addSelfRate(async (score) => {
              panel.destroy();
              await showScore(score, 'Self-rated.');
            }) },
          ];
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

  // ---- Quiz screen ----

  private renderQuiz(root: HTMLElement, note: SessionNote) {
    const screen = root.createDiv({ cls: 'sc-session-screen' });
    const header = screen.createDiv({ cls: 'sc-session-header' });
    const meta = header.createDiv({ cls: 'sc-session-meta' });
    meta.createSpan({ cls: 'sc-session-pill pill-quiz', text: 'QUIZ' });
    meta.createSpan({ cls: 'sc-session-progress-text', text: note.file.basename });
    const close = header.createDiv({ cls: 'sc-session-close', text: 'x' });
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
            // Quiz score counts toward recall mastery
            await this.saveRecallResult(note, Math.round((this.quizCorrect / this.quiz.length) * 100));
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

    const actions = result.createDiv({ cls: 'sc-feynman-actions' });
    const again = actions.createEl('button', { cls: 'sc-btn sc-btn-secondary', text: 'New quiz' });
    again.addEventListener('click', async () => {
      let ready = false;
      await this.withBusy(again, 'Generating...', async () => {
        const questions = await generateQuiz(note.content, this.plugin.store.settings.claudePath);
        if (questions.length === 0) { new Notice('Could not generate a quiz. Try again.'); return; }
        this.quiz = questions;
        this.quizIndex = 0;
        this.quizCorrect = 0;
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
      ...notes.map(n => `  - ${JSON.stringify(`[[${n.path.replace(/\.md$/, '')}]]`)}`),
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

  private renderSavedList(host: HTMLElement) {
    host.empty();
    const folder = this.plugin.store.settings.explainFolder;
    const files = this.app.vault.getMarkdownFiles()
      .filter(f => f.path.startsWith(`${folder}/`))
      .sort((a, b) => b.stat.mtime - a.stat.mtime)
      .slice(0, 8);
    if (files.length === 0) return;
    host.createDiv({ cls: 'sc-section-label', text: 'Saved explanations' }).style.marginTop = '8px';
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
    header.createDiv({ cls: 'sc-session-meta' }).createSpan({ cls: 'sc-session-pill', text: 'EXPLAIN' });
    const close = header.createDiv({ cls: 'sc-session-close', text: 'x' });
    close.addEventListener('click', () => { this.screen = 'dashboard'; this.render(); });

    const settings = this.plugin.store.settings;
    const useClaudeExplain = this.plugin.claudeAvailable && settings.claudeEnabled;
    const fmt = (n: number) => n.toLocaleString('en-US');

    screen.createDiv({ cls: 'sc-explain-label', text: 'What concept do you want Claude to explain? Leave empty to explain the selected notes.' });
    const conceptInput = screen.createEl('input', { cls: 'sc-explain-concept-input', type: 'text' });
    conceptInput.placeholder = 'e.g. "Self-attention in Transformers"';
    conceptInput.value = this.explainConcept;

    const toggles = screen.createDiv({ cls: 'sc-source-toggles' });
    const togPaste = toggles.createEl('button', { cls: 'sc-btn sc-btn-ghost sc-explain-source-toggle' });
    const togVault = toggles.createEl('button', { cls: 'sc-btn sc-btn-ghost sc-explain-source-toggle' });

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

    const files = this.app.vault.getMarkdownFiles()
      .filter(f => !f.path.startsWith(`${settings.explainFolder}/`))
      .sort((a, b) => b.stat.mtime - a.stat.mtime);
    const topFolder = (path: string) => (path.includes('/') ? path.split('/')[0] : '(root)');

    const updateGenerate = () => {
      const hasConcept = conceptInput.value.trim() !== '';
      const n = this.explainSelected.size;
      let label = 'Enter a concept or pick notes';
      let enabled = false;
      if (hasConcept) { label = 'Explain with Claude'; enabled = true; }
      else if (n > 0) { label = n === 1 ? 'Explain this note' : `Explain these ${n} notes`; enabled = true; }
      else if (sourceArea.value.trim()) { label = 'Explain the pasted text'; enabled = true; }
      if (!useClaudeExplain) { label = 'Claude offline'; enabled = false; }
      generateBtn.textContent = label;
      if (enabled) generateBtn.removeAttribute('disabled'); else generateBtn.setAttribute('disabled', 'true');
    };

    const updateToggles = () => {
      togVault.textContent = this.explainVaultOpen ? '- Hide vault notes'
        : this.explainSelected.size ? `+ Vault notes (${this.explainSelected.size} selected)` : '+ Add vault notes';
      togPaste.textContent = this.explainPasteOpen ? '- Hide source material' : '+ Add source material';
      vaultWrap.style.display = this.explainVaultOpen ? 'block' : 'none';
      pasteWrap.style.display = this.explainPasteOpen ? 'block' : 'none';
    };

    const updateBudget = () => {
      const picked = files.filter(f => this.explainSelected.has(f.path));
      const total = picked.reduce((s, f) => s + f.stat.size, 0);
      budLeft.setText(picked.length
        ? `${picked.length} ${picked.length === 1 ? 'note' : 'notes'} selected, ${fmt(total)} characters`
        : 'No notes selected');
      budRight.setText(!picked.length ? ''
        : settings.digestMode === 'always' ? 'Digest on: Claude reads summaries first'
          : total > DIRECT_LIMIT ? 'Too long to read in full: Claude will use a digest'
            : 'Fits: Claude reads all of it');
      updateToggles();
      updateGenerate();
    };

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
        const row = list.createDiv({ cls: `sc-picker-row${this.explainSelected.has(f.path) ? ' sel' : ''}` });
        row.createSpan({ cls: 'sc-check' });
        const main = row.createDiv({ cls: 'sc-picker-main' });
        main.createDiv({ cls: 'sc-picker-title', text: f.basename });
        main.createDiv({ cls: 'sc-picker-path', text: f.path });
        if (this.plugin.digests.isFresh(f.path, f.stat.mtime)) row.createSpan({ cls: 'sc-digest-tag', text: 'digest ready' });
        if (this.plugin.store.getNoteData(f.path)) row.createSpan({ cls: 'sc-tracked-tag', text: 'tracked' });
        row.createSpan({ cls: 'sc-picker-size', text: `${fmt(f.stat.size)} chars` });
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
    search.addEventListener('input', () => { this.explainQuery = search.value; renderList(); });
    conceptInput.addEventListener('input', () => { this.explainConcept = conceptInput.value; updateGenerate(); });
    sourceArea.addEventListener('input', () => { this.explainPasted = sourceArea.value; updateGenerate(); });

    const run = async () => {
      const concept = conceptInput.value.trim();
      const pasted = sourceArea.value;
      const notes: SourceNote[] = [];
      for (const path of this.explainSelected) {
        const f = this.app.vault.getAbstractFileByPath(path);
        if (f instanceof TFile) notes.push({ path: f.path, title: f.basename, content: await this.app.vault.read(f), mtime: f.stat.mtime });
      }
      if (!concept && notes.length === 0 && !pasted.trim()) { new Notice('Enter a concept or pick notes first.'); return; }

      outHost.empty();
      generateBtn.setAttribute('disabled', 'true');
      generateBtn.textContent = 'Generating...';
      const title = this.explainTitle(concept, notes);
      const panel = new ActivityPanel(outHost, 'Claude is working', concept ? `Explaining "${concept}"` : `Explaining ${notes.length || 1} ${notes.length === 1 ? 'note' : 'notes'}`);
      const ask = makeAsk(panel, settings.claudePath);
      const retry: PanelAction[] = [{ label: 'Retry', primary: true, onClick: () => { void run(); } }];

      try {
        const out = await explain({ concept, notes, pasted, digestMode: settings.digestMode, digests: this.plugin.digests, reporter: panel, ask });
        const saveStep = panel.step('Save to your vault');
        const file = await this.saveExplanation(title, concept, notes, out.markdown, out.usedDigest);
        saveStep.done(file.path);
        panel.complete();
        await this.renderExplainResult(outHost, {
          title, file, markdown: out.markdown, notes: notes.length, usedDigest: out.usedDigest,
          read: out.sectionsRead, total: out.sectionsTotal, regenerate: () => { void run(); },
        });
        await this.plugin.store.logActivity();
        this.renderSavedList(savedHost);
        renderList();
      } catch (e) {
        if (e instanceof ClaudeFailure) panel.showFailure(e.result, retry);
        else if (e instanceof ParseFailure) panel.showParseFailure(e.raw, retry);
        else { panel.finish('failed', 'Something went wrong', e instanceof Error ? e.message : String(e)); console.error(e); }
      } finally {
        updateGenerate();
      }
    };
    generateBtn.addEventListener('click', () => { void run(); });

    renderFolders();
    renderList();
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
