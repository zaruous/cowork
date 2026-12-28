'use strict';

/**
 * live-chat-core.js — Claude · Codex 라이브 챗이 함께 쓰는 대화 루프
 *
 * 러너(claude-live-chat.js, codex-live-chat.js)는 "어댑터" 하나만 넘긴다.
 * 인자 파싱 · 세션 상태 · 마크다운 로그 · 슬래시 명령 · Ctrl+C 처리는 여기서 한다.
 * 프로세스와 프로토콜은 각 클라이언트(claude-client.js, codex-client.js)가 맡는다.
 *
 * 어댑터:
 *   name          로그·화면에 쓰는 이름 ('Claude')
 *   key           로그 역할 키 ('claude')
 *   envPrefix     환경변수 접두어 ('CLAUDE' → CLAUDE_MODEL, CLAUDE_CHAT_CWD ...)
 *   envNames      접두어 규칙을 벗어나는 이름 ({ EFFORT: 'CLAUDE_CHAT_EFFORT' }) (선택)
 *   statePath / logPath
 *   defaults()    { model, effort, extra: {러너 전용 옵션 기본값} }
 *   options       { '--flag': { value: true|false, apply(opts, value) } }  러너 전용 옵션
 *   helpOptions / helpNotes / slashHelp   도움말에 덧붙일 줄
 *   validate(opts)                 옵션 검증 (선택)
 *   check()                        CLI 설치·로그인 확인 → { version, ...}
 *   createSession(opts, state, onWarning) → 세션
 *   describe(opts)                 시작 안내에 덧붙일 한 줄 (선택)
 *   wrapPromptFile(body, file)     --prompt-file 본문 가공 (선택)
 *   slash                          { '/cmd': async (ctx, argument) => {} }  러너 전용 명령
 *
 * 세션(클라이언트)이 지켜야 하는 것:
 *   start() · send(text, {onDelta, onStep}) · kill() · close() · restart({keepConversation})
 *   setModel(id) · setEffort(level) · running · pending · sessionId · model · effort
 *   send 결과: { ok, status, reply, error, usage, durationSeconds, sessionId }
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');

const EXIT_COMMANDS = new Set(['/exit', '/quit', '종료']);
const MAX_ATTACHMENT_CHARS = 400_000;
const DEFAULT_TIMEOUT_SEC = 600;

const ANSI = {
  reset: '\x1b[0m',
  gray: '\x1b[90m',
  cyan: '\x1b[36m',
  red: '\x1b[31m',
};

// ── 사용량 ──────────────────────────────────────────────────────────────────

function emptyUsage() {
  return { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheReadTokens: 0, totalTokens: 0 };
}

function addUsage(a, b) {
  const left = a || emptyUsage();
  const right = b || emptyUsage();
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    thinkingTokens: left.thinkingTokens + right.thinkingTokens,
    cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
    totalTokens: left.totalTokens + right.totalTokens,
  };
}

/** 누적치 - 이전 누적치. 음수는 0 으로 자른다. */
function diffUsage(current, previous) {
  const now = current || emptyUsage();
  const before = previous || emptyUsage();
  const clamp = value => (value > 0 ? value : 0);
  return {
    inputTokens: clamp(now.inputTokens - before.inputTokens),
    outputTokens: clamp(now.outputTokens - before.outputTokens),
    thinkingTokens: clamp(now.thinkingTokens - before.thinkingTokens),
    cacheReadTokens: clamp(now.cacheReadTokens - before.cacheReadTokens),
    totalTokens: clamp(now.totalTokens - before.totalTokens),
  };
}

function formatUsage(usage) {
  const u = usage || emptyUsage();
  return `input ${u.inputTokens} / output ${u.outputTokens} (사고 ${u.thinkingTokens})`
    + ` / cache ${u.cacheReadTokens} / total ${u.totalTokens}`;
}

// ── 프로세스 종료 (Windows 는 자식까지 함께) ────────────────────────────────

function terminateProcessTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;

  if (process.platform === 'win32' && child.pid) {
    const { spawn } = require('child_process');
    const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    killer.on('error', () => {
      try { child.kill(); } catch { /* ignore */ }
    });
    return;
  }
  try { child.kill('SIGTERM'); } catch { /* ignore */ }
}

// ── 인자 파싱 ───────────────────────────────────────────────────────────────

/** 환경변수 이름. 기본은 <PREFIX>_<NAME> 이고 어댑터가 envNames 로 바꿀 수 있다. */
function envName(adapter, name) {
  return (adapter.envNames && adapter.envNames[name]) || `${adapter.envPrefix}_${name}`;
}

function parseArgs(adapter, argv) {
  const env = name => String(process.env[envName(adapter, name)] || '').trim();
  // 함수로 받는 이유: .env 를 읽은 뒤에 환경변수를 봐야 한다.
  const defaults = typeof adapter.defaults === 'function' ? adapter.defaults() : (adapter.defaults || {});
  const opts = {
    forceNew: false,
    cwd: env('CHAT_CWD') || path.dirname(adapter.statePath),
    addDirs: [],
    model: env('MODEL') || defaults.model || null,
    effort: env('EFFORT').toLowerCase() || defaults.effort || null,
    timeoutSec: Number(env('TIMEOUT')) > 0 ? Number(env('TIMEOUT')) : DEFAULT_TIMEOUT_SEC,
    prompt: null,
    raw: false,
    stream: true,
    showSteps: true,
    help: false,
    // 명령줄·환경변수로 직접 준 값인지. 아니면 저장된 세션 값을 이어 쓴다.
    explicit: { model: Boolean(env('MODEL')), effort: Boolean(env('EFFORT')) },
    ...defaults.extra,
  };
  const extra = adapter.options || {};

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`${arg} 옵션에 값이 필요합니다.`);
      i += 1;
      return value;
    };
    switch (arg) {
      case '--new':
        opts.forceNew = true;
        break;
      case '--cwd':
        opts.cwd = next();
        break;
      case '--add-dir':
        opts.addDirs.push(path.resolve(next()));
        break;
      case '--model':
        opts.model = next().trim();
        opts.explicit.model = true;
        break;
      case '--effort':
        opts.effort = next().trim().toLowerCase();
        opts.explicit.effort = true;
        break;
      case '--timeout':
        opts.timeoutSec = Number(next());
        break;
      case '--prompt':
        opts.prompt = next();
        break;
      case '--prompt-file': {
        const file = path.resolve(next());
        if (!fs.existsSync(file)) throw new Error(`프롬프트 파일이 없습니다: ${file}`);
        const body = fs.readFileSync(file, 'utf8').trim();
        if (!body) throw new Error('프롬프트 파일이 비어 있습니다.');
        opts.prompt = adapter.wrapPromptFile ? adapter.wrapPromptFile(body, file) : body;
        break;
      }
      case '--raw':
        opts.raw = true;
        break;
      case '--no-stream':
        opts.stream = false;
        break;
      case '--quiet-steps':
        opts.showSteps = false;
        break;
      case '-h':
      case '--help':
        opts.help = true;
        break;
      default: {
        const custom = extra[arg];
        if (!custom) throw new Error(`알 수 없는 옵션: ${arg} (--help 로 사용법 확인)`);
        custom.apply(opts, custom.value ? next() : true);
      }
    }
  }

  opts.cwd = path.resolve(opts.cwd);
  if (!(Number(opts.timeoutSec) > 0)) throw new Error('--timeout 은 양수여야 합니다.');
  if (adapter.validate) adapter.validate(opts);
  return opts;
}

