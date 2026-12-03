// 스마트 만보기 서버
// - HTTPS(휴대폰용, 센서 API는 보안 연결 필요) + HTTP(PC 대시보드용) 동시 제공
// - WebSocket으로 참가자 걸음 수를 실시간 수집/중계
// - 대시보드에 접속용 QR코드 표시
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');
const selfsigned = require('selfsigned');
const crypto = require('crypto');
const { exec } = require('child_process');

// 실행파일(.exe)로 실행 중인지: 이때는 화면 파일을 exe 안에서 읽고, 기록·인증서는 exe 옆 폴더에 저장
let sea = null;
try { sea = require('node:sea'); } catch { /* 구버전 Node */ }
const IS_EXE = !!(sea && sea.isSea());
const BASE_DIR = IS_EXE ? path.dirname(process.execPath) : __dirname;

const HTTP_PORT = Number(process.env.HTTP_PORT || 3000);
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 3443);
// 터널(ngrok, cloudflared 등)을 쓸 때 QR에 넣을 주소. 예: PUBLIC_URL=https://xxxx.trycloudflare.com
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const PUBLIC_DIR = path.join(__dirname, 'public');
const CERT_DIR = path.join(BASE_DIR, 'cert');
const DATA_FILE = path.join(BASE_DIR, 'data.json');
const ASSETS = ['dashboard.html', 'walk.html'];

function readPublic(file, cb) {
  if (IS_EXE) {
    if (!ASSETS.includes(file)) return cb(new Error('not found'));
    try { return cb(null, Buffer.from(sea.getAsset(file))); } catch (e) { return cb(e); }
  }
  const full = path.normalize(path.join(PUBLIC_DIR, file));
  if (!full.startsWith(PUBLIC_DIR)) return cb(new Error('forbidden'));
  fs.readFile(full, cb);
}

// ---------------------------------------------------------------- 네트워크
function lanAddresses() {
  const list = [];
  for (const [name, ifaces] of Object.entries(os.networkInterfaces())) {
    for (const i of ifaces || []) {
      if (i.family !== 'IPv4' || i.internal) continue;
      // 가상 어댑터는 뒤로 보냄
      const virtual = /vEthernet|VirtualBox|VMware|WSL|Hyper-V|docker|Loopback|ZeroTier|Tailscale/i.test(name);
      list.push({ name, address: i.address, virtual });
    }
  }
  list.sort((a, b) => a.virtual - b.virtual);
  return list;
}

const LAN = lanAddresses();
const LAN_IP = process.env.HOST_IP || (LAN[0] && LAN[0].address) || 'localhost';
const JOIN_URL = PUBLIC_URL ? `${PUBLIC_URL}/walk` : `https://${LAN_IP}:${HTTPS_PORT}/walk`;

// ---------------------------------------------------------------- 인증서
async function loadOrCreateCert() {
  const ips = ['127.0.0.1', ...LAN.map(l => l.address)];
  const metaFile = path.join(CERT_DIR, 'meta.json');
  const keyFile = path.join(CERT_DIR, 'key.pem');
  const certFile = path.join(CERT_DIR, 'cert.pem');
  try {
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    const sameIps = ips.every(ip => meta.ips.includes(ip));
    const fresh = Date.now() < meta.expires - 7 * 864e5;
    if (sameIps && fresh) {
      return { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
    }
  } catch (_) { /* 새로 생성 */ }

  const notAfter = new Date();
  notAfter.setFullYear(notAfter.getFullYear() + 1);
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'smart-pedometer.local' }], {
    keySize: 2048,
    algorithm: 'sha256',
    notAfterDate: notAfter,
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      {
        name: 'subjectAltName',
        altNames: [{ type: 2, value: 'localhost' }, ...ips.map(ip => ({ type: 7, ip }))],
      },
    ],
  });
  fs.mkdirSync(CERT_DIR, { recursive: true });
  fs.writeFileSync(keyFile, pems.private);
  fs.writeFileSync(certFile, pems.cert);
  fs.writeFileSync(metaFile, JSON.stringify({ ips, expires: notAfter.getTime() }));
  return { key: pems.private, cert: pems.cert };
}

// ---------------------------------------------------------------- 상태
const state = {
  epoch: 1,          // 전체 초기화할 때마다 증가 → 휴대폰 쪽 로컬 기록도 초기화
  goal: 10000,
  participants: {},  // id -> { id, name, steps, cadence, joinedAt, updatedAt }
};

