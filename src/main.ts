import { Plugin, TFile, Notice, Menu, normalizePath } from 'obsidian';
import { StudyStore } from './tracking/store';
import { SessionView, VIEW_TYPE } from './ui/session-view';
import { StudySettingsTab } from './ui/settings-tab';
import { ensureNoteTracked } from './session/orchestrator';
import { checkClaudeAvailable } from './claude';
import { DigestStore } from './tracking/digest-store';
import { parseMermaidMindmap, parseCanvas, replaceMindmapInNote, toCanvas, countNodes, MindSource } from './methods/mindmap';
import { MistakeStore } from './tracking/mistakes';

export default class StudyConductorPlugin extends Plugin {
  store: StudyStore;
  digests: DigestStore;
  mistakes: MistakeStore;
  claudeAvailable = false;

  async onload() {
    this.store = new StudyStore(this);
    await this.store.load();
    this.digests = new DigestStore(this.app.vault.adapter, `${this.manifest.dir}/digests.json`);
    await this.digests.load();
    this.mistakes = new MistakeStore(this.app.vault.adapter, `${this.manifest.dir}/mistakes.json`);
    await this.mistakes.load();
    this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
      void this.digests.rename(oldPath, file.path);
      void this.mistakes.rename(oldPath, file.path);
    }));

    this.registerView(VIEW_TYPE, (leaf) => new SessionView(leaf, this));

    this.addRibbonIcon('graduation-cap', 'Study Conductor', () => this.openSession());

    this.addCommand({
      id: 'open-session',
      name: 'Open study session',
      callback: () => this.openSession(),
    });

    this.addCommand({
      id: 'track-current-note',
      name: 'Add current note to study queue',
      callback: () => this.trackCurrentNote(),
    });

    this.addCommand({
      id: 'quiz-current-note',
      name: 'Quiz me on the current note',
      callback: () => this.withActiveNote(file => this.quizNote(file)),
    });

    this.addCommand({
      id: 'cards-current-note',
      name: 'Make flashcards from the current note',
      callback: () => this.withActiveNote(file => this.cardsFromNote(file)),
    });

    this.addCommand({
      id: 'mindmap-note-to-canvas',
      name: 'Mind map: update the canvas from this note',
      callback: () => this.withActiveNote(file => this.canvasFromNote(file)),
    });

    this.addCommand({
      id: 'mindmap-canvas-to-note',
      name: 'Mind map: update the note from this canvas',
      callback: () => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== 'canvas') { new Notice('Open a mind map canvas first.'); return; }
        void this.noteFromCanvas(file);
      },
    });

    this.addSettingTab(new StudySettingsTab(this.app, this));

    // Right-click context menu in file explorer
    this.registerEvent(
      this.app.workspace.on('file-menu', (menu: Menu, file) => {
        if (!(file instanceof TFile)) return;
        if (file.extension === 'canvas') {
          menu.addItem(item => {
            item.setTitle('Study Conductor: update mind map note from this canvas').setIcon('refresh-cw').onClick(() => { void this.noteFromCanvas(file); });
          });
          return;
        }
        if (file.extension !== 'md') return;
        const isTracked = !!this.store.getNoteData(file.path);
        menu.addItem(item => {
          item
            .setTitle(isTracked ? 'Study Conductor: untrack note' : 'Study Conductor: track note')
            .setIcon('graduation-cap')
            .onClick(async () => {
              if (isTracked) {
                await this.untrackNote(file);
              } else {
                await this.trackFile(file);
              }
            });
        });
        menu.addItem(item => {
          item.setTitle('Study Conductor: quiz this note').setIcon('help-circle').onClick(() => { void this.quizNote(file); });
        });
        menu.addItem(item => {
          item.setTitle('Study Conductor: make flashcards').setIcon('layers').onClick(() => { void this.cardsFromNote(file); });
        });
        if (this.app.metadataCache.getFileCache(file)?.frontmatter?.type === 'mindmap') {
          menu.addItem(item => {
            item.setTitle('Study Conductor: update canvas from this mind map').setIcon('refresh-cw').onClick(() => { void this.canvasFromNote(file); });
          });
        }
      }),
    );

    if (this.store.settings.claudeEnabled) {
      checkClaudeAvailable(this.store.settings.claudePath).then(available => {
        this.claudeAvailable = available;
        if (available) {
          new Notice('Study Conductor: Claude is available.');
          this.refreshOpenSession(true);
        }
      });
    }
  }

  async openSession() {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE);
    if (existing.length) {
      this.app.workspace.revealLeaf(existing[0]);
      return;
    }
    const leaf = this.app.workspace.getLeaf('tab');
    await leaf.setViewState({ type: VIEW_TYPE, active: true });
    this.app.workspace.revealLeaf(leaf);
  }

  private withActiveNote(action: (file: TFile) => Promise<void>) {
    const file = this.app.workspace.getActiveFile();
    if (!file || file.extension !== 'md') {
      new Notice('Open a note first.');
      return;
    }
    void action(file);
  }

  private async sessionView(): Promise<SessionView | null> {
    await this.openSession();
    const view = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0]?.view;
    return view instanceof SessionView ? view : null;
  }

  async quizNote(file: TFile) {
    const view = await this.sessionView();
    if (view) await view.quickQuiz(file);
  }

  async cardsFromNote(file: TFile) {
    const view = await this.sessionView();
    if (view) await view.quickCards(file);
  }

  private pathBeside(file: TFile, name: string): string {
    const folder = file.parent && file.parent.path !== '/' ? `${file.parent.path}/` : '';
    return `${folder}${name}`;
  }

  // The mind map note and its canvas describe the same tree, so either one can rebuild the other.
  async canvasFromNote(file: TFile) {
    const tree = parseMermaidMindmap(await this.app.vault.read(file));
    if (!tree) { new Notice('No Mermaid mind map found in this note.'); return; }

    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    const linked = typeof fm?.canvas === 'string' ? fm.canvas.match(/\[\[(.+?)\]\]/)?.[1] : undefined;
    const canvasPath = normalizePath(linked ?? this.pathBeside(file, `${file.basename}.canvas`));

    const sources: MindSource[] = (Array.isArray(fm?.sources) ? fm.sources as unknown[] : []).filter((s): s is string => typeof s === 'string').map(ref => {
      if (/^https?:\/\//.test(ref)) return { title: ref, url: ref };
      const target = ref.replace(/^\[\[|\]\]$/g, '');
      const found = [target, `${target}.md`].map(p => this.app.vault.getAbstractFileByPath(p)).find(f => f instanceof TFile);
      return found ? { title: found.name, vaultPath: found.path } : { title: target.split('/').pop() ?? target };
    });

    const json = toCanvas(tree, sources);
    const existing = this.app.vault.getAbstractFileByPath(canvasPath);
    if (existing instanceof TFile) await this.app.vault.modify(existing, json);
    else await this.app.vault.create(canvasPath, json);
    new Notice(`Canvas "${canvasPath}" rebuilt from the note (${countNodes(tree)} nodes). Node positions and colors were reset.`);
  }

  async noteFromCanvas(file: TFile) {
    const tree = parseCanvas(await this.app.vault.read(file));
    if (!tree) { new Notice('Could not read a mind map from this canvas. It needs text nodes joined by arrows.'); return; }

    const notePath = normalizePath(this.pathBeside(file, `${file.basename}.md`));
    const existing = this.app.vault.getAbstractFileByPath(notePath);
    if (existing instanceof TFile) {
      await this.app.vault.process(existing, (content) => replaceMindmapInNote(content, tree));
    } else {
      const start = `---\ntype: mindmap\ncanvas: ${JSON.stringify(`[[${file.path}]]`)}\n---\n\n# ${file.basename} mind map\n`;
      await this.app.vault.create(notePath, replaceMindmapInNote(start, tree));
    }
    new Notice(`Note "${notePath}" updated from the canvas (${countNodes(tree)} nodes).`);
  }

  async trackCurrentNote() {
    const file = this.app.workspace.getActiveFile();
    if (!file) {
      new Notice('No active note.');
      return;
    }
    await this.trackFile(file);
  }

  async trackFile(file: TFile) {
    const content = await this.app.vault.cachedRead(file);
    await ensureNoteTracked(file, content, this.store);
    new Notice(`"${file.basename}" added to study queue.`);
    this.refreshOpenSession();
  }

  async untrackNote(file: TFile) {
    await this.store.removeNote(file.path);
    new Notice(`"${file.basename}" removed from study queue.`);
    this.refreshOpenSession();
  }

  refreshOpenSession(all = false) {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE);
    if (leaves.length) {
      (leaves[0].view as SessionView).refresh(all);
    }
  }
}
