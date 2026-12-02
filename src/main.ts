import { Plugin, TFile, Notice, Menu } from 'obsidian';
import { StudyStore } from './tracking/store';
import { SessionView, VIEW_TYPE } from './ui/session-view';
import { StudySettingsTab } from './ui/settings-tab';
import { ensureNoteTracked } from './session/orchestrator';
import { checkClaudeAvailable } from './claude';
import { DigestStore } from './tracking/digest-store';

export default class StudyConductorPlugin extends Plugin {
  store: StudyStore;
  digests: DigestStore;
  claudeAvailable = false;

  async onload() {
    this.store = new StudyStore(this);
    await this.store.load();
    this.digests = new DigestStore(this.app.vault.adapter, `${this.manifest.dir}/digests.json`);
    await this.digests.load();
    this.registerEvent(this.app.vault.on('rename', (file, oldPath) => { void this.digests.rename(oldPath, file.path); }));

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

    this.addSettingTab(new StudySettingsTab(this.app, this));

    // Right-click context menu in file explorer
    this.registerEvent(
      this.app.workspace.on('file-menu', (menu: Menu, file) => {
        if (!(file instanceof TFile) || file.extension !== 'md') return;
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

  async onunload() {
    this.app.workspace.detachLeavesOfType(VIEW_TYPE);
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