try {
  Object.assign(state, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));
} catch (_) { /* 첫 실행 */ }

// 와이파이 접속 QR (학생이 카메라로 찍으면 학교 와이파이에 바로 연결)
// 비밀번호는 이 PC의 data.json에만 저장되고, 서버 PC 대시보드에만 보여 줌
if (!state.wifi || typeof state.wifi !== 'object') state.wifi = { ssid: '', pass: '', show: true };
let detectedWifi = { ssid: '', auth: '' };

function detectWifi() {
  if (process.platform !== 'win32') return Promise.resolve(detectedWifi);
  // chcp 65001: 한글 와이파이 이름도 깨지지 않게 UTF-8로 출력
  return new Promise(resolve => exec('chcp 65001 >nul & netsh wlan show interfaces', { windowsHide: true }, (err, out) => {
    if (!err) {
      const ssid = (String(out).match(/^\s*SSID\s*:\s*(.+?)\s*$/m) || [])[1] || '';
      const auth = (String(out).match(/^\s*(?:Authentication|인증)\s*:\s*(.+?)\s*$/m) || [])[1] || '';
      detectedWifi = { ssid, auth };
      if (ssid && !state.wifi.ssid) { state.wifi.ssid = ssid; dirtySave = true; }
    }
    resolve(detectedWifi);
  }));
}

// 표준 와이파이 QR 형식: WIFI:T:WPA;S:이름;P:비밀번호;;  (특수문자 \ ; , : " 는 \ 로 이스케이프)
function wifiQrText({ ssid, pass }) {
  const e = v => String(v).replace(/([\\;,:"])/g, '\\$1');
  return pass ? `WIFI:T:WPA;S:${e(ssid)};P:${e(pass)};;` : `WIFI:T:nopass;S:${e(ssid)};;`;
}

let dirtyBroadcast = false;
let dirtySave = false;
function markDirty() { dirtyBroadcast = true; dirtySave = true; }

setInterval(() => {
  if (!dirtySave) return;
  dirtySave = false;
  fs.writeFile(DATA_FILE, JSON.stringify(state), () => {});
}, 3000);

// ---------------------------------------------------------------- 정적 파일 / API
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

const ROUTES = { '/': 'dashboard.html', '/dashboard': 'dashboard.html', '/walk': 'walk.html' };

async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (p === '/api/version') {
    res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ version: appVersion() }));
    return;
  }

  if (p === '/api/poll' && req.method === 'POST') { handlePoll(req, res); return; }

  if (p === '/api/info') {
    const qrSvg = await QRCode.toString(JOIN_URL, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    const admin = isLocal(req);
    const body = { joinUrl: JOIN_URL, qrSvg, admin, lan: LAN };
    if (admin) {
      await detectWifi();
      const w = state.wifi;
      body.wifi = {
        ssid: w.ssid, pass: w.pass, show: w.show !== false,
        detected: detectedWifi.ssid, auth: detectedWifi.auth,
        qrSvg: w.ssid ? await QRCode.toString(wifiQrText(w), { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }) : '',
      };
    }
    res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
    return;
  }

  const file = ROUTES[p] || p.replace(/^\/+/, '');
  readPublic(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Not found'); return; }
    const ext = path.extname(file);
    if (ext === '.html') {
      // 페이지에 현재 버전을 심어 둠 → 서버의 페이지가 바뀌면 휴대폰이 스스로 새로고침
      buf = Buffer.from(buf.toString('utf8').replaceAll('__APP_VERSION__', appVersion()));
    }
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' ? 'no-store' : 'no-cache' });
    res.end(buf);
  });
}

// 휴대폰 페이지(walk.html)의 버전: 개발 중에는 수정 시각, exe에서는 내용 해시
let exeVersion = null;
function appVersion() {
  if (IS_EXE) {
    if (!exeVersion) exeVersion = crypto.createHash('sha1').update(Buffer.from(sea.getAsset('walk.html'))).digest('hex').slice(0, 12);
    return exeVersion;
  }
  try { return String(Math.floor(fs.statSync(path.join(PUBLIC_DIR, 'walk.html')).mtimeMs)); } catch { return '0'; }
}

function openBrowser(url) {
  if (process.platform === 'win32') exec(`start "" "${url}"`);
  else if (process.platform === 'darwin') exec(`open "${url}"`);
  else exec(`xdg-open "${url}"`);
}

