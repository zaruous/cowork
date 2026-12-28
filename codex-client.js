'use strict';

/**
 * codex-client.js — Codex CLI `app-server` 래퍼
 *
 * 왜 이 구조인가:
 *   `codex exec` 는 한 번 실행에 한 턴만 처리하고 끝난다(턴마다 프로세스 기동 + 설정·MCP 로딩).
 *   `codex app-server` 는 stdio 로 JSON-RPC 를 주고받으며 살아 있는 서버라,
 *   프로세스 하나로 대화 전체를 이어가고 글자 단위 스트리밍과 턴 중단을 지원한다.
 *
 * 메시지는 한 줄에 JSON 하나다("jsonrpc" 필드는 쓰지 않는다).
 *   요청   → {"id":1,"method":"turn/start","params":{...}}      응답 ← {"id":1,"result":{...}}
 *   알림   → {"method":"initialized","params":{}}
 *   서버발 ← {"method":"item/agentMessage/delta","params":{"delta":"..."}}
 *
 * 흐름:
 *   initialize → initialized → thread/start(새 대화) 또는 thread/resume(이어붙이기)
 *   turn/start → item/started · item/agentMessage/delta · item/completed …
 *             → thread/tokenUsage/updated → turn/completed
 *   턴 중단은 프로세스를 죽이지 않고 turn/interrupt 로 한다.
 *
 * 프로토콜 정의는 `codex app-server generate-json-schema --out <dir>` 로 뽑을 수 있다
 * (codex-cli 0.180.0 기준으로 작성). app-server 는 experimental 이라 CLI 를 올린 뒤
 * 동작이 달라지면 이 스키마부터 다시 확인한다.
 *
 * `codex exec` 와 다른 점: `--ignore-user-config` · `--ignore-rules` 에 해당하는 옵션이 없어
 * 사용자 config.toml(MCP 서버 포함)이 그대로 로드된다.
 */

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const { terminateProcessTree, emptyUsage, addUsage, diffUsage } = require('./live-chat-core');

const INIT_TIMEOUT_MS = 120_000;
const INTERRUPT_GRACE_MS = 8000;
const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);

// Windows 에서는 %APPDATA%\npm 에 설치된 Codex 를 Node 로 직접 실행한다
// (codex.cmd 를 spawn 하면 셸을 한 겹 더 타면서 인자 이스케이프가 깨진다).
function getCodexInvocation() {
  if (process.platform === 'win32' && process.env.APPDATA) {
    const scriptPath = path.join(
      process.env.APPDATA, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js',
    );
    if (fs.existsSync(scriptPath)) {
      return { command: process.execPath, prefixArgs: [scriptPath] };
    }
  }
  return { command: 'codex', prefixArgs: [] };
}

// API 키가 아니라 ChatGPT 계정 로그인을 쓰도록 강제한다.
function createCodexEnv() {
  const env = { ...process.env };
  delete env.CODEX_API_KEY;
  delete env.OPENAI_API_KEY;
  return env;
}

function checkCodexCli() {
  const invocation = getCodexInvocation();
  const run = args => spawnSync(invocation.command, [...invocation.prefixArgs, ...args], {
    encoding: 'utf8', env: createCodexEnv(), windowsHide: true,
  });

  const versionCheck = run(['--version']);
  if (versionCheck.error) {
    throw new Error(`Codex CLI를 실행할 수 없습니다: ${versionCheck.error.message}`);
  }
  if (versionCheck.status !== 0) {
    throw new Error(`Codex CLI 확인 실패: ${String(versionCheck.stderr || '').trim()}`);
  }

  const loginCheck = run(['login', 'status']);
  const loginText = `${loginCheck.stdout || ''}\n${loginCheck.stderr || ''}`.trim();
  if (loginCheck.status !== 0 || /not logged in/i.test(loginText)) {
    throw new Error('Codex CLI에 ChatGPT 계정으로 로그인되어 있지 않습니다. `codex login`을 실행하세요.');
  }
  return { version: String(versionCheck.stdout || '').trim(), auth: 'ChatGPT 계정' };
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return emptyUsage();
  return {
    inputTokens: Number(raw.inputTokens) || 0,
    outputTokens: Number(raw.outputTokens) || 0,
    thinkingTokens: Number(raw.reasoningOutputTokens) || 0,
    cacheReadTokens: Number(raw.cachedInputTokens) || 0,
    totalTokens: Number(raw.totalTokens) || 0,
  };
}