function buildHelp(adapter) {
  const script = path.basename(adapter.runner);
  const lines = [
    '',
    `${script} — ${adapter.name} 라이브 챗`,
    '',
    `사용법: node ${script} [옵션]`,
    '',
    '  --new                  이전 대화를 버리고 새 대화로 시작',
    '  --cwd <path>           에이전트가 파일을 읽고 명령을 실행할 디렉터리 (기본 이 스크립트 폴더)',
    '  --add-dir <path>       접근을 허용할 디렉터리 추가 (반복 가능)',
    `  --model <id>           모델 id (기본 ${envName(adapter, 'MODEL')})`,
    `  --effort <level>       reasoning effort (기본 ${envName(adapter, 'EFFORT')})`,
    ...(adapter.helpOptions || []),
    `  --timeout <sec>        한 턴 제한 시간 (기본 ${DEFAULT_TIMEOUT_SEC}초)`,
    '  --prompt <text>        한 턴만 실행하고 종료 (비대화형)',
    '  --prompt-file <path>   파일 내용을 한 턴으로 보내고 종료 (비대화형)',
    '  --raw                  응답 본문만 stdout 으로 (안내는 stderr) — 파이프용',
    '  --no-stream            스트리밍 끄기 (완료된 응답만 한 번에 출력)',
    '  --quiet-steps          도구 실행 로그 숨기기',
    '  -h, --help             도움말',
    '',
    ...(adapter.helpNotes || []),
    '',
  ];
  return lines.join('\n');
}

function buildSlashHelp(adapter) {
  return [
    '',
    '사용 가능한 명령:',
    '  /new                 대화를 버리고 새 대화 시작',
    '  /exit, /quit, 종료   종료 (다음 실행 시 이어서 대화)',
    '  /model [id]          모델 확인 / 변경 (대화 맥락 유지)',
    '  /effort [level|off]  reasoning effort 확인 / 변경',
    ...(adapter.slashHelp || []),
    '  /file [path]         다음 메시지에 파일 내용 첨부 (인자 없으면 첨부 취소)',
    '  /steps               도구 실행 로그 토글',
    '  /stream              스트리밍 토글',
    '  /info                세션 id · 작업 디렉터리 · 모델 · 턴 수',
    '  /usage               누적 토큰 사용량',
    '  /help                이 목록',
    '',
  ].join('\n');
}

// ── 첨부 ────────────────────────────────────────────────────────────────────

function readAttachment(rawPath) {
  const filePath = path.resolve(rawPath);
  const text = fs.readFileSync(filePath, 'utf8');
  if (text.length > MAX_ATTACHMENT_CHARS) {
    throw new Error(`첨부 파일이 너무 큽니다(${text.length}자). ${MAX_ATTACHMENT_CHARS}자 이하만 붙일 수 있습니다.`);
  }
  return { path: filePath, text };
}

function composeWithAttachments(text, attachments) {
  if (!attachments.length) return text;
  const blocks = attachments.map(item => {
    const ext = path.extname(item.path).replace('.', '') || 'text';
    return `첨부 파일: ${item.path}\n\`\`\`${ext}\n${item.text}\n\`\`\``;
  });
  return `${blocks.join('\n\n')}\n\n${text}`;
}

// ── 메인 ────────────────────────────────────────────────────────────────────

