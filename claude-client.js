'use strict';

/**
 * claude-client.js — Claude Code CLI print 모드 래퍼
 *
 * 왜 이 구조인가 (agy-client.js 와 같은 생각):
 *   claude 는 `-p --input-format stream-json --output-format stream-json` 조합에서
 *   stdin 으로 NDJSON 한 줄을 받을 때마다 한 턴을 실행하고, stdin 이 닫힐 때까지
 *   프로세스를 살려 둔다. 즉 프로세스 하나로 대화 전체를 이어갈 수 있다.
 *   - 턴마다 프로세스를 새로 띄우지 않으므로 기동 비용이 1회뿐이다.
 *   - 프롬프트가 argv(`-p "..."`)가 아니라 stdin JSON 이라 Windows 명령줄 길이 제한을 받지 않는다.
 *   - `--include-partial-messages` 로 글자 단위 스트리밍을 받는다.
 *
 * 입력 한 줄:
 *   {"type":"user","message":{"role":"user","content":"텍스트"}}
 *
 * 출력 이벤트 (필요한 것만):
 *   {"type":"system","subtype":"init","session_id":...,"tools":[...],"permissionMode":...}
 *       — 프로세스 기동 때가 아니라 "턴마다" 첫 입력을 받은 뒤에 온다.
 *   {"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"..."}}}
 *   {"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","input":{...}}]}}
 *   {"type":"result","subtype":"success","is_error":false,"result":"...","usage":{...},"duration_ms":...}
 *
 * 세션 id: 새 대화는 러너가 UUID 를 만들어 `--session-id` 로 넘기므로 첫 턴 전에도 id 를 안다.
 *          이어붙일 때는 `--resume <id>`.
 *
 * 주의: result.usage 는 "그 턴" 의 값이다(누적치는 modelUsage · total_cost_usd).
 */

const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const path = require('path');

const { terminateProcessTree, emptyUsage } = require('./live-chat-core');

const HINT_KEYS = ['file_path', 'command', 'pattern', 'path', 'url', 'query', 'description', 'notebook_path'];

function resolveClaudeCommand() {
  const fromEnv = String(process.env.CLAUDE_BIN || '').trim();
  return fromEnv ? path.resolve(fromEnv) : 'claude';
}

function checkClaudeCli() {
  const command = resolveClaudeCommand();
  const versionCheck = spawnSync(command, ['--version'], { encoding: 'utf8', windowsHide: true });
  if (versionCheck.error) {
    throw new Error(`Claude CLI를 실행할 수 없습니다(${command}): ${versionCheck.error.message}`);
  }
  if (versionCheck.status !== 0) {
    throw new Error(`Claude CLI 확인 실패: ${String(versionCheck.stderr || '').trim()}`);
  }

  const authCheck = spawnSync(command, ['auth', 'status'], { encoding: 'utf8', windowsHide: true });
  if (authCheck.error || authCheck.status !== 0) {
    const detail = authCheck.error?.message || String(authCheck.stderr || '').trim();
    throw new Error(`Claude CLI 로그인 확인 실패: ${detail}`);
  }
  let auth;
  try {
    auth = JSON.parse(authCheck.stdout);
  } catch {
    throw new Error('Claude CLI 로그인 상태를 해석할 수 없습니다.');
  }
  if (!auth.loggedIn) {
    throw new Error('Claude CLI에 로그인되어 있지 않습니다. `claude auth login`을 실행하세요.');
  }
  return { command, version: String(versionCheck.stdout || '').trim() };
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return emptyUsage();
  const input = (Number(raw.input_tokens) || 0) + (Number(raw.cache_creation_input_tokens) || 0);
  const output = Number(raw.output_tokens) || 0;
  const cacheRead = Number(raw.cache_read_input_tokens) || 0;
  return {
    inputTokens: input,
    outputTokens: output,
    thinkingTokens: Number(raw.output_tokens_details && raw.output_tokens_details.thinking_tokens) || 0,
    cacheReadTokens: cacheRead,
    totalTokens: input + output + cacheRead,
  };
}

function describeToolUse(block) {
  const input = block.input && typeof block.input === 'object' ? block.input : {};
  const key = HINT_KEYS.find(candidate => typeof input[candidate] === 'string' && input[candidate]);
  const hint = key ? ` ${String(input[key]).replace(/\s+/g, ' ').slice(0, 120)}` : '';
  return `· ${block.name || '(tool)'}${hint}`;
}

class ClaudeSession {
  constructor(options = {}) {
    this.command = options.command || resolveClaudeCommand();
    this.cwd = path.resolve(options.cwd || process.cwd());
    this.model = options.model || null;
    this.effort = options.effort || null;
    this.permissionMode = options.permissionMode || 'dontAsk';
    this.addDirs = Array.isArray(options.addDirs) ? options.addDirs.slice() : [];
    this.timeoutSec = Number(options.timeoutSec) > 0 ? Number(options.timeoutSec) : 600;
    this.onWarning = typeof options.onWarning === 'function' ? options.onWarning : () => {};

    // established: 서버(로컬 기록)에 이 세션이 실제로 있다고 확인된 상태. 그래야 --resume 이 된다.
    this.sessionId = options.sessionId || null;
    this.established = Boolean(options.sessionId);
    this.sessionMissing = false;

    this.child = null;
    this.running = false;
    this.tools = [];
    this.pending = null;
    this.stdoutBuffer = '';
    this.stderrTail = [];
  }

