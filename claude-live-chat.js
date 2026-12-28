'use strict';

/**
 * claude-live-chat.js — Claude Code CLI 라이브 챗
 *
 * 프로세스 하나를 띄워 두고 stdin NDJSON 으로 턴을 계속 보낸다(claude-client.js 참고).
 * 프로세스가 죽거나 모델·effort·권한 모드를 바꿀 때만 `--resume <id>` 로 다시 이어붙인다.
 * 대화 루프·옵션·로그는 live-chat-core.js 가 맡는다.
 *
 * 세션 상태는 .claude-session.json, 대화 로그는 claude-live-chat.md (둘 다 이 스크립트 폴더).
 *
 * 사용법:
 *   node claude-live-chat.js
 *   node claude-live-chat.js --new --cwd D:\git\my-repo
 *   node claude-live-chat.js --raw --prompt "질문" > answer.md
 *   node claude-live-chat.js --cwd D:\git\my-repo --prompt-file prompts/task.md --permission-mode acceptEdits
 */

const path = require('path');
const { main } = require('./live-chat-core');
const { ClaudeSession, checkClaudeCli } = require('./claude-client');

const PERMISSION_MODES = new Set(['default', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions']);

function assertPermissionMode(mode) {
  if (!PERMISSION_MODES.has(mode)) {
    throw new Error(`permission mode 는 ${[...PERMISSION_MODES].join(' | ')} 중 하나여야 합니다.`);
  }
}

main({
  name: 'Claude',
  key: 'claude',
  envPrefix: 'CLAUDE',
  // CLAUDE_EFFORT 는 Claude Code 가 자식 프로세스에 직접 넣는 변수라 겹치지 않게 다른 이름을 쓴다.
  envNames: { EFFORT: 'CLAUDE_CHAT_EFFORT' },
  runner: __filename,
  statePath: path.join(__dirname, '.claude-session.json'),
  logPath: path.join(__dirname, 'claude-live-chat.md'),

  defaults: () => ({
    model: 'sonnet',
    extra: {
      // dontAsk 는 Edit/Write 를 자동 거부하는 경우가 많다. 구현 위임에는 acceptEdits 를 쓴다.
      permissionMode: String(process.env.CLAUDE_PERMISSION_MODE || 'dontAsk').trim(),
    },
  }),

  options: {
    '--permission-mode': { value: true, apply: (opts, value) => { opts.permissionMode = value.trim(); } },
  },
  helpOptions: [
    '  --permission-mode <mode>  default | acceptEdits | plan | dontAsk | bypassPermissions',
    '                         (기본 CLAUDE_PERMISSION_MODE, 없으면 dontAsk)',
  ],
  helpNotes: [
    '환경변수: CLAUDE_BIN(claude 실행 파일 경로), CLAUDE_MODEL, CLAUDE_CHAT_EFFORT,',
    '          CLAUDE_CHAT_CWD, CLAUDE_PERMISSION_MODE, CLAUDE_TIMEOUT(초)',
    '',
    '권한 안내: dontAsk 에서는 승인이 필요한 도구(Edit/Write/Bash 등)가 거부된다.',
    '          파일을 고치게 하려면 --permission-mode acceptEdits.',
  ],
  slashHelp: [
    '  /mode [permission mode]  권한 모드 확인 / 변경 (프로세스 재기동, 대화 맥락 유지)',
  ],

  validate: opts => assertPermissionMode(opts.permissionMode),
  check: () => checkClaudeCli(),
  describe: opts => `권한 모드 ${opts.permissionMode}`,

  createSession: (opts, state, onWarning) => new ClaudeSession({
    cwd: opts.cwd,
    model: opts.model,
    effort: opts.effort,
    permissionMode: opts.permissionMode,
    addDirs: opts.addDirs,
    timeoutSec: opts.timeoutSec,
    sessionId: state.sessionId,
    onWarning,
  }),

  // 구현 위임용 머리말. 예전 러너가 --prompt-file 에 붙이던 지시를 그대로 유지한다.
  // (본문은 이제 argv 가 아니라 stdin 으로 가므로 파일을 다시 읽게 할 필요가 없다.)
  wrapPromptFile: (body, file) => '다음 지시대로 현재 작업 디렉터리에서 작업을 완료하라.\n'
    + '커밋하지 마라. 끝나면 변경 요약과 테스트 결과를 보고하라.\n'
    + `(지시 파일: ${file})\n\n----\n\n${body}`,

  slash: {
    '/mode': async (ctx, argument) => {
      if (!argument) {
        ctx.info(`현재 권한 모드: ${ctx.session.permissionMode}`);
        return;
      }
      assertPermissionMode(argument);
      await ctx.session.setPermissionMode(argument);
      ctx.opts.permissionMode = argument;
      ctx.info(`권한 모드를 ${argument} 로 변경했습니다. (대화 맥락 유지)`);
    },
  },
});