// exe로 실행했을 때 오류가 나도 창이 바로 닫히지 않게 함 (메시지를 읽을 수 있도록)
let fatalShown = false;
function fatal(lines) {
  if (fatalShown) return;
  fatalShown = true;
  for (const l of lines) console.error(l);
  if (!IS_EXE) process.exit(1);
  console.error('\n  Enter 키를 누르면 창이 닫힙니다.');
  process.stdin.resume();
  process.stdin.once('data', () => process.exit(1));
}
if (IS_EXE) process.on('uncaughtException', e => fatal(['\n  ❌ 오류가 발생했습니다:', '  ' + ((e && e.stack) || e)]));

function isLocal(req) {
  const a = req.socket.remoteAddress || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

// ---------------------------------------------------------------- WebSocket
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
const dashboards = new Set();
const walkerSockets = new Map(); // id -> Set<ws>

function cleanName(n) {
  return String(n || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 20) || '이름없음';
}

function publicState() {
  return {
    type: 'state',
    epoch: state.epoch,
    goal: state.goal,
    now: Date.now(),
    participants: Object.values(state.participants).map(p => ({
      ...p,
      online: (walkerSockets.get(p.id)?.size || 0) > 0,
    })),
  };
}

function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }

function sendToWalkers(obj) {
  for (const set of walkerSockets.values()) for (const ws of set) send(ws, obj);
}

setInterval(() => {
  if (!dirtyBroadcast) return;
  dirtyBroadcast = false;
  const msg = JSON.stringify(publicState());
  for (const ws of dashboards) if (ws.readyState === 1) ws.send(msg);
}, 400);

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.admin = isLocal(req);
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    handleMessage(ws, m);
  });
  ws.on('close', () => handleClose(ws));
});

// WebSocket과 HTTP 연결(아이폰용)이 함께 쓰는 메시지 처리
function handleMessage(ws, m) {
    if (!m || typeof m !== 'object') return;
    // 휴대폰의 연결 확인용 ping
    if (m.type === 'ping') { ws.isAlive = true; send(ws, { type: 'pong' }); return; }

    // ---- 대시보드
    if (m.type === 'dashboard') {
      ws.role = 'dashboard';
      dashboards.add(ws);
      send(ws, { ...publicState(), admin: ws.admin });
      return;
    }
    if (ws.role === 'dashboard') {
      if (!ws.admin) return; // 관리 기능은 서버 PC에서만
      if (m.type === 'reset') {
        state.epoch += 1;
        for (const p of Object.values(state.participants)) { p.steps = 0; p.walkMs = 0; p.cadence = 0; }
        sendToWalkers({ type: 'reset', epoch: state.epoch });
        markDirty();
      } else if (m.type === 'clear') {
        state.epoch += 1;
        state.participants = {};
        sendToWalkers({ type: 'reset', epoch: state.epoch });
        markDirty();
      } else if (m.type === 'remove' && state.participants[m.id]) {
        delete state.participants[m.id];
        for (const s of walkerSockets.get(m.id) || []) send(s, { type: 'removed' });
        markDirty();
      } else if (m.type === 'wifi') {
        const ssid = String(m.ssid || '').trim();
        const pass = String(m.pass || '');
        if (Buffer.byteLength(ssid) > 32 || pass.length > 63 || (pass && pass.length < 8)) {
          send(ws, { type: 'wifiSaved', ok: false, msg: '와이파이 이름은 32바이트 이하, 비밀번호는 8~63자여야 해요' });
          return;
        }
        state.wifi = { ssid, pass, show: m.show !== false };
        dirtySave = true;
        for (const d of dashboards) if (d.admin) send(d, { type: 'info' });
        send(ws, { type: 'wifiSaved', ok: true });
      } else if (m.type === 'goal') {
        const g = Math.round(Number(m.goal));
        if (g >= 100 && g <= 1000000) {
          state.goal = g;
          sendToWalkers({ type: 'goal', goal: g });
          markDirty();
        }
      }
      return;
    }

    // ---- 만보기(휴대폰)
    if (m.type === 'join') {
      const id = String(m.id || '').slice(0, 64);
      if (!/^[\w-]{8,64}$/.test(id)) return;
      ws.role = 'walker';
      ws.pid = id;
      if (!walkerSockets.has(id)) walkerSockets.set(id, new Set());
      walkerSockets.get(id).add(ws);

      const now = Date.now();
      const sid = parseSid(m.sid);
      let p = state.participants[id];
      // 같은 학번이 다른 기기(또는 브라우저 기록 삭제)로 다시 들어오면, 접속이 끊긴 이전 기록을 이어받음
      if (sid) {
        for (const other of Object.values(state.participants)) {
          if (other.id === id || other.sid !== sid.sid || walkerSockets.get(other.id)?.size) continue;
          if (!p) {
            p = state.participants[id] = { ...other, id };
          } else {
            p.steps = Math.max(p.steps, other.steps);
            p.walkMs = Math.max(p.walkMs || 0, other.walkMs || 0);
          }
          delete state.participants[other.id];
        }
      }
      if (!p) p = state.participants[id] = { id, name: '', steps: 0, cadence: 0, joinedAt: now, updatedAt: now };
      p.name = cleanName(m.name);
      Object.assign(p, sid || { sid: '', grade: 0, cls: 0, num: 0 });
      // 같은 회차(epoch)라면 휴대폰에 남은 기록과 서버 기록 중 큰 값을 사용
      if (m.epoch === state.epoch) {
        p.steps = Math.max(p.steps, clampSteps(m.steps));
        p.walkMs = Math.max(p.walkMs || 0, clampWalk(m.walkMs));
      }
      p.walkMs = p.walkMs || 0;
      p.updatedAt = now;
      send(ws, { type: 'welcome', epoch: state.epoch, steps: p.steps, walkMs: p.walkMs, goal: state.goal, version: appVersion() });
      if (!sid) send(ws, { type: 'needSid' }); // 학번 없이 참여한 경우 학번 입력 요청
      markDirty();
      return;
    }

    if (m.type === 'steps' && ws.pid && state.participants[ws.pid]) {
      if (m.epoch !== state.epoch) return; // 초기화 이전 값은 무시
      const p = state.participants[ws.pid];
      const prev = p.steps;
      p.steps = clampSteps(m.steps);
      if (m.walkMs !== undefined) p.walkMs = clampWalk(m.walkMs); // 걸은 시간(ms), 예전 화면은 보내지 않음
      if (prev < state.goal && p.steps >= state.goal) {
        const msg = JSON.stringify({ type: 'achieved', name: p.name, goal: state.goal });
        for (const d of dashboards) if (d.readyState === 1) d.send(msg);
      }
      p.cadence = Math.max(0, Math.min(300, Math.round(Number(m.cadence) || 0)));
      p.updatedAt = Date.now();
      markDirty();
    }
}

