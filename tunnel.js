// Cloudflare 빠른 터널(Quick Tunnel)로 이 PC의 서버에 인터넷 주소를 붙여 줌
// - 가입·로그인 불필요, https://무작위이름.trycloudflare.com 주소가 생김
// - 학생 기록은 이 PC에만 저장되고, Cloudflare는 연결만 중계함
// - cloudflared 프로그램이 없으면 Cloudflare 공식 GitHub 배포본을 exe 옆에 내려받음 (Windows)
'use strict';
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const DOWNLOAD_URL = 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe';
// api.trycloudflare.com 은 터널을 만들어 주는 주소일 뿐(오류 메시지에도 나옴) → 제외
const URL_RE = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/i;
// 학교·회사 웹 필터가 trycloudflare.com 을 막으면 나오는 증상
const BLOCKED_RE = /HTTP response to HTTPS client|failed to request quick Tunnel|SEC_E_|certificate signed by unknown authority|connection reset/i;
const BLOCKED_MSG = '이 네트워크(학교 웹 필터 등)에서 trycloudflare.com 접속이 차단되어 인터넷 주소를 만들 수 없어요. 와이파이 모드로 쓰거나, 정보 담당 선생님께 trycloudflare.com 허용을 요청해 주세요.';

function createTunnel({ port, baseDir, onChange = () => {}, log = () => {} }) {
  let enabled = false, child = null, url = null, status = 'off', error = '';
  let retryTimer = null, urlTimer = null, attempt = 0, blocked = false;

  const info = () => ({ enabled, status, url, error });
  function set(s, err = '') { status = s; error = err; onChange(info()); }

  function which(name) {
    return new Promise(r => execFile(process.platform === 'win32' ? 'where' : 'which', [name], { windowsHide: true },
      (e, out) => r(e ? null : (String(out).split(/\r?\n/)[0].trim() || null))));
  }

  async function findBinary() {
    const exeName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
    const local = path.join(baseDir, exeName);
    const candidates = [
      local,
      process.env.CLOUDFLARED_PATH,
      'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
      'C:\\Program Files\\cloudflared\\cloudflared.exe',
    ].filter(Boolean);
    for (const c of candidates) if (fs.existsSync(c)) return c;
    const inPath = await which('cloudflared');
    if (inPath) return inPath;
    if (process.platform !== 'win32') throw new Error('cloudflared가 설치되어 있지 않습니다');
    set('downloading');
    log('  ⬇ 인터넷 접속용 프로그램(cloudflared)을 내려받는 중… (처음 한 번, 약 60MB)');
    const res = await fetch(DOWNLOAD_URL, { redirect: 'follow' });
    if (!res.ok) throw new Error(`cloudflared 다운로드 실패 (HTTP ${res.status})`);
    const buf = Buffer.from(await res.arrayBuffer());
    // Windows 실행파일(MZ 헤더)인지, 크기가 정상인지 확인
    if (buf.length < 5e6 || buf[0] !== 0x4d || buf[1] !== 0x5a) throw new Error('내려받은 cloudflared 파일이 올바르지 않습니다');
    fs.writeFileSync(local + '.part', buf);
    fs.renameSync(local + '.part', local);
    log('  ✔ cloudflared 내려받기 완료');
    return local;
  }

  async function start() {
    clearTimeout(retryTimer);
    if (!enabled || child) return;
    set('starting');
    let bin;
    try { bin = await findBinary(); } catch (e) { return fail(e.message); }
    if (!enabled) return;
    url = null; blocked = false;
    const proc = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://localhost:${port}`], { windowsHide: true });
    child = proc;
    const onData = d => {
      const text = String(d);
      if (BLOCKED_RE.test(text)) blocked = true;
      const m = text.match(URL_RE);
      if (m && !url && proc === child) {
        url = m[0]; attempt = 0; clearTimeout(urlTimer);
        set('on');
        log(`  🌐 인터넷 주소: ${url}`);
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('error', e => { if (proc === child) { child = null; fail(e.message); } });
    proc.on('exit', code => {
      if (proc !== child) return;
      child = null; url = null; clearTimeout(urlTimer);
      if (enabled) fail(blocked ? BLOCKED_MSG : `터널이 종료되었습니다 (코드 ${code})`, blocked);
    });
    // 40초 안에 주소를 못 받으면 다시 시도
    urlTimer = setTimeout(() => { if (proc === child && !url) { proc.kill(); } }, 40000);
  }

  function fail(msg, isBlocked = false) {
    // 같은 오류를 계속 찍지 않도록 처음 한 번(또는 내용이 바뀔 때)만 출력
    if (status !== 'error' || error !== msg) log(`  ⚠ 인터넷 모드: ${msg}
    → 지금은 와이파이 주소로 접속할 수 있습니다. 뒤에서 계속 다시 시도합니다.`);
    set('error', msg);
    if (!enabled) return;
    // 차단된 네트워크면 5분마다, 그 밖의 오류는 5초→최대 1분 간격으로 재시도
    const delay = isBlocked ? 300000 : Math.min(60000, 5000 * 2 ** attempt++);
    retryTimer = setTimeout(start, delay);
  }

  function enable() { if (enabled) return; enabled = true; attempt = 0; start(); }
  function disable() {
    enabled = false; clearTimeout(retryTimer); clearTimeout(urlTimer);
    const c = child; child = null; url = null;
    if (c) c.kill();
    set('off');
  }
  process.on('exit', () => { if (child) child.kill(); });

  return { enable, disable, info };
}

module.exports = { createTunnel };
