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
const { createTunnel } = require('./tunnel');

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
const LAN_JOIN_URL = `https://${LAN_IP}:${HTTPS_PORT}/walk`;

// QR에 넣을 주소: 인터넷 모드(터널)가 연결되어 있으면 그 주소, 아니면 와이파이 주소
function joinInfo() {
  const t = tunnel ? tunnel.info() : { enabled: false, status: 'off', url: null, error: '' };
  if (t.url) return { joinUrl: `${t.url}/walk`, mode: 'internet', tunnel: t };
  if (PUBLIC_URL) return { joinUrl: `${PUBLIC_URL}/walk`, mode: 'internet', tunnel: t };
  return { joinUrl: LAN_JOIN_URL, mode: 'wifi', tunnel: t };
}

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
if (state.internet === undefined) state.internet = true;             // 인터넷 모드 기본값: 켜짐
if (!/^\d{6}$/.test(state.viewKey || '')) state.viewKey = newViewKey(); // 다른 기기에서 대시보드를 볼 때 필요한 코드

function newViewKey() { return String(crypto.randomInt(0, 1000000)).padStart(6, '0'); }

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

  if (p === '/api/info') {
    const admin = isLocal(req);
    const j = joinInfo();
    const qrSvg = await QRCode.toString(j.joinUrl, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    const out = { joinUrl: j.joinUrl, mode: j.mode, qrSvg, admin, tunnelStatus: j.tunnel.status };
    if (admin) Object.assign(out, { tunnel: j.tunnel, internet: state.internet, viewKey: state.viewKey, lanUrl: LAN_JOIN_URL });
    res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(out));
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

// 관리자 = 서버 PC에서 직접 연 경우만.
// 터널(cloudflared)을 거친 접속도 이 PC(127.0.0.1)에서 들어오므로, Cloudflare가 붙이는 헤더가 있으면 외부 접속으로 봄
function isLocal(req) {
  const a = req.socket.remoteAddress || '';
  const loopback = a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
  const h = req.headers;
  const proxied = !!(h['cf-connecting-ip'] || h['cf-ray'] || h['x-forwarded-for'] || h['cdn-loop']);
  return loopback && !proxied;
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

const keyFailures = [];
function tooManyKeyFailures() {
  const now = Date.now();
  while (keyFailures.length && now - keyFailures[0] > 60000) keyFailures.shift();
  return keyFailures.length > 20;
}

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.keyTries = 0;
  ws.admin = isLocal(req);
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }

    // 휴대폰의 연결 확인용 ping
    if (m.type === 'ping') { ws.isAlive = true; send(ws, { type: 'pong' }); return; }

    // ---- 대시보드: 서버 PC는 바로, 다른 기기(와이파이·인터넷)는 보기 코드가 맞아야 학생 정보를 받음
    if (m.type === 'dashboard') {
      if (!ws.admin && String(m.key || '') !== state.viewKey) {
        // 코드 무작위 대입 방지: 1분에 틀린 시도가 20번을 넘으면 그 1분 동안은 맞는 코드도 받지 않음
        if (m.key) keyFailures.push(Date.now());
        send(ws, { type: 'needKey', wrong: !!m.key });
        if (m.key && ++ws.keyTries >= 5) ws.close();
        return;
      }
      if (!ws.admin && tooManyKeyFailures()) { send(ws, { type: 'needKey', wrong: true, locked: true }); return; }
      ws.role = 'dashboard';
      dashboards.add(ws);
      send(ws, { ...publicState(), admin: ws.admin });
      return;
    }
    if (ws.role === 'dashboard') {
      if (!ws.admin) return; // 관리 기능은 서버 PC에서만
      if (m.type === 'internet') {
        state.internet = !!m.on;
        state.internet ? tunnel.enable() : tunnel.disable();
        markDirty(); notifyInfo();
        return;
      }
      if (m.type === 'newKey') {
        state.viewKey = newViewKey();
        // 기존 코드로 보고 있던 다른 기기의 대시보드는 끊음
        for (const d of dashboards) if (!d.admin) { dashboards.delete(d); send(d, { type: 'needKey', wrong: false }); }
        markDirty(); notifyInfo();
        return;
      }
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
  });

  ws.on('close', () => {
    dashboards.delete(ws);
    if (ws.pid) {
      const set = walkerSockets.get(ws.pid);
      if (set) { set.delete(ws); if (!set.size) walkerSockets.delete(ws.pid); }
      markDirty();
    }
  });
});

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

// 접속 주소(QR)나 인터넷 모드 상태가 바뀌면 대시보드에 알려 QR을 새로 받게 함
function notifyInfo() {
  const msg = JSON.stringify({ type: 'info' });
  for (const ws of wss.clients) if (ws.role === 'dashboard' && ws.readyState === 1) ws.send(msg);
}

// ---------------------------------------------------------------- 인터넷 모드 (Cloudflare 터널)
const tunnel = createTunnel({
  port: HTTP_PORT,
  baseDir: BASE_DIR,
  onChange: () => notifyInfo(),
  log: line => console.log(line),
});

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
    console.log(`  와이파이 접속 주소         : ${LAN_JOIN_URL}`);
    if (LAN.length > 1) {
      console.log('\n  감지된 네트워크 주소:');
      for (const l of LAN) console.log(`   - ${l.address}  (${l.name})`);
      console.log('  와이파이 주소가 틀리면 HOST_IP 환경변수로 지정하세요.');
    }
    // 인터넷 모드: 대시보드에서 끄고 켤 수 있음 (NO_TUNNEL=1 이면 이번 실행에서는 끔)
    if (state.internet && !process.env.NO_TUNNEL && !PUBLIC_URL) {
      console.log('\n  🌐 인터넷 모드를 준비하는 중… 준비되면 QR코드가 인터넷 주소로 바뀝니다.');
      tunnel.enable();
    } else if (!PUBLIC_URL) {
      console.log('\n  📶 와이파이 모드: 휴대폰과 PC가 같은 와이파이에 있어야 하고, "안전하지 않음" 경고가 뜹니다.');
      console.log('    [고급] → [계속 진행]을 누르면 됩니다.');
    }
    console.log('');
  });
})();
