// Windows 실행파일(.exe) 만들기: npm run build:exe
// Node.js의 단일 실행 파일(SEA) 기능 사용
//  1) esbuild로 server.js + 라이브러리를 파일 하나로 묶음
//  2) 화면 파일(public/*.html)을 자산(asset)으로 포함한 SEA 블롭 생성
//  3) 현재 node.exe를 복사해 블롭을 주입 → dist/스마트만보기.exe
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const esbuild = require('esbuild');
const { inject } = require('postject');

const ROOT = __dirname;
const BUILD = path.join(ROOT, 'build');
const DIST = path.join(ROOT, 'dist');
const EXE_NAME = process.platform === 'win32' ? '스마트만보기.exe' : '스마트만보기';

(async () => {
  fs.rmSync(BUILD, { recursive: true, force: true });
  fs.mkdirSync(BUILD, { recursive: true });
  fs.mkdirSync(DIST, { recursive: true });

  console.log('1/3 코드 묶는 중…');
  await esbuild.build({
    entryPoints: [path.join(ROOT, 'server.js')],
    outfile: path.join(BUILD, 'server.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: `node${process.versions.node.split('.')[0]}`,
    logLevel: 'warning',
  });

  console.log('2/3 실행 블롭 만드는 중…');
  const config = {
    main: path.join(BUILD, 'server.cjs'),
    output: path.join(BUILD, 'sea-prep.blob'),
    disableExperimentalSEAWarning: true,
    useCodeCache: false,
    assets: {
      'dashboard.html': path.join(ROOT, 'public', 'dashboard.html'),
      'walk.html': path.join(ROOT, 'public', 'walk.html'),
    },
  };
  const configFile = path.join(BUILD, 'sea-config.json');
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
  execFileSync(process.execPath, ['--experimental-sea-config', configFile], { stdio: 'inherit' });

  console.log('3/3 실행파일 만드는 중…');
  const exe = path.join(DIST, EXE_NAME);
  fs.copyFileSync(process.execPath, exe);
  await inject(exe, 'NODE_SEA_BLOB', fs.readFileSync(config.output), {
    sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    machoSegmentName: process.platform === 'darwin' ? 'NODE_SEA' : undefined,
  });

  const mb = (fs.statSync(exe).size / 1048576).toFixed(1);
  console.log(`\n완료: ${path.relative(ROOT, exe)} (${mb} MB)`);
})().catch(e => { console.error(e); process.exit(1); });
