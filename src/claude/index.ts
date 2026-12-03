export type ClaudeErrorKind = 'timeout' | 'exit' | 'spawn' | 'cancelled';

export interface ClaudeResult {
  text: string;
  success: boolean;
  error?: ClaudeErrorKind;
  detail?: string;
  ms: number;
}

export type ClaudePhase = 'init' | 'first-token';

export interface AskOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  onText?: (fullText: string) => void;
  onPhase?: (phase: ClaudePhase) => void;
}

export const MODELS = [
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5 (fastest, cheapest)' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5 (balanced)' },
  { id: 'claude-opus-5-5', label: 'Opus 5.5 (most capable)' },
];

export const EFFORTS = [
  { id: 'low', label: 'Low (default)' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'xhigh', label: 'Extra high' },
  { id: 'max', label: 'Max' },
];

export interface ClaudeConfig {
  model: string;
  effort: string;
}

// Shared by every call; the plugin updates it whenever the settings change. Defaults are the cheapest options.
export const claudeConfig: ClaudeConfig = { model: 'claude-haiku-5-5', effort: 'low' };

export function setClaudeConfig(c: Partial<ClaudeConfig>) {
  if (c.model && MODELS.some(m => m.id === c.model)) claudeConfig.model = c.model;
  if (c.effort && EFFORTS.some(e => e.id === c.effort)) claudeConfig.effort = c.effort;
}

const SYSTEM_PROMPT = 'You are a precise, concise study assistant. Never use tools. Follow the requested output format exactly.';

// No tools and a neutral working directory keep each call small (about 650 tokens of overhead instead of 27k).
const buildArgs = (): string[] => [
  '--print', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
  '--model', claudeConfig.model, '--effort', claudeConfig.effort,
  '--tools', '', '--no-session-persistence', '--system-prompt', SYSTEM_PROMPT,
];

async function runClaudeOnce(prompt: string, claudePath: string, opts: AskOptions): Promise<ClaudeResult> {
  const started = Date.now();
  const fail = (error: ClaudeErrorKind, detail = '', text = ''): ClaudeResult =>
    ({ text, success: false, error, detail, ms: Date.now() - started });

  let spawn: typeof import('child_process').spawn;
  let tmpdir: string;
  try {
    spawn = (require('child_process') as typeof import('child_process')).spawn;
    tmpdir = (require('os') as typeof import('os')).tmpdir();
  } catch {
    return fail('spawn', 'child_process is not available on this platform');
  }
  if (opts.signal?.aborted) return fail('cancelled');

  return new Promise<ClaudeResult>((resolve) => {
    let settled = false;
    let lineBuf = '';
    let streamed = '';
    let finalText: string | null = null;
    let resultIsError = false;
    let gotInit = false;
    let gotToken = false;
    let nonJson = '';
    let stderr = '';

    const win = process.platform === 'win32';
    const cliArgs = buildArgs();
    const child = spawn(win ? 'cmd.exe' : claudePath, win ? ['/c', claudePath, ...cliArgs] : cliArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      env: process.env,
      cwd: tmpdir,
    });

    const killChild = () => {
      try {
        if (win && child.pid) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F']);
        else child.kill();
      } catch { /* already gone */ }
    };

    const finish = (r: ClaudeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(r);
    };

    const onAbort = () => { killChild(); finish(fail('cancelled', '', streamed)); };
    opts.signal?.addEventListener('abort', onAbort);

    const timer = setTimeout(() => {
      killChild();
      finish(fail('timeout', '', streamed));
    }, opts.timeoutMs ?? 180000);

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let obj: any;
      try { obj = JSON.parse(trimmed); } catch { nonJson += trimmed + '\n'; return; }

      if (obj.type === 'system' && obj.subtype === 'init' && !gotInit) {
        gotInit = true;
        opts.onPhase?.('init');
      } else if (obj.type === 'stream_event' && obj.event?.type === 'content_block_delta' && obj.event.delta?.type === 'text_delta') {
        if (!gotToken) { gotToken = true; opts.onPhase?.('first-token'); }
        streamed += obj.event.delta.text;
        opts.onText?.(streamed);
      } else if (obj.type === 'result') {
        finalText = typeof obj.result === 'string' ? obj.result : null;
        resultIsError = obj.is_error === true;
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      lineBuf += chunk.toString('utf8');
      let nl: number;
      while ((nl = lineBuf.indexOf('\n')) >= 0) {
        handleLine(lineBuf.slice(0, nl));
        lineBuf = lineBuf.slice(nl + 1);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });

    child.on('close', (code: number | null) => {
      if (lineBuf) handleLine(lineBuf);
      const text = (finalText ?? streamed).trim();
      // The CLI's own result event is authoritative: Windows can report a nonzero exit code after a
      // finished reply (for example "The batch file cannot be found" if claude.cmd changed on disk).
      if (!resultIsError && text && (code === 0 || finalText !== null)) {
        finish({ text, success: true, ms: Date.now() - started });
      } else {
        const detail = (resultIsError ? text : '') || nonJson.trim() || stderr.trim() || text || `claude exited with code ${code}`;
        finish(fail('exit', detail, streamed));
      }
    });

    child.on('error', (err: Error) => finish(fail('spawn', err.message)));

    child.stdin?.on('error', () => { /* process died before reading the prompt; close handler reports it */ });
    child.stdin?.write(prompt, 'utf8');
    child.stdin?.end();
  });
}

// Claude Code updates itself through npm, which briefly deletes and recreates the claude command. A call made in
// that window fails before Claude even starts, so retry a couple of times instead of reporting an error.
const COMMAND_MISSING = /is not recognized as an internal or external command|batch file cannot be found|ENOENT|No such file or directory/i;
const RETRY_DELAY_MS = 2500;
const MAX_ATTEMPTS = 3;

export async function askClaude(prompt: string, claudePath = 'claude', opts: AskOptions = {}): Promise<ClaudeResult> {
  let result = await runClaudeOnce(prompt, claudePath, opts);
  for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
    const neverStarted = !result.success && result.error !== 'cancelled' && result.error !== 'timeout'
      && !result.text && COMMAND_MISSING.test(result.detail ?? '');
    if (!neverStarted) break;
    await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
    if (opts.signal?.aborted) return { ...result, error: 'cancelled' };
    result = await runClaudeOnce(prompt, claudePath, opts);
  }
  return result;
}

export async function checkClaudeAvailable(claudePath: string): Promise<boolean> {
  const result = await askClaude('Reply with the single word: ok', claudePath, { timeoutMs: 30000 });
  return result.success;
}