/** 도구성 항목을 한 줄로. 형식이 바뀌어도 죽지 않게 전부 옵셔널로 읽는다. */
function describeItem(item, done) {
  if (!item || typeof item !== 'object') return null;
  switch (item.type) {
    case 'commandExecution': {
      const command = String(item.command || '').replace(/\s+/g, ' ').slice(0, 140);
      if (!done) return `· $ ${command}`;
      const code = item.exitCode;
      return code !== null && code !== undefined && code !== 0 ? `× $ ${command} → exit ${code}` : null;
    }
    case 'fileChange': {
      if (!done) return null;
      const files = (Array.isArray(item.changes) ? item.changes : []).map(change => change.path).filter(Boolean);
      return `· ✎ ${files.join(', ').slice(0, 160) || '(파일 변경)'}`;
    }
    case 'mcpToolCall':
      return done ? null : `· mcp ${item.server || ''}${item.tool ? `.${item.tool}` : ''}`;
    case 'webSearch':
      return done ? null : `· 웹 검색 ${String(item.query || '').slice(0, 100)}`;
    default:
      return null;
  }
}

class CodexSession {
  constructor(options = {}) {
    this.cwd = path.resolve(options.cwd || process.cwd());
    this.model = options.model || null;
    this.effort = options.effort || null;
    this.sandbox = options.sandbox || 'read-only';
    this.timeoutSec = Number(options.timeoutSec) > 0 ? Number(options.timeoutSec) : 600;
    this.sessionId = options.sessionId || null; // Codex 의 thread id
    this.onWarning = typeof options.onWarning === 'function' ? options.onWarning : () => {};

    this.child = null;
    this.running = false;
    this.pending = null;
    this.requests = new Map();
    this.nextId = 0;
    this.stdoutBuffer = '';
    this.stderrTail = [];
    this.totalUsage = null;   // 이 프로세스에서 마지막으로 본 스레드 누적 사용량
    this.settling = null;     // 중단한 턴이 실제로 끝나기를 기다리는 Promise
    this.settleDone = null;
    this.modelDirty = false;  // /model 로 바꾼 뒤 아직 turn/start 에 싣지 않았다
    this.effortDirty = false;
    this.effortSent = false;  // 이 프로세스에서 effort 를 한 번이라도 실어 보냈는가
  }

