'use strict';
/**
 * Codex 에게 구현 작업을 위임한다(파일 편집 권한 있음).
 *   node codex-task.js <프롬프트파일> <작업디렉토리> [로그파일] [--network]
 *
 * cursor-task.js 의 Codex 짝이다. 같은 인자 규약으로, 한 번의 호출로 끝나고 세션을 남기지 않는다.
 *
 * codex-live-chat.js 와 다른 점:
 *   - 대화형이 아니라 프롬프트 파일 하나를 그대로 던지는 단발 실행이다.
 *   - 샌드박스가 read-only 가 아니라 workspace-write 다. 그래야 파일을 고칠 수 있다.
 *   - cwd 가 스크립트 폴더가 아니라 인자로 받은 작업 디렉터리다 (--cd 로도 함께 넘긴다).
 *
 * **에이전트가 대상 디렉터리의 파일을 직접 수정한다. 커밋되지 않은 변경이 있는 저장소에는 쓰지 않는 편이 좋다.**
 */
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const CODEX_MODEL_ID = String(process.env.CODEX_MODEL || '').trim();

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

// API 키가 아니라 ChatGPT 계정 로그인을 쓰도록 강제한다 (codex-live-chat.js 와 같은 규칙).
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

  const version = run(['--version']);
  if (version.error) throw new Error(`Codex CLI를 실행할 수 없습니다: ${version.error.message}`);
  if (version.status !== 0) throw new Error(`Codex CLI 확인 실패: ${String(version.stderr || '').trim()}`);

  const login = run(['login', 'status']);
  const text = `${login.stdout || ''}\n${login.stderr || ''}`.trim();
  if (login.status !== 0 || /not logged in/i.test(text)) {
    throw new Error('Codex CLI에 ChatGPT 계정으로 로그인되어 있지 않습니다. `codex login`을 실행하세요.');
  }
  return String(version.stdout || '').trim();
}

// --json 이벤트 한 줄을 사람이 읽는 진행 로그로. 형식이 바뀌어도 죽지 않게 전부 옵셔널로 읽는다.
function describeEvent(event) {
  const item = event.item || {};
  switch (event.type) {
    case 'thread.started':
      return `[thread] ${event.thread_id}`;
    case 'turn.started':
      return '[turn] 시작';
    case 'item.started':
    case 'item.completed': {
      const done = event.type === 'item.completed';
      if (item.type === 'command_execution') {
        const cmd = String(item.command || '').replace(/\s+/g, ' ').slice(0, 160);
        return done ? `  $ ${cmd} → exit ${item.exit_code ?? '?'}` : `  $ ${cmd}`;
      }
      if (item.type === 'file_change' || item.type === 'patch_apply') {
        const files = (item.changes || item.files || []).map(c => c.path || c).join(', ');
        return `  ✎ ${files || '(파일 변경)'}`;
      }
      if (item.type === 'reasoning' && done) {
        const t = String(item.text || '').replace(/\s+/g, ' ').slice(0, 120);
        return t ? `  … ${t}` : null;
      }
      if (item.type === 'agent_message' && done) return null; // 최종 응답은 따로 출력한다
      return null;
    }
    case 'turn.failed':
      return `[turn] 실패: ${(event.error && event.error.message) || event.message || ''}`;
    case 'error':
      return `[error] ${event.message || (event.error && event.error.message) || ''}`;
    default:
      return null;
  }
}