function handleClose(ws) {
  dashboards.delete(ws);
  if (ws.pid) {
    const set = walkerSockets.get(ws.pid);
    if (set) { set.delete(ws); if (!set.size) walkerSockets.delete(ws.pid); }
    markDirty();
  }
}

// ---------------------------------------------------------------- HTTP 연결 (아이폰용)
// 아이폰 Safari는 자체 서명 인증서 경고를 "계속 진행"해도 WebSocket(wss) 연결은 막는 경우가 있음.
// 그래서 휴대폰이 1초마다 일반 https 요청으로 보낼 메시지를 올리고, 받을 메시지를 가져가는 방식도 지원.
const httpSessions = new Map(); // 세션 id -> WebSocket처럼 쓰는 가짜 연결
const HTTP_SESSION_TTL = 10000; // 10초 동안 요청이 없으면 끊긴 것으로 봄
const HTTP_ALLOWED = new Set(['ping', 'join', 'steps']); // 휴대폰 기능만 허용

function newHttpSession() {
  const vs = {
    id: crypto.randomUUID(), readyState: 1, admin: false, isAlive: true, http: true, lastPoll: Date.now(), q: [],
    send(str) { if (this.q.length < 200) this.q.push(str); },
  };
  httpSessions.set(vs.id, vs);
  return vs;
}