async function runLiveChat(adapter) {
  // .env 의 <PREFIX>_* 를 읽는다. 셸에서 준 환경변수가 우선한다.
  try { require('./load-env').load(); } catch { /* .env 없이도 동작 */ }

  const opts = parseArgs(adapter, process.argv.slice(2));

  // --raw 에서는 stdout 에 모델 응답만 흘려보내고 안내·상태는 stderr 로 보낸다.
  const info = (...args) => {
    const line = `${args.join(' ')}\n`;
    if (opts.raw) process.stderr.write(line);
    else process.stdout.write(line);
  };

  if (opts.help) {
    info(buildHelp(adapter));
    return;
  }

  const { name, key, statePath, logPath } = adapter;
  const tag = `${name} > `;

  // ── 상태 / 로그 ──
  const loadState = () => {
    try {
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (!raw || typeof raw !== 'object') return null;
      return {
        sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : null,
        turnCount: Number.isInteger(raw.turnCount) ? raw.turnCount : 0,
        model: typeof raw.model === 'string' ? raw.model : null,
        effort: typeof raw.effort === 'string' ? raw.effort : null,
        usage: raw.usage && typeof raw.usage === 'object' ? { ...emptyUsage(), ...raw.usage } : emptyUsage(),
      };
    } catch {
      return null;
    }
  };
  const saveState = value => fs.writeFileSync(statePath, JSON.stringify(value, null, 2), 'utf8');
  const appendLog = text => fs.appendFileSync(logPath, text, 'utf8');
  const appendDivider = title => {
    appendLog(`\n---\n\n## ${title} (${new Date().toLocaleString('ko-KR')})\n\n`);
  };
  const appendTurn = (turnNo, role, text) => {
    const label = role === 'user' ? '**나**' : `**${name}**`;
    const time = new Date().toLocaleTimeString('ko-KR');
    const quoted = String(text).split('\n').join('\n> ');
    appendLog(`### 턴 ${turnNo} — ${label} (${time})\n\n> ${quoted}\n\n`);
  };

  const cli = adapter.check();
  const saved = opts.forceNew ? null : loadState();
  const state = saved || { sessionId: null, turnCount: 0, model: null, effort: null, usage: emptyUsage() };

  // 저장된 모델·effort 는 명령줄/환경변수로 직접 주지 않았을 때만 이어 쓴다.
  if (!opts.explicit.model && state.model) opts.model = state.model;
  if (!opts.explicit.effort && state.effort) opts.effort = state.effort;

  const onWarning = text => info(`${ANSI.gray}경고: ${text}${ANSI.reset}`);
  const session = adapter.createSession(opts, state, onWarning);

  if (!fs.existsSync(logPath)) {
    appendLog(`# ${name} 라이브 챗 기록\n\n- 모델: ${opts.model || 'CLI 기본값'}\n`);
  }
  info(`${name} CLI: ${cli.version}`);
  if (cli.auth) info(`인증: ${cli.auth}`);
  info(`작업 디렉터리(에이전트): ${opts.cwd}`);
  info(`모델: ${opts.model || 'CLI 기본값'}${opts.effort ? ` (effort=${opts.effort})` : ''}`
    + `${adapter.describe ? ` · ${adapter.describe(opts)}` : ''}`);
  if (state.sessionId) info(`이전 세션 이어붙이기: ${state.sessionId} (턴 ${state.turnCount}까지 진행됨)`);

  await session.start();
  const resumed = Boolean(state.sessionId) && state.sessionId === session.sessionId;
  state.sessionId = session.sessionId;
  state.model = opts.model;
  state.effort = opts.effort;
  if (!resumed) {
    state.turnCount = 0;
    state.usage = emptyUsage();
  }
  saveState(state);
  appendDivider(resumed
    ? `세션 재개 (sessionId=${session.sessionId}, cwd=${opts.cwd})`
    : `새 세션 시작 (sessionId=${session.sessionId}, cwd=${opts.cwd})`);
  info(`세션 id: ${session.sessionId}`);

  // 프로세스가 죽어 있으면(중단·타임아웃) 같은 세션 id 로 다시 이어붙인다.
  const ensureSession = async () => {
    if (session.running) return;
    info(`${ANSI.gray}세션을 다시 이어붙입니다...${ANSI.reset}`);
    await session.restart({ keepConversation: true });
  };

  // ── 한 턴 실행 ──
  const runTurn = async text => {
    let printed = false;
    const result = await session.send(text, {
      onDelta: chunk => {
        if (!opts.stream) return;
        let piece = chunk;
        if (!printed) {
          // 줄 첫머리(도구 로그 바로 뒤 포함)에서는 덩어리 사이 빈 줄을 찍지 않는다.
          piece = piece.replace(/^\n+/, '');
          if (!piece) return;
          if (!opts.raw) process.stdout.write(`${ANSI.cyan}${tag}${ANSI.reset}`);
          printed = true;
        }
        process.stdout.write(piece);
      },
      onStep: line => {
        if (!opts.showSteps || !line) return;
        if (printed) {
          process.stdout.write('\n');
          printed = false;
        }
        info(`${ANSI.gray}  ${line}${ANSI.reset}`);
      },
    });
    if (opts.stream && printed) process.stdout.write('\n');

    // 응답을 다 받아 놓고도 턴이 오류로 닫히는 경우가 있다. 그때 답변을 버리지 않는다.
    const partial = !result.ok && Boolean(result.reply);
    if (!result.ok && !partial) throw new Error(result.error || result.status || '원인 미상');

    if (!opts.stream) {
      if (opts.raw) process.stdout.write(`${result.reply}\n`);
      else info(`${ANSI.cyan}${tag}${ANSI.reset}${result.reply}`);
    }

    // 이어붙이려던 세션이 없어 클라이언트가 새 세션으로 바꿔 보낸 경우: 턴 수를 새로 센다.
    const newId = result.sessionId || session.sessionId;
    if (state.sessionId && newId && newId !== state.sessionId) {
      state.turnCount = 0;
      state.usage = emptyUsage();
      appendDivider(`새 세션 시작 (sessionId=${newId}, cwd=${opts.cwd})`);
      info(`${ANSI.gray}  새 세션 id: ${newId}${ANSI.reset}`);
    }
    state.turnCount += 1;
    state.sessionId = newId;
    state.usage = addUsage(state.usage, result.usage);
    saveState(state);
    appendTurn(state.turnCount, key, result.reply);
    if (partial) {
      const detail = result.error || result.status;
      appendLog(`_경고: 턴이 ${result.status} 로 끝났지만 응답 본문은 수신됨 — ${detail}_\n\n`);
      info(`${ANSI.red}  경고: 응답은 받았으나 턴이 ${result.status} 로 닫혔습니다: ${detail}${ANSI.reset}`);
    }
    info(`${ANSI.gray}  ${formatUsage(result.usage)} · ${Number(result.durationSeconds || 0).toFixed(1)}s`
      + ` · 누적 턴 ${state.turnCount}${ANSI.reset}`);
    return result;
  };

  // ── 비대화형: 한 턴만 실행하고 종료 ──
  if (opts.prompt !== null) {
    const text = String(opts.prompt).trim();
    if (!text) throw new Error('빈 프롬프트입니다.');
    appendTurn(state.turnCount + 1, 'user', text);
    try {
      await runTurn(text);
    } catch (error) {
      appendTurn(state.turnCount + 1, key, `[오류] ${error.message || error}`);
      throw error;
    } finally {
      await session.close();
    }
    return;
  }

  info('대화를 시작하세요. 종료 /exit, 새 대화 /new, 명령 목록 /help');

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: opts.raw ? '' : '나 > ',
  });
  // 파이프 입력은 마지막 줄을 읽은 시점에 rl 이 닫히는데, 그 뒤 prompt() 를 부르면
  // Node 24 는 ERR_USE_AFTER_CLOSE 를 던진다. 닫힘 여부를 직접 들고 다닌다.
  let rlClosed = false;
  rl.on('close', () => { rlClosed = true; });
  const showPrompt = () => { if (!opts.raw && !rlClosed) rl.prompt(); };

  let attachments = [];
  let interrupted = false;

  rl.on('SIGINT', () => {
    if (session.pending) {
      info('\n턴을 중단했습니다. 다음 입력은 같은 세션으로 이어집니다.');
      session.kill();
      showPrompt();
      return;
    }
    interrupted = true;
    info('\n대화를 종료합니다. 다음 실행 시 이어서 대화할 수 있습니다.');
    rl.close();
  });

  const ctx = { opts, state, session, info, saveState, appendLog };

  const handleSlash = async text => {
    const [command, ...rest] = text.split(/\s+/);
    const argument = rest.join(' ').trim();

    if (command === '/new') {
      await session.restart({ keepConversation: false });
      state.sessionId = session.sessionId;
      state.turnCount = 0;
      state.usage = emptyUsage();
      saveState(state);
      attachments = [];
      appendDivider(`새 세션 시작 (sessionId=${session.sessionId}, cwd=${opts.cwd})`);
      info(`새 대화 시작: ${session.sessionId}`);
      return;
    }
    if (command === '/help') { info(buildSlashHelp(adapter)); return; }

    if (command === '/model') {
      if (!argument) { info(`현재 모델: ${session.model || 'CLI 기본값'}`); return; }
      await session.setModel(argument);
      opts.model = argument;
      state.model = argument;
      saveState(state);
      appendLog(`_모델 변경 → ${argument}_\n\n`);
      info(`모델을 ${argument} 로 변경했습니다. (대화 맥락 유지)`);
      return;
    }

    if (command === '/effort') {
      const value = argument.toLowerCase();
      if (!value) { info(`현재 effort: ${session.effort || '(모델 기본값)'}`); return; }
      const level = value === 'off' ? null : value;
      await session.setEffort(level);
      opts.effort = level;
      state.effort = level;
      saveState(state);
      info(level ? `effort 를 ${level} 로 설정했습니다.` : 'effort 를 모델 기본값으로 되돌렸습니다.');
      return;
    }

    if (command === '/file') {
      if (!argument) {
        attachments = [];
        info('첨부를 취소했습니다.');
        return;
      }
      const item = readAttachment(argument);
      attachments.push(item);
      info(`첨부 예약: ${item.path} (${item.text.length}자) — 다음 메시지에 함께 보냅니다.`);
      return;
    }

    if (command === '/steps') {
      opts.showSteps = !opts.showSteps;
      info(`도구 실행 로그: ${opts.showSteps ? 'ON' : 'OFF'}`);
      return;
    }
    if (command === '/stream') {
      opts.stream = !opts.stream;
      info(`스트리밍: ${opts.stream ? 'ON' : 'OFF'}`);
      return;
    }
    if (command === '/info') {
      info(`세션 id: ${session.sessionId}`);
      info(`작업 디렉터리: ${opts.cwd}`);
      info(`모델: ${session.model || 'CLI 기본값'}${session.effort ? ` (effort=${session.effort})` : ''}`
        + `${adapter.describe ? ` · ${adapter.describe(opts)}` : ''}`);
      info(`턴 수: ${state.turnCount}`);
      info(`프로세스: ${session.running ? '실행 중' : '중단됨(다음 입력 시 재개)'}`);
      return;
    }
    if (command === '/usage') { info(`누적 토큰: ${formatUsage(state.usage)}`); return; }

    const custom = adapter.slash && adapter.slash[command];
    if (custom) { await custom(ctx, argument); return; }
    info(`알 수 없는 명령: ${command} (/help 로 목록 확인)`);
  };

  try {
    showPrompt();
    // for-await 는 파이프 입력이라도 버퍼에 쌓인 줄을 전부 소비한 뒤 끝난다.
    for await (const raw of rl) {
      if (interrupted) break;
      const text = raw.trim();
      if (!text) { showPrompt(); continue; }

      if (EXIT_COMMANDS.has(text)) {
        info('대화를 종료합니다. 다음 실행 시 이어서 대화할 수 있습니다.');
        break;
      }

      if (text.startsWith('/')) {
        try {
          await handleSlash(text);
        } catch (error) {
          info(`${ANSI.red}명령 실패: ${error.message || error}${ANSI.reset}`);
        }
        showPrompt();
        continue;
      }

      const message = composeWithAttachments(text, attachments);
      attachments = [];

      appendTurn(state.turnCount + 1, 'user', message);
      try {
        await ensureSession();
        await runTurn(message);
      } catch (error) {
        const detail = error.message || String(error);
        info(`${ANSI.red}응답 실패: ${detail}${ANSI.reset}`);
        appendTurn(state.turnCount + 1, key, `[오류] ${detail}`);
      }
      showPrompt();
    }
  } finally {
    await session.close();
    rl.close();
  }
}

/** 러너 맨 아래에서 부른다. 실패하면 종료코드 1. */
function main(adapter) {
  runLiveChat(adapter).catch(error => {
    process.stderr.write(`오류: ${error.message || error}\n`);
    process.exit(1);
  });
}

module.exports = {
  main,
  runLiveChat,
  terminateProcessTree,
  emptyUsage,
  addUsage,
  diffUsage,
  formatUsage,
  DEFAULT_TIMEOUT_SEC,
};