function runCodex(prompt, cwd, { network = false } = {}) {
  return new Promise((resolve, reject) => {
    const args = [
      'exec',
      '--json',
      '--cd', cwd,
      '--sandbox', 'workspace-write',
      '--skip-git-repo-check',
      '--color', 'never',
    ];
    // workspace-write 샌드박스는 기본적으로 네트워크를 막는다. npm install 이나
    // 외부 API 실측이 필요한 작업에만 --network 로 열어 준다.
    if (network) args.push('-c', 'sandbox_workspace_write.network_access=true');
    if (CODEX_MODEL_ID) args.push('--model', CODEX_MODEL_ID);
    args.push('-'); // 프롬프트는 stdin 으로 (Windows 명령줄 길이 제한을 받지 않는다)

    const invocation = getCodexInvocation();
    const child = spawn(invocation.command, [...invocation.prefixArgs, ...args], {
      cwd, env: createCodexEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });

    const messages = [];
    let threadId = null;
    let failure = null;
    let stderr = '';
    let buffer = '';

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    // JSONL 은 한 줄이 한 이벤트다. 청크 경계가 줄 중간에 떨어질 수 있어 버퍼에 모아 줄 단위로 끊는다.
    child.stdout.on('data', chunk => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let event;
        try { event = JSON.parse(line); } catch { console.log(line); continue; }

        if (event.type === 'thread.started' && event.thread_id) threadId = event.thread_id;
        if (event.type === 'turn.failed' || event.type === 'error') failure = event;
        if (event.type === 'item.completed' && event.item?.type === 'agent_message'
            && typeof event.item.text === 'string') {
          messages.push(event.item.text);
        }
        const line2 = describeEvent(event);
        if (line2) console.log(line2);
      }
    });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE') stderr += `\nstdin: ${error.message}`;
    });
    child.stdin.end(prompt, 'utf8');

    child.on('error', error => reject(new Error(`Codex CLI 실행 실패: ${error.message}`)));
    child.on('close', code => {
      if (code !== 0 || failure) {
        const detail = (failure && ((failure.error && failure.error.message) || failure.message))
          || stderr.trim() || `Codex CLI가 종료 코드 ${code}로 종료됐습니다.`;
        reject(new Error(detail));
        return;
      }
      resolve({ reply: (messages[messages.length - 1] || '').trim(), threadId });
    });
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const network = argv.includes('--network');
  const [promptFile, cwd, logFile] = argv.filter(a => a !== '--network');
  if (!promptFile || !cwd) {
    console.error('사용법: node codex-task.js <프롬프트파일> <작업디렉토리> [로그파일] [--network]');
    process.exit(1);
  }
  if (!fs.existsSync(promptFile)) {
    console.error(`프롬프트 파일이 없습니다: ${promptFile}`);
    process.exit(1);
  }
  if (!fs.existsSync(cwd)) {
    console.error(`작업 디렉터리가 없습니다: ${cwd}`);
    process.exit(1);
  }
  const prompt = fs.readFileSync(promptFile, 'utf8').trim();
  const version = checkCodexCli();
  const model = CODEX_MODEL_ID || 'CLI 기본값';
  console.log(`[codex] ${version} · model=${model} · sandbox=workspace-write`
    + `${network ? '(network)' : ''} · cwd=${cwd}\n`);

  const started = Date.now();
  let out;
  let ok = true;
  try {
    const result = await runCodex(prompt, path.resolve(cwd), { network });
    out = result.reply || '(최종 응답이 비어 있습니다)';
    console.log(`\n[codex] 완료 (${((Date.now() - started) / 1000).toFixed(1)}초) · thread=${result.threadId}\n`);
  } catch (error) {
    ok = false;
    out = `[실패] ${error.message}`;
    console.error(`\n[codex] 실패 (${((Date.now() - started) / 1000).toFixed(1)}초)\n`);
  }
  console.log(out);

  if (logFile) {
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    fs.mkdirSync(path.dirname(path.resolve(logFile)), { recursive: true });
    fs.writeFileSync(logFile,
      `# Codex 위임 작업 결과\n\n- 모델: ${model}\n- 소요: ${secs}초\n- cwd: \`${cwd}\`\n`
      + `- 프롬프트: \`${promptFile}\`\n\n## 지시\n\n${prompt}\n\n## 결과\n\n${out}\n`,
      'utf8');
    console.log(`\n로그: ${logFile}`);
  }
  process.exit(ok ? 0 : 1);
}

main().catch(e => { console.error('오류:', e.message || e); process.exit(1); });