function handlePoll(req, res) {
  let body = '', size = 0;
  req.on('data', d => {
    size += d.length;
    if (size > 64 * 1024) { res.writeHead(413); res.end(); req.destroy(); return; }
    body += d;
  });
  req.on('end', () => {
    if (res.writableEnded) return;
    let data;
    try { data = JSON.parse(body || '{}'); } catch { data = null; }
    const reply = (code, obj) => { res.writeHead(code, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
    if (!data || typeof data !== 'object') return reply(400, { error: 'bad request' });
    let vs;
    if (data.sid) {
      vs = httpSessions.get(String(data.sid));
      if (!vs) return reply(410, { error: 'session expired' }); // 서버 재시작 등 → 휴대폰이 새로 연결
    } else {
      if (httpSessions.size >= 3000) return reply(503, { error: 'too many' });
      vs = newHttpSession();
    }
    vs.lastPoll = Date.now();
    const msgs = Array.isArray(data.msgs) ? data.msgs.slice(0, 50) : [];
    for (const m of msgs) if (m && HTTP_ALLOWED.has(m.type)) handleMessage(vs, m);
    const out = vs.q; vs.q = [];
    reply(200, { sid: vs.id, msgs: out });
  });
}

setInterval(() => {
  const now = Date.now();
  for (const vs of httpSessions.values()) {
    if (now - vs.lastPoll > HTTP_SESSION_TTL) { vs.readyState = 3; httpSessions.delete(vs.id); handleClose(vs); }
  }
}, 2000);

// 학번: 첫 자리 = 학년, 끝 두 자리 = 번호, 가운데 1~2자리 = 반  (예: 30215 → 3학년 2반 15번)
function parseSid(v) {
  v = String(v || '').trim();
  if (!/^[1-9]\d{3,4}$/.test(v)) return null;
  const grade = +v[0], cls = +v.slice(1, -2), num = +v.slice(-2);
  if (cls < 1 || num < 1) return null;
  return { sid: v, grade, cls, num };
}

// 걸은 시간: 0 ~ 24시간(ms)
function clampWalk(v) {
  v = Math.floor(Number(v) || 0);
  return Math.max(0, Math.min(86400000, v));
}

function clampSteps(v) {
  v = Math.floor(Number(v) || 0);
  return Math.max(0, Math.min(10000000, v));
}

// 끊긴 연결 정리: 5초마다 확인, 10초 동안 응답 없으면 끊음 → 대시보드 "접속 중" 표시가 빨리 갱신됨
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 5000);

function attachWs(server) {
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url, 'http://x').pathname !== '/ws') { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  });
}

// ---------------------------------------------------------------- 시작
(async () => {
  const creds = await loadOrCreateCert();
  const httpsServer = https.createServer(creds, handler);
  const httpServer = http.createServer(handler);
  attachWs(httpsServer);
  attachWs(httpServer);
  for (const [srv, port] of [[httpsServer, HTTPS_PORT], [httpServer, HTTP_PORT]]) {
    srv.on('error', err => {
      if (err.code === 'EADDRINUSE') {
        if (IS_EXE && !fatalShown) openBrowser(`http://localhost:${HTTP_PORT}`); // 이미 켜진 서버의 대시보드를 열어 줌
        fatal([
          `\n  ❌ ${port}번 포트를 이미 사용 중입니다. 만보기 서버가 이미 켜져 있는지 확인하세요.`,
          '     (이미 켜져 있다면 http://localhost:' + HTTP_PORT + ' 으로 바로 접속하면 됩니다)\n',
        ]);
        return;
      }
      throw err;
    });
  }

  httpsServer.listen(HTTPS_PORT, '0.0.0.0');
  httpServer.listen(HTTP_PORT, '0.0.0.0', () => {
    console.log('\n  👟 스마트 만보기 서버가 시작되었습니다.\n');
    if (IS_EXE) {
      console.log('  ※ 이 창을 닫으면 서버가 꺼집니다. 수업 중에는 창을 열어 두세요.\n');
      if (!process.env.NO_BROWSER) openBrowser(`http://localhost:${HTTP_PORT}`);
    }
    console.log(`  대시보드 (이 PC에서 열기) : http://localhost:${HTTP_PORT}`);
    console.log(`  휴대폰 접속 주소 (QR)     : ${JOIN_URL}`);
    if (LAN.length > 1) {
      console.log('\n  감지된 네트워크 주소:');
      for (const l of LAN) console.log(`   - ${l.address}  (${l.name})`);
      console.log('  QR 주소가 틀리면 HOST_IP 환경변수로 지정하세요.');
    }
    if (!PUBLIC_URL) {
      console.log('\n  ※ 자체 서명 인증서를 쓰므로 휴대폰에서 "안전하지 않음" 경고가 뜹니다.');
      console.log('    [고급] → [계속 진행]을 누르면 됩니다. (휴대폰과 PC는 같은 와이파이)');
    }
    console.log('');
  });
})();