  /** 프로세스를 띄우고 스레드를 열(거나 이어붙일) 때까지 기다린다. */
  async start() {
    if (this.running) return this;

    const invocation = getCodexInvocation();
    const child = spawn(invocation.command, [...invocation.prefixArgs, 'app-server'], {
      cwd: this.cwd,
      env: createCodexEnv(),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.running = true;
    this.stdoutBuffer = '';
    this.stderrTail = [];
    this.totalUsage = null;
    this.settling = null;
    this.settleDone = null;
    this.modelDirty = false;  // 모델은 아래 thread/start · thread/resume 에 실린다
    this.effortDirty = false;
    this.effortSent = false;

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => this._handleStdout(chunk));
    child.stderr.on('data', chunk => this._handleStderr(chunk));
    child.stdin.on('error', error => {
      if (error && error.code !== 'EPIPE') this.onWarning(`codex stdin 오류: ${error.message}`);
    });
    child.on('error', error => this._handleExit(child, `Codex CLI 실행 실패: ${error.message}`));
    child.on('close', code => {
      const detail = this.stderrTail.join('\n').trim();
      this._handleExit(child, detail
        ? `Codex 프로세스가 종료됐습니다(code=${code}):\n${detail}`
        : `Codex 프로세스가 종료됐습니다(code=${code}).`);
    });

    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Codex 기동이 ${INIT_TIMEOUT_MS / 1000}초 안에 끝나지 않았습니다.`)),
        INIT_TIMEOUT_MS,
      );
    });
    try {
      await Promise.race([this._open(), timeout]);
    } catch (error) {
      terminateProcessTree(child);
      this.running = false;
      throw error;
    } finally {
      clearTimeout(timer);
    }
    return this;
  }

  async _open() {
    await this._request('initialize', {
      clientInfo: { name: 'coworks-live-chat', title: 'coworks live chat', version: '1.0.0' },
    });
    this._notify('initialized', {});

    // 승인 요청을 받아 줄 사람이 없으므로 never: 샌드박스가 허용하는 범위에서만 실행한다.
    const params = { cwd: this.cwd, sandbox: this.sandbox, approvalPolicy: 'never' };
    if (this.model) params.model = this.model;

    if (this.sessionId) {
      try {
        const resumed = await this._request('thread/resume', {
          ...params, threadId: this.sessionId, excludeTurns: true,
        });
        this.sessionId = resumed.thread.id;
        return;
      } catch (error) {
        this.onWarning(`이전 세션(${this.sessionId})을 이어붙이지 못해 새 세션으로 시작합니다: ${error.message}`);
        this.sessionId = null;
      }
    }
    const started = await this._request('thread/start', params);
    this.sessionId = started.thread.id;
    this.totalUsage = emptyUsage(); // 새 스레드는 누적치가 0 에서 시작한다
  }

  async restart({ keepConversation = true } = {}) {
    await this.close();
    if (!keepConversation) this.sessionId = null;
    return this.start();
  }

  /** 모델·effort 는 다음 turn/start 에 실어 보내면 그 뒤로 유지된다. 재기동이 필요 없다. */
  async setModel(id) {
    this.model = id;
    this.modelDirty = true;
  }

  async setEffort(level) {
    this.effort = level;
    this.effortDirty = true;
  }

  /** 샌드박스는 스레드를 여는 시점의 설정이라 재기동(thread/resume)으로 반영한다. */
  async setSandbox(mode) {
    this.sandbox = mode;
    await this.restart({ keepConversation: true });
  }

  async send(text, { onDelta = () => {}, onStep = () => {} } = {}) {
    if (!this.running || !this.child) throw new Error('Codex 세션이 실행 중이 아닙니다.');
    if (this.pending) throw new Error('이전 턴이 아직 끝나지 않았습니다.');
    if (this.settling) await this.settling; // 방금 중단한 턴이 닫히기를 기다린다
    if (!this.running) throw new Error('Codex 세션이 실행 중이 아닙니다.');

    const params = { threadId: this.sessionId, input: [{ type: 'text', text: String(text) }] };
    if (this.model && this.modelDirty) params.model = this.model;
    if (this.effortDirty || (this.effort && !this.effortSent)) params.effort = this.effort;

    return new Promise((resolve, reject) => {
      const pending = {
        resolve, reject, onDelta, onStep,
        turnId: null, text: '', lastMessage: '', error: '',
        baseline: this.totalUsage, stepUsage: emptyUsage(), startedAt: Date.now(), timer: null,
      };
      pending.timer = setTimeout(() => {
        if (this.pending !== pending) return;
        this.pending = null;
        this._interrupt(pending);
        reject(new Error(`응답이 ${this.timeoutSec}초 안에 오지 않아 턴을 끊었습니다.`));
      }, this.timeoutSec * 1000);
      this.pending = pending;

      this._request('turn/start', params).then(result => {
        pending.turnId = result && result.turn ? result.turn.id : null;
        this.modelDirty = false;
        this.effortDirty = false;
        this.effortSent = true;
      }, error => {
        if (this.pending !== pending) return;
        this.pending = null;
        clearTimeout(pending.timer);
        reject(error);
      });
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

  /** 진행 중인 턴을 끊는다(Ctrl+C). 프로세스는 살려 두고 turn/interrupt 만 보낸다. */
  kill() {
    const pending = this.pending;
    this.pending = null;
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.reject(new Error('사용자가 턴을 중단했습니다.'));
    this._interrupt(pending);
  }

  // ── 내부 ──────────────────────────────────────────────────────────────────

  /** turn/interrupt 를 보내고, 그 턴의 turn/completed 가 올 때까지를 settling 으로 둔다. */
  _interrupt(pending) {
    const child = this.child;
    if (!this.running || !child) return;
    if (!pending.turnId) {
      // 턴 id 도 못 받은 상태면 깔끔하게 끊을 방법이 없다. 프로세스를 내리고 다음 턴에 이어붙인다.
      terminateProcessTree(child);
      this.running = false;
      return;
    }
    this.settling = new Promise(resolve => {
      const timer = setTimeout(() => {
        // 중단 확인이 안 오면 프로세스를 내린다. 다음 턴에 thread/resume 으로 이어진다.
        terminateProcessTree(child);
        this.running = false;
        finish();
      }, INTERRUPT_GRACE_MS);
      const finish = () => {
        clearTimeout(timer);
        this.settling = null;
        this.settleDone = null;
        resolve();
      };
      this.settleDone = finish;
    });
    this._request('turn/interrupt', { threadId: this.sessionId, turnId: pending.turnId }).catch(() => {});
  }

  _request(method, params) {
    return new Promise((resolve, reject) => {
      if (!this.child) { reject(new Error('Codex 프로세스가 없습니다.')); return; }
      this.nextId += 1;
      const id = this.nextId;
      this.requests.set(id, { resolve, reject, method });
      this._writeLine({ id, method, params });
    });
  }

  _notify(method, params) {
    this._writeLine({ method, params });
  }

  _writeLine(message) {
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`, 'utf8');
    } catch (error) {
      this.onWarning(`codex 로 보내지 못했습니다: ${error.message}`);
    }
  }

  _handleExit(child, message) {
    if (this.child !== child) return; // 이미 교체된(닫은) 프로세스의 뒤늦은 종료
    this.running = false;
    this.child = null;
    for (const request of this.requests.values()) request.reject(new Error(message));
    this.requests.clear();
    if (this.settleDone) this.settleDone();
    const pending = this.pending;
    if (pending) {
      this.pending = null;
      clearTimeout(pending.timer);
      pending.reject(new Error(message));
    }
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
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.onWarning(`codex 출력을 해석할 수 없습니다: ${line.slice(0, 200)}`);
      return;
    }
    if (!message || typeof message !== 'object') return;

    const hasId = message.id !== undefined && message.id !== null;
    if (hasId && !message.method) { this._handleResponse(message); return; }
    if (hasId && message.method) { this._handleServerRequest(message); return; }
    if (message.method) this._handleNotification(message.method, message.params || {});
  }

  _handleResponse(message) {
    const request = this.requests.get(message.id);
    if (!request) return;
    this.requests.delete(message.id);
    if (message.error) {
      const detail = message.error.message || JSON.stringify(message.error);
      request.reject(new Error(`${request.method} 실패: ${detail}`));
      return;
    }
    request.resolve(message.result || {});
  }

  /** 서버가 묻는 것(승인 등). approvalPolicy=never 라 보통 오지 않지만, 오면 거절해 턴이 멈추지 않게 한다. */
  _handleServerRequest(message) {
    const method = String(message.method);
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      this.onWarning(`승인 요청(${method})을 거절했습니다. 필요하면 --sandbox 를 넓혀 다시 실행하세요.`);
      this._writeLine({ id: message.id, result: { decision: 'decline' } });
      return;
    }
    if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
      this._writeLine({ id: message.id, result: { decision: 'denied' } });
      return;
    }
    this._writeLine({ id: message.id, error: { code: -32601, message: `지원하지 않는 요청: ${method}` } });
  }

  _handleNotification(method, params) {
    if (method === 'thread/tokenUsage/updated') {
      const usage = params.tokenUsage || {};
      this.totalUsage = normalizeUsage(usage.total);
      const pending = this.pending;
      if (pending && (!params.turnId || !pending.turnId || params.turnId === pending.turnId)) {
        pending.stepUsage = addUsage(pending.stepUsage, normalizeUsage(usage.last));
      }
      return;
    }

    if (method === 'turn/completed') {
      const turn = params.turn || {};
      const pending = this.pending;
      if (!pending || (pending.turnId && turn.id && turn.id !== pending.turnId)) {
        // 중단해서 이미 놓은 턴이 뒤늦게 닫혔다.
        if (this.settleDone) this.settleDone();
        return;
      }
      this._finishTurn(pending, turn);
      return;
    }

    const pending = this.pending;
    if (!pending) return;
    if (params.turnId && pending.turnId && params.turnId !== pending.turnId) return;

    if (method === 'turn/started') {
      if (params.turn && params.turn.id && !pending.turnId) pending.turnId = params.turn.id;
      return;
    }
    if (method === 'item/agentMessage/delta') {
      const delta = String(params.delta || '');
      if (delta) {
        pending.text += delta;
        pending.onDelta(delta);
      }
      return;
    }
    if (method === 'item/started') {
      const item = params.item || {};
      if (item.type === 'agentMessage') {
        // 도구 호출을 사이에 둔 글 덩어리가 붙지 않게 띄운다.
        if (pending.text && !pending.text.endsWith('\n')) {
          pending.text += '\n\n';
          pending.onDelta('\n\n');
        }
        return;
      }
      const line = describeItem(item, false);
      if (line) pending.onStep(line);
      return;
    }
    if (method === 'item/completed') {
      const item = params.item || {};
      if (item.type === 'agentMessage') {
        if (typeof item.text === 'string' && item.text.trim()) pending.lastMessage = item.text.trim();
        return;
      }
      const line = describeItem(item, true);
      if (line) pending.onStep(line);
      return;
    }
    if (method === 'error') {
      const detail = params.error && params.error.message ? String(params.error.message) : '';
      if (params.willRetry) this.onWarning(`${detail} (재시도 중)`);
      else if (detail) pending.error = detail;
    }
  }

  _finishTurn(pending, turn) {
    this.pending = null;
    clearTimeout(pending.timer);

    const status = String(turn.status || '');
    const ok = status === 'completed';
    // 기준 누적치를 알면 차분이 정확하다. 이어붙인 직후처럼 모르면 모델 호출별 값을 합산한다.
    const usage = pending.baseline && this.totalUsage
      ? diffUsage(this.totalUsage, pending.baseline)
      : pending.stepUsage;
    const error = turn.error && turn.error.message ? String(turn.error.message) : pending.error;

    pending.resolve({
      ok,
      status,
      // 마지막 agentMessage 가 최종 답이다. 없으면 받아 둔 스트림 본문을 쓴다.
      reply: pending.lastMessage || pending.text.trim(),
      error: ok ? '' : (error || status || '원인 미상'),
      usage,
      durationSeconds: (Number(turn.durationMs) || (Date.now() - pending.startedAt)) / 1000,
      sessionId: this.sessionId,
    });
  }
}

module.exports = {
  CodexSession,
  checkCodexCli,
  getCodexInvocation,
  createCodexEnv,
  normalizeUsage,
  SANDBOX_MODES,
};
