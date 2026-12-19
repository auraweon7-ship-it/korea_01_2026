// QUIZLAB 서버: 앱 HTML 제공 + 퀴즈 짧은 공유 링크(/s/:id)
// 외부 패키지 없이 Node 내장 모듈만 사용한다.
//   POST /api/share  { code }  → { id, url }   code = 앱이 만든 압축 퀴즈 문자열(#quiz= 뒤 값)
//   GET  /s/:id                → /#quiz=<code> 로 이동 (앱이 문제지 화면을 그림)
// 저장 위치: Railway 볼륨(RAILWAY_VOLUME_MOUNT_PATH) → DATA_DIR → ./data
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const ROOT = __dirname;
const DATA_DIR = path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH || process.env.DATA_DIR || path.join(ROOT, 'data'), 'shares');
const MAX_BODY = 512 * 1024; // 공유 코드 최대 크기
const CODE_RE = /^[zj][A-Za-z0-9_-]{8,}$/;
const ID_RE = /^[A-Za-z0-9]{6,16}$/;

fs.mkdirSync(DATA_DIR, { recursive: true });

// 앱 HTML은 시작할 때 한 번 읽고 gzip도 미리 만들어 둠
const APP_HTML = fs.readFileSync(path.join(ROOT, 'index.html'));
const APP_GZ = zlib.gzipSync(APP_HTML, { level: 9 });
const APP_ETAG = '"' + crypto.createHash('sha1').update(APP_HTML).digest('hex').slice(0, 16) + '"';

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
// 같은 퀴즈는 같은 id(내용 해시) → 여러 번 눌러도 링크 하나
function idFor(code, len) {
  let n = BigInt('0x' + crypto.createHash('sha256').update(code).digest('hex'));
  let s = '';
  while (s.length < len) { s += BASE62[Number(n % 62n)]; n /= 62n; }
  return s;
}

// 간단한 요청 제한: IP당 10분에 60번 공유
const hits = new Map();
function limited(ip) {
  const now = Date.now(), win = 10 * 60 * 1000;
  const list = (hits.get(ip) || []).filter(t => now - t < win);
  list.push(now);
  hits.set(ip, list);
  return list.length > 60;
}
setInterval(() => { const now = Date.now(); for (const [ip, l] of hits) if (!l.some(t => now - t < 600000)) hits.delete(ip); }, 600000).unref();

const BASE_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
};
function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...BASE_HEADERS, ...headers });
  res.end(body);
}
const json = (res, status, obj) => send(res, status, JSON.stringify(obj), { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });

function notFoundPage(msg) {
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>퀴즈를 찾을 수 없음</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#ececeb;color:#1d1d1f;font-family:'Noto Sans KR','Malgun Gothic',sans-serif}
div{background:#f1f1f0;border-radius:24px;padding:32px 36px;max-width:420px;text-align:center;box-shadow:0 10px 18px -8px rgba(0,0,0,.2)}a{color:#2f7bf6}</style></head>
<body><div><h1 style="font-size:20px">퀴즈를 찾을 수 없습니다</h1><p style="font-size:14px;color:#77777d">${msg}</p><p><a href="/">QUIZLAB으로 가기</a></p></div></body></html>`;
}

function serveApp(req, res) {
  if (req.headers['if-none-match'] === APP_ETAG) return send(res, 304, '', { etag: APP_ETAG });
  const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  send(res, 200, req.method === 'HEAD' ? '' : (gz ? APP_GZ : APP_HTML), {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-cache',
    etag: APP_ETAG,
    vary: 'Accept-Encoding',
    ...(gz ? { 'content-encoding': 'gzip' } : {}),
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function createShare(req, res) {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (limited(ip)) return json(res, 429, { error: '잠시 후 다시 시도하세요.' });
  let code;
  try { code = JSON.parse(await readBody(req)).code; } catch { return json(res, 400, { error: '잘못된 요청입니다.' }); }
  if (typeof code !== 'string' || !CODE_RE.test(code)) return json(res, 400, { error: '퀴즈 데이터가 올바르지 않습니다.' });
  // 7자부터: 이미 다른 내용이 같은 id를 쓰면 한 자씩 늘림
  for (let len = 7; len <= 16; len++) {
    const id = idFor(code, len);
    const file = path.join(DATA_DIR, id + '.txt');
    let existing = null;
    try { existing = fs.readFileSync(file, 'utf8'); } catch {}
    if (existing === null) fs.writeFileSync(file, code, { flag: 'wx' });
    else if (existing !== code) continue;
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const proto = req.headers['x-forwarded-proto'] || 'http';
    return json(res, 200, { id, url: `${proto}://${host}/s/${id}` });
  }
  return json(res, 500, { error: '링크를 만들지 못했습니다.' });
}

function openShare(req, res, id) {
  if (!ID_RE.test(id)) return send(res, 404, notFoundPage('링크 주소가 올바르지 않습니다.'), { 'content-type': 'text/html; charset=utf-8' });
  let code;
  try { code = fs.readFileSync(path.join(DATA_DIR, id + '.txt'), 'utf8'); } catch {
    return send(res, 404, notFoundPage('링크가 잘못되었거나 삭제되었습니다. 교수님께 링크를 다시 받아 주세요.'), { 'content-type': 'text/html; charset=utf-8' });
  }
  // 앱이 #quiz= 를 읽어 문제지를 그림 (해시는 서버로 다시 오지 않음)
  send(res, 302, '', { location: `/#quiz=${code}`, 'cache-control': 'no-store' });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (req.method === 'POST' && p === '/api/share') return await createShare(req, res);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method Not Allowed', { allow: 'GET, HEAD, POST' });
    if (p === '/' || p === '/index.html' || decodeURIComponent(p) === '/01 AI 강의자료 퀴즈 생성기.html') return serveApp(req, res);
    const m = p.match(/^\/s\/([^/]+)\/?$/);
    if (m) return openShare(req, res, m[1]);
    if (p === '/healthz') return send(res, 200, 'ok', { 'content-type': 'text/plain' });
    send(res, 404, notFoundPage('페이지가 없습니다.'), { 'content-type': 'text/html; charset=utf-8' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: '서버 오류' });
  }
});

server.listen(PORT, () => console.log(`QUIZLAB server on :${PORT}, shares in ${DATA_DIR}`));
