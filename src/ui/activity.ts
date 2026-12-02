import { askClaude, claudeConfig, ClaudeResult } from '../claude';
import type { AskStep, Reporter, StepHandle } from '../methods/explain';

type Kind = 'running' | 'done' | 'failed' | 'warn' | 'cancelled';

export interface PanelAction {
  label: string;
  primary?: boolean;
  onClick: () => void;
}

const fmt = (n: number) => n.toLocaleString('en-US');

function formatElapsed(ms: number): string {
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}

export class ActivityPanel implements Reporter {
  readonly el: HTMLElement;
  private ac = new AbortController();
  private head: HTMLElement;
  private titleEl: HTMLElement;
  private subEl: HTMLElement;
  private elapsedEl: HTMLElement;
  private cancelBtn: HTMLButtonElement;
  private stepsEl: HTMLElement;
  private streamWrap: HTMLElement;
  private streamLabel: HTMLElement;
  private streamEl: HTMLElement;
  private noteEl: HTMLElement;
  private actionsEl: HTMLElement;
  private timer: number;
  private t0 = Date.now();
  private running = true;
  private streamText = '';
  private pending = false;

  constructor(parent: HTMLElement, title: string, sub: string) {
    this.el = parent.createDiv({ cls: 'sc-activity running' });
    this.head = this.el.createDiv({ cls: 'sc-activity-head' });
    this.head.createSpan({ cls: 'sc-act-dot' });
    const titles = this.head.createDiv();
    this.titleEl = titles.createDiv({ cls: 'sc-act-title', text: title });
    this.subEl = titles.createDiv({ cls: 'sc-act-sub', text: sub });
    this.head.createSpan({ cls: 'sc-act-spacer' });
    const meta = this.head.createDiv({ cls: 'sc-act-meta' });
    meta.createSpan({ cls: 'sc-model-chip', text: `${claudeConfig.model}, ${claudeConfig.effort} effort` });
    this.elapsedEl = meta.createSpan({ text: '0.0s' });
    this.cancelBtn = this.head.createEl('button', { cls: 'sc-act-btn danger', text: 'Cancel' });
    this.cancelBtn.addEventListener('click', () => {
      this.ac.abort();
      this.finish('cancelled', 'Cancelled', 'Claude was stopped. Nothing was saved.');
    });

    this.stepsEl = this.el.createEl('ul', { cls: 'sc-steps' });

    this.streamWrap = this.el.createDiv({ cls: 'sc-stream-wrap' });
    const sHead = this.streamWrap.createDiv({ cls: 'sc-stream-head' });
    this.streamLabel = sHead.createSpan({ cls: 'sc-stream-label', text: 'Live output' });
    const tools = sHead.createDiv({ cls: 'sc-stream-tools' });
    const copy = tools.createEl('button', { text: 'Copy' });
    copy.addEventListener('click', () => {
      void navigator.clipboard?.writeText(this.streamText);
      copy.textContent = 'Copied';
      window.setTimeout(() => { copy.textContent = 'Copy'; }, 1200);
    });
    const hide = tools.createEl('button', { text: 'Hide' });
    hide.addEventListener('click', () => {
      const hidden = this.streamEl.style.display === 'none';
      this.streamEl.style.display = hidden ? '' : 'none';
      hide.textContent = hidden ? 'Hide' : 'Show';
    });
    this.streamEl = this.streamWrap.createEl('pre', { cls: 'sc-stream' });
    this.noteEl = this.streamWrap.createDiv({ cls: 'sc-stream-note' });
    this.noteEl.setText('This is the text Claude is writing, shown as it arrives.');
    this.actionsEl = this.streamWrap.createDiv({ cls: 'sc-act-actions' });

    this.timer = window.setInterval(() => {
      this.elapsedEl.setText(formatElapsed(Date.now() - this.t0));
    }, 200);
  }

  get signal(): AbortSignal {
    return this.ac.signal;
  }

  get elapsedMs(): number {
    return Date.now() - this.t0;
  }

  step(label: string): StepHandle {
    const li = this.stepsEl.createEl('li', { cls: 'sc-step active' });
    li.createSpan({ cls: 'sc-step-mark' });
    li.createSpan({ cls: 'sc-step-label', text: label });
    const meta = li.createSpan({ cls: 'sc-step-meta' });
    return {
      meta: (t) => meta.setText(t),
      done: (m) => { li.className = 'sc-step done'; if (m !== undefined) meta.setText(m); },
      fail: (m) => { li.className = 'sc-step error'; if (m !== undefined) meta.setText(m); },
    };
  }

  setStream(text: string) {
    this.streamText = text;
    if (this.pending) return;
    this.pending = true;
    window.setTimeout(() => {
      this.pending = false;
      this.streamEl.empty();
      this.streamEl.appendText(this.streamText);
      if (this.running) this.streamEl.createSpan({ cls: 'caret' });
      this.streamEl.scrollTop = this.streamEl.scrollHeight;
    }, 80);
  }

