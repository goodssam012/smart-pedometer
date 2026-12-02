// 테스트용: 가상 참가자 여러 명이 걷는 것처럼 서버에 걸음 수를 보냅니다.
// 사용법: node simulate.js [인원수=5]   (서버가 켜져 있어야 함, Ctrl+C로 종료)
'use strict';
const WebSocket = require('ws');

const N = Number(process.argv[2] || 5);
const URL = process.env.WS_URL || 'ws://localhost:3000/ws';
const NAMES = ['김민준', '이서연', '박도윤', '최하은', '정시우', '강지유', '조하준', '윤서아', '장은우', '임지호'];

for (let i = 0; i < N; i++) {
  const ws = new WebSocket(URL);
  const id = 'sim-' + i.toString().padStart(4, '0') + '-test';
  const speed = 90 + Math.random() * 40; // 분당 걸음
  let steps = 0, walkMs = 0, epoch = 0;
  // 학번: 3학년, 1~3반에 고르게 배정 (예: 30105 = 3학년 1반 5번)
  const sid = `3${String(i % 3 + 1).padStart(2, '0')}${String(Math.floor(i / 3) + 1).padStart(2, '0')}`;
  ws.on('open', () => ws.send(JSON.stringify({ type: 'join', id, sid, name: '[테스트] ' + NAMES[i % NAMES.length], steps: 0, epoch: 0 })));
  ws.on('message', raw => {
    const m = JSON.parse(raw);
    if (m.type === 'welcome' || m.type === 'reset') { epoch = m.epoch; steps = m.steps || 0; walkMs = m.walkMs || 0; }
  });
  setInterval(() => {
    if (ws.readyState !== 1) return;
    const walking = Math.random() > 0.15;
    if (walking) { steps += Math.round(speed / 60 + Math.random()); walkMs += 1000; }
    ws.send(JSON.stringify({ type: 'steps', steps, walkMs, cadence: walking ? Math.round(speed) : 0, epoch }));
  }, 1000);
}
console.log(`가상 참가자 ${N}명 시뮬레이션 중… (Ctrl+C로 종료)`);
