import { App, PluginSettingTab, Setting } from 'obsidian';
import { StudyMethod } from '../types';
import type StudyConductorPlugin from '../main';
import { checkClaudeAvailable, MODELS, EFFORTS } from '../claude';

export class StudySettingsTab extends PluginSettingTab {
  constructor(app: App, private plugin: StudyConductorPlugin) {
    super(app, plugin);
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName('Session size')
      .setDesc('Maximum number of notes per study session (1-50).')
      .addText(text =>
        text
          .setPlaceholder('20')
          .setValue(String(this.plugin.store.settings.sessionSize))
          .onChange(async value => {
            const n = parseInt(value, 10);
            if (!isNaN(n) && n >= 1 && n <= 50) {
              await this.plugin.store.updateSettings({ sessionSize: n });
            }
          }),
      );

    new Setting(containerEl)
      .setName('Default study method')
      .setDesc('Fallback method when no method can be auto-detected from note content.')
      .addDropdown(drop =>
        drop
          .addOption('srs', 'Spaced Repetition (SRS)')
          .addOption('feynman', 'Feynman Technique')
          .addOption('recall', 'Active Recall')
          .setValue(this.plugin.store.settings.defaultMethod)
          .onChange(async value => {
            await this.plugin.store.updateSettings({ defaultMethod: value as StudyMethod });
          }),
      );

    new Setting(containerEl)
      .setName('Enable Claude AI features')
      .setDesc('Use the Claude Code CLI for explanations, gap analysis, scoring, quizzes, flashcards and summaries. Requires Claude Code to be installed and signed in.')
      .addToggle(toggle =>
        toggle
          .setValue(this.plugin.store.settings.claudeEnabled)
          .onChange(async value => {
            await this.plugin.store.updateSettings({ claudeEnabled: value });
            this.plugin.claudeAvailable = false;
            if (value) {
              this.plugin.claudeAvailable = await checkClaudeAvailable(
                this.plugin.store.settings.claudePath,
              );
            }
          }),
      );

    new Setting(containerEl)
      .setName('Claude model')
      .setDesc('Haiku is the fastest and uses the least of your plan limit. Opus is the most capable but slowest.')
      .addDropdown(drop => {
        for (const m of MODELS) drop.addOption(m.id, m.label);
        drop.setValue(this.plugin.store.settings.model).onChange(async value => {
          await this.plugin.store.updateSettings({ model: value });
        });
      });

    new Setting(containerEl)
      .setName('Thinking effort')
      .setDesc('How much Claude reasons before answering. Low is fastest; higher is slower and uses more of your plan limit.')
      .addDropdown(drop => {
        for (const e of EFFORTS) drop.addOption(e.id, e.label);
        drop.setValue(this.plugin.store.settings.effort).onChange(async value => {
          await this.plugin.store.updateSettings({ effort: value });
        });
      });

    new Setting(containerEl)
      .setName('Digest mode')
      .setDesc('A digest is a saved summary of each note section. Claude reads digests first, then only the sections it needs in full. "Only when too long" reads short inputs directly.')
      .addDropdown(drop =>
        drop
          .addOption('auto', 'Only when notes are too long')
          .addOption('always', 'Always')
          .setValue(this.plugin.store.settings.digestMode)
          .onChange(async value => {
            await this.plugin.store.updateSettings({ digestMode: value as 'auto' | 'always' });
          }),
      );

    new Setting(containerEl)
      .setName('Tutor shows correct answers')
      .setDesc('The Socratic tutor always tells you whether your answer was right. When it was wrong or partly right, the correct answer is either hidden behind a button ("When I ask") or shown straight away ("Always").')
      .addDropdown(drop =>
        drop
          .addOption('ask', 'When I ask')
          .addOption('always', 'Always')
          .setValue(this.plugin.store.settings.tutorShowAnswers)
          .onChange(async value => {
            await this.plugin.store.updateSettings({ tutorShowAnswers: value as 'ask' | 'always' });
          }),
      );

    new Setting(containerEl)
      .setName('Flashcard destination')
      .setDesc('Where generated flashcards are written. "In the note itself" adds a Flashcards section to the source note. "In a separate note" creates a flashcards note in the Flashcards subfolder and leaves the source note untouched.')
      .addDropdown(drop =>
        drop
          .addOption('note', 'In the note itself')
          .addOption('separate', 'In a separate note')
          .setValue(this.plugin.store.settings.cardsTarget)
          .onChange(async value => {
            await this.plugin.store.updateSettings({ cardsTarget: value as 'note' | 'separate' });
          }),
      );

    new Setting(containerEl)
      .setName('Explanations folder')
      .setDesc('Where generated explanations, saved quizzes and separate flashcard notes are kept in your vault.')
      .addText(text =>
        text
          .setPlaceholder('Study Conductor')
          .setValue(this.plugin.store.settings.explainFolder)
          .onChange(async value => {
            await this.plugin.store.updateSettings({ explainFolder: value.trim().replace(/^\/+|\/+$/g, '') || 'Study Conductor' });
          }),
      );

    new Setting(containerEl)
      .setName('Claude executable path')
      .setDesc('Full path to the claude command, for example C:\\Users\\you\\AppData\\Roaming\\npm\\claude.cmd on Windows, or the output of "which claude" on macOS and Linux. Obsidian often does not see your shell PATH, so a full path is the most reliable choice.')
      .addText(text =>
        text
          .setPlaceholder('claude')
          .setValue(this.plugin.store.settings.claudePath)
          .onChange(async value => {
            await this.plugin.store.updateSettings({ claudePath: value.trim() || 'claude' });
          }),
      );
  }
}