  private showStreamNow(text: string, isError: boolean) {
    this.streamText = text;
    this.streamEl.empty();
    this.streamEl.appendText(text);
    this.streamEl.toggleClass('err', isError);
  }

  finish(kind: Kind, title: string, sub = '') {
    this.running = false;
    window.clearInterval(this.timer);
    this.elapsedEl.setText(formatElapsed(Date.now() - this.t0));
    this.el.className = `sc-activity ${kind === 'done' ? '' : kind}`;
    this.titleEl.setText(title);
    this.subEl.setText(sub);
    this.cancelBtn.style.display = 'none';
    this.streamEl.querySelector('.caret')?.remove();
    if (kind !== 'done') this.stepsEl.querySelectorAll('.sc-step.active').forEach(li => { li.className = 'sc-step'; });
  }

  complete(sub = 'The output stays here so you can see exactly what Claude said.') {
    this.finish('done', `Done in ${formatElapsed(Date.now() - this.t0)}`, sub);
  }

  private setActions(actions: PanelAction[]) {
    this.actionsEl.empty();
    for (const a of actions) {
      const b = this.actionsEl.createEl('button', { cls: `sc-btn ${a.primary ? 'sc-btn-primary' : 'sc-btn-secondary'}`, text: a.label });
      b.addEventListener('click', a.onClick);
    }
  }

  showFailure(res: ClaudeResult, actions: PanelAction[]) {
    const secs = formatElapsed(res.ms);
    if (res.error === 'cancelled') {
      this.finish('cancelled', 'Cancelled', 'Claude was stopped. Nothing was saved.');
    } else if (res.error === 'timeout') {
      this.finish('warn', 'Claude took too long', `Stopped after ${secs}`);
      this.noteEl.setText('Try again, or use a shorter input. Whatever Claude had written so far is shown above.');
      if (res.text) this.showStreamNow(res.text, false);
    } else if (res.error === 'spawn') {
      this.finish('failed', 'Could not start Claude', res.detail ?? '');
      this.noteEl.setText('Check the Claude executable path in the plugin settings.');
      this.showStreamNow(res.detail ?? '', true);
    } else {
      this.finish('failed', 'Claude exited with an error', `After ${secs}`);
      const loginIssue = /log ?in|auth|credential/i.test(res.detail ?? '');
      this.noteEl.setText(loginIssue
        ? 'Run "claude auth login" in a terminal, then retry. The plugin uses the same login as the claude command.'
        : 'This is the exact message Claude returned.');
      this.showStreamNow(res.detail ?? '', true);
    }
    this.streamLabel.setText(res.error === 'timeout' ? 'Output so far' : 'Output from Claude');
    this.setActions(actions);
  }

  showParseFailure(raw: string, actions: PanelAction[]) {
    this.finish('warn', "Could not read Claude's reply", 'The reply was not in the expected format.');
    this.streamLabel.setText('What Claude wrote');
    this.noteEl.setText('You can retry, or rate it yourself.');
    this.showStreamNow(raw, false);
    this.setActions(actions);
  }

  addSelfRate(onSave: (score: number) => void) {
    const row = this.actionsEl.createDiv({ cls: 'sc-self-rate-row' });
    const input = row.createEl('input', { cls: 'sc-self-rate-input', type: 'number' });
    input.min = '0'; input.max = '100'; input.value = '70';
    const save = row.createEl('button', { cls: 'sc-btn sc-btn-primary', text: 'Save score' });
    save.addEventListener('click', () => onSave(Math.min(100, Math.max(0, parseInt(input.value, 10) || 0))));
  }

  destroy() {
    window.clearInterval(this.timer);
    this.el.remove();
  }
}

// Returns an ask function that reports every phase of a Claude call to the panel.
export function makeAsk(panel: ActivityPanel, claudePath: string): AskStep {
  return async (prompt, step) => {
    const t0 = Date.now();
    const secs = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
    let start: StepHandle | undefined;
    let wait: StepHandle | undefined;
    let recv: StepHandle | undefined;

    if (step) {
      step.meta('starting');
    } else {
      panel.step('Build prompt').done(`${fmt(prompt.length)} chars`);
      start = panel.step('Start Claude');
    }
    panel.setStream('');

    const res = await askClaude(prompt, claudePath, {
      signal: panel.signal,
      onPhase: (p) => {
        if (p === 'init') {
          if (start) { start.done(secs()); wait = panel.step('Wait for the first word'); }
          else step?.meta('waiting for the first word');
        } else if (step) {
          step.meta('receiving');
        } else {
          wait?.done(secs());
          recv = panel.step('Receive reply');
        }
      },
      onText: (t) => {
        panel.setStream(t);
        const label = `${fmt(t.length)} chars`;
        if (recv) recv.meta(label);
        else step?.meta(label);
      },
    });

    if (!res.success) { (recv ?? wait ?? start)?.fail(); step?.fail(); }
    else recv?.done(`${fmt(res.text.length)} chars`);
    return res;
  };
}
