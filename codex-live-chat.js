'use strict';

/**
 * codex-live-chat.js — Codex CLI 라이브 챗
 *
 * `codex app-server` 를 한 번 띄워 두고 JSON-RPC 로 턴을 계속 보낸다(codex-client.js 참고).
 * 프로세스가 죽거나 샌드박스를 바꿀 때만 thread/resume 으로 다시 이어붙인다.
 * 대화 루프·옵션·로그는 live-chat-core.js 가 맡는다.
 *
 * 세션 상태는 .codex-session.json, 대화 로그는 codex-live-chat.md (둘 다 이 스크립트 폴더).
 * 인증은 ChatGPT 계정 로그인만 쓴다(CODEX_API_KEY · OPENAI_API_KEY 는 실행 환경에서 제거).
 *
 * 사용법:
 *   node codex-live-chat.js
 *   node codex-live-chat.js --new --cwd D:\git\my-repo
 *   node codex-live-chat.js --raw --prompt "질문" > answer.md
 *   node codex-live-chat.js --cwd D:\git\my-repo --prompt-file prompts/task.md --sandbox workspace-write
 */

const path = require('path');
const { main } = require('./live-chat-core');
const { CodexSession, checkCodexCli, SANDBOX_MODES } = require('./codex-client');

function assertSandbox(mode) {
  if (!SANDBOX_MODES.has(mode)) {
    throw new Error(`sandbox 는 ${[...SANDBOX_MODES].join(' | ')} 중 하나여야 합니다.`);
  }
}

main({
  name: 'Codex',
  key: 'codex',
  envPrefix: 'CODEX',
  runner: __filename,
  statePath: path.join(__dirname, '.codex-session.json'),
  logPath: path.join(__dirname, 'codex-live-chat.md'),

  defaults: () => ({
    extra: {
      // 기본은 읽기 전용. 파일을 고치게 하려면 workspace-write.
      sandbox: String(process.env.CODEX_SANDBOX || 'read-only').trim(),
    },
  }),

  options: {
    '--sandbox': { value: true, apply: (opts, value) => { opts.sandbox = value.trim(); } },
  },
  helpOptions: [
    '  --sandbox <mode>       read-only | workspace-write | danger-full-access',
    '                         (기본 CODEX_SANDBOX, 없으면 read-only)',
  ],
  helpNotes: [
    '환경변수: CODEX_MODEL, CODEX_EFFORT, CODEX_CHAT_CWD, CODEX_SANDBOX, CODEX_TIMEOUT(초)',
    '',
    '권한 안내: 승인 요청은 받지 않는다(approvalPolicy=never). 샌드박스가 허용하는 범위에서만',
    '          실행되므로, 파일 수정이 필요하면 --sandbox workspace-write.',
    '          --add-dir 는 Codex 에서는 쓰이지 않는다(작업 범위는 --cwd 와 --sandbox 로 정한다).',
  ],
  slashHelp: [
    '  /sandbox [mode]      샌드박스 확인 / 변경 (프로세스 재기동, 대화 맥락 유지)',
  ],

  validate: opts => assertSandbox(opts.sandbox),
  check: () => checkCodexCli(),
  describe: opts => `sandbox ${opts.sandbox}`,

  createSession: (opts, state, onWarning) => new CodexSession({
    cwd: opts.cwd,
    model: opts.model,
    effort: opts.effort,
    sandbox: opts.sandbox,
    timeoutSec: opts.timeoutSec,
    sessionId: state.sessionId,
    onWarning,
  }),

  slash: {
    '/sandbox': async (ctx, argument) => {
      if (!argument) {
        ctx.info(`현재 sandbox: ${ctx.session.sandbox}`);
        return;
      }
      assertSandbox(argument);
      await ctx.session.setSandbox(argument);
      ctx.opts.sandbox = argument;
      ctx.info(`sandbox 를 ${argument} 로 변경했습니다. (대화 맥락 유지)`);
    },
  },
});
