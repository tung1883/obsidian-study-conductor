import { Plugin } from 'obsidian';
import { NoteStudyData, PluginData, PluginSettings, DEFAULT_SETTINGS } from '../types';
import { dateKey } from './activity';
import { setClaudeConfig } from '../claude';

export class StudyStore {
  private data: PluginData = { notes: {}, settings: { ...DEFAULT_SETTINGS }, activity: {} };

  constructor(private plugin: Plugin) {}

  async load() {
    const saved = await this.plugin.loadData() as Partial<PluginData> | null;
    this.data = {
      notes: saved?.notes ?? {},
      settings: { ...DEFAULT_SETTINGS, ...saved?.settings },
      activity: saved?.activity ?? {},
    };
    setClaudeConfig(this.data.settings);
  }

  async save() {
    await this.plugin.saveData(this.data);
  }

  get settings(): PluginSettings {
    return this.data.settings;
  }

  async updateSettings(patch: Partial<PluginSettings>) {
    Object.assign(this.data.settings, patch);
    setClaudeConfig(this.data.settings);
    await this.save();
  }

  getNoteData(path: string): NoteStudyData | undefined {
    return this.data.notes[path];
  }

  async setNoteData(data: NoteStudyData) {
    this.data.notes[data.notePath] = data;
    await this.save();
  }

  getAllNotes(): NoteStudyData[] {
    return Object.values(this.data.notes);
  }

  async removeNote(path: string) {
    delete this.data.notes[path];
    await this.save();
  }

  getActivity(): Record<string, number> {
    return this.data.activity;
  }

  async logActivity(count = 1) {
    const key = dateKey(Date.now());
    this.data.activity[key] = (this.data.activity[key] ?? 0) + count;
    await this.save();
  }

  getDueNotes(now = Date.now()): NoteStudyData[] {
    return this.getAllNotes()
      .filter(n => n.dueDate <= now)
      .sort((a, b) => {
        const diff = (now - b.dueDate) - (now - a.dueDate);
        if (diff !== 0) return diff;
        return a.mastery - b.mastery;
      });
  }
}