  buildArgs() {
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-mode', this.permissionMode,
      '--safe-mode',
    ];
    if (this.model) args.push('--model', this.model);
    if (this.effort) args.push('--effort', this.effort);
    const dirs = [this.cwd, ...this.addDirs].filter((dir, index, all) => all.indexOf(dir) === index);
    for (const dir of dirs) args.push('--add-dir', dir);
    if (this.established) args.push('--resume', this.sessionId);
    else args.push('--session-id', this.sessionId);
    return args;
  }

  /** 프로세스를 띄운다. init 이벤트는 첫 입력 뒤에 오므로 기다리지 않는다. */
  async start() {
    if (this.running) return this;

    if (this.sessionMissing) {
      this.onWarning(`이전 세션(${this.sessionId})을 찾지 못해 새 세션으로 시작합니다.`);
      this.sessionMissing = false;
      this.established = false;
    }
    // 한 번도 턴을 끝내지 못한 id 는 다시 쓰지 않는다(이미 쓰인 id 라고 거부될 수 있다).
    if (!this.established) this.sessionId = crypto.randomUUID();

    const child = spawn(this.command, this.buildArgs(), {
      cwd: this.cwd,
      env: process.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.running = true;
    this.stdoutBuffer = '';
    this.stderrTail = [];

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => this._handleStdout(chunk));
    child.stderr.on('data', chunk => this._handleStderr(chunk));
    child.stdin.on('error', error => {
      if (error && error.code !== 'EPIPE') this.onWarning(`claude stdin 오류: ${error.message}`);
    });
    child.on('error', error => this._handleExit(child, `Claude CLI 실행 실패: ${error.message}`));
    child.on('close', code => {
      const detail = this.stderrTail.join('\n').trim();
      this._handleExit(child, detail
        ? `Claude 프로세스가 종료됐습니다(code=${code}):\n${detail}`
        : `Claude 프로세스가 종료됐습니다(code=${code}).`);
    });
    return this;
  }

  async restart({ keepConversation = true } = {}) {
    await this.close();
    if (!keepConversation) {
      this.established = false;
      this.sessionMissing = false;
    }
    return this.start();
  }

  /** 모델·effort 는 프로세스 인자라 재기동으로 반영한다(세션은 --resume 으로 유지). */
  async setModel(id) {
    this.model = id;
    await this.restart({ keepConversation: true });
  }

  async setEffort(level) {
    this.effort = level;
    await this.restart({ keepConversation: true });
  }

  async setPermissionMode(mode) {
    this.permissionMode = mode;
    await this.restart({ keepConversation: true });
  }

  send(text, { onDelta = () => {}, onStep = () => {} } = {}) {
    return new Promise((resolve, reject) => {
      if (!this.running || !this.child) {
        reject(new Error('Claude 세션이 실행 중이 아닙니다.'));
        return;
      }
      if (this.pending) {
        reject(new Error('이전 턴이 아직 끝나지 않았습니다.'));
        return;
      }

      const pending = {
        resolve, reject, onDelta, onStep,
        message: String(text), text: '', retried: false, timer: null,
      };
      pending.timer = setTimeout(() => {
        if (this.pending !== pending) return;
        this.pending = null;
        terminateProcessTree(this.child);
        this.running = false;
        reject(new Error(`응답이 ${this.timeoutSec}초 안에 오지 않아 턴을 끊었습니다.`));
      }, this.timeoutSec * 1000);

      this.pending = pending;
      this._write(pending);
    });
  }

  async close({ graceMs = 5000 } = {}) {
    const child = this.child;
    this.running = false;
    this.child = null;
    if (!child) return;

    try { child.stdin.end(); } catch { /* ignore */ }
    await new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
      const timer = setTimeout(() => { terminateProcessTree(child); resolve(); }, graceMs);
      child.once('close', () => { clearTimeout(timer); resolve(); });
    });
  }

  /** 진행 중인 턴을 강제로 끊는다(Ctrl+C). 다음 턴은 restart 후 같은 세션으로 이어진다. */
  kill() {
    const pending = this.pending;
    this.pending = null;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error('사용자가 턴을 중단했습니다.'));
    }
    terminateProcessTree(this.child);
    this.running = false;
  }

  // ── 내부 ──────────────────────────────────────────────────────────────────

  _write(pending) {
    const payload = { type: 'user', message: { role: 'user', content: pending.message } };
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
    } catch (error) {
      if (this.pending === pending) this.pending = null;
      clearTimeout(pending.timer);
      pending.reject(new Error(`Claude 로 입력을 보내지 못했습니다: ${error.message}`));
    }
  }

  _handleExit(child, message) {
    if (this.child !== child) return; // 이미 교체된(닫은) 프로세스의 뒤늦은 종료
    this.running = false;
    this.child = null;
    if (/no conversation found/i.test(message)) this.sessionMissing = true;

    const pending = this.pending;
    if (!pending) return;

    // 이어붙이려던 세션이 없으면 새 세션으로 한 번만 다시 보낸다.
    if (this.sessionMissing && !pending.retried) {
      pending.retried = true;
      this.start().then(() => this._write(pending), error => {
        if (this.pending === pending) this.pending = null;
        clearTimeout(pending.timer);
        pending.reject(error);
      });
      return;
    }
    this.pending = null;
    clearTimeout(pending.timer);
    pending.reject(new Error(message));
  }

  _handleStdout(chunk) {
    this.stdoutBuffer += chunk;
    let index = this.stdoutBuffer.indexOf('\n');
    while (index >= 0) {
      const line = this.stdoutBuffer.slice(0, index).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1);
      if (line) this._handleLine(line);
      index = this.stdoutBuffer.indexOf('\n');
    }
  }

  _handleStderr(chunk) {
    for (const line of String(chunk).split(/\r?\n/)) {
      const text = line.trim();
      if (!text) continue;
      this.stderrTail.push(text);
      if (this.stderrTail.length > 20) this.stderrTail.shift();
    }
  }

  _handleLine(line) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      this.onWarning(`claude 출력을 해석할 수 없습니다: ${line.slice(0, 200)}`);
      return;
    }
    if (!event || typeof event !== 'object') return;

    if (event.type === 'system' && event.subtype === 'init') {
      if (event.session_id) this.sessionId = event.session_id;
      if (Array.isArray(event.tools)) this.tools = event.tools;
      if (event.permissionMode) this.permissionMode = event.permissionMode;
      return;
    }
    if (event.type === 'result') { this._handleResult(event); return; }

    const pending = this.pending;
    // 하위 에이전트(parent_tool_use_id 있음)의 출력은 화면에 섞지 않는다.
    if (!pending || event.parent_tool_use_id) return;

    if (event.type === 'stream_event') {
      const inner = event.event || {};
      if (inner.type === 'content_block_start' && inner.content_block && inner.content_block.type === 'text') {
        // 도구 호출을 사이에 둔 글 덩어리가 붙지 않게 띄운다.
        if (pending.text && !pending.text.endsWith('\n')) {
          pending.text += '\n\n';
          pending.onDelta('\n\n');
        }
        return;
      }
      if (inner.type === 'content_block_delta' && inner.delta && inner.delta.type === 'text_delta') {
        const delta = String(inner.delta.text || '');
        if (delta) {
          pending.text += delta;
          pending.onDelta(delta);
        }
      }
      return;
    }

    if (event.type === 'assistant') {
      const content = event.message && Array.isArray(event.message.content) ? event.message.content : [];
      for (const block of content) {
        if (block && block.type === 'tool_use') pending.onStep(describeToolUse(block));
      }
    }
  }

  _handleResult(event) {
    const ok = !event.is_error && event.subtype === 'success';
    const finalText = typeof event.result === 'string' ? event.result.trim() : '';
    const errors = Array.isArray(event.errors) ? event.errors.join('\n') : '';
    const pending = this.pending;

    // 이어붙이려던 세션이 없으면 claude 는 오류 result 를 내고 끝난다.
    // 새 세션으로 한 번만 다시 보낸다.
    if (!ok && /no conversation found/i.test(`${errors}\n${finalText}`)) {
      this.sessionMissing = true;
      if (pending && !pending.retried) {
        pending.retried = true;
        this.close().then(() => this.start()).then(() => this._write(pending), error => {
          if (this.pending === pending) this.pending = null;
          clearTimeout(pending.timer);
          pending.reject(error);
        });
        return;
      }
    } else {
      if (event.session_id) this.sessionId = event.session_id;
      this.established = true;
    }

    if (!pending) return;
    this.pending = null;
    clearTimeout(pending.timer);

    pending.resolve({
      ok,
      status: String(event.subtype || ''),
      // 오류 턴의 result 는 오류 문구라 응답으로 쓰지 않는다. 그때는 받아 둔 본문을 쓴다.
      reply: ok ? (finalText || pending.text.trim()) : pending.text.trim(),
      error: ok ? '' : (errors || finalText || String(event.subtype || '')),
      usage: normalizeUsage(event.usage),
      durationSeconds: (Number(event.duration_ms) || 0) / 1000,
      sessionId: this.sessionId,
      costUsd: Number(event.total_cost_usd) || 0,
    });
  }
}

module.exports = {
  ClaudeSession,
  checkClaudeCli,
  resolveClaudeCommand,
  normalizeUsage,
};
