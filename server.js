// QUIZLAB 서버: 앱 HTML 제공 + 퀴즈 짧은 공유 링크 + 학생 결과 자동 집계
// 외부 패키지 없이 Node 내장 모듈만 사용한다.
//   POST /api/share          { code, quizId }   → { id, url, token }  (token은 교수 브라우저만 보관, 서버엔 해시만 저장)
//   GET  /s/:id                                 → /#quiz=<code>&s=<id> 로 이동 (앱이 문제지 화면을 그림)
//   POST /api/results        { sid, result }    → 학생 문제지가 채점 직후 자동 제출 (같은 학번은 최신 1개)
//   GET  /api/results/:sid   헤더 x-quizlab-token → 그 공유 링크로 낸 결과 목록 (교수만)
// 저장 위치: Railway 볼륨(RAILWAY_VOLUME_MOUNT_PATH) → DATA_DIR → ./data
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const ROOT = __dirname;
const BASE = process.env.RAILWAY_VOLUME_MOUNT_PATH || process.env.DATA_DIR || path.join(ROOT, 'data');
const SHARE_DIR = path.join(BASE, 'shares');
const RESULT_DIR = path.join(BASE, 'results');
const MAX_BODY = 512 * 1024;
const CODE_RE = /^[zj][A-Za-z0-9_-]{8,}$/;
const ID_RE = /^[A-Za-z0-9]{6,16}$/;
const MAX_RESULTS_PER_SHARE = 3000;

fs.mkdirSync(SHARE_DIR, { recursive: true });
fs.mkdirSync(RESULT_DIR, { recursive: true });

// 앱 HTML은 시작할 때 한 번 읽고 gzip도 미리 만들어 둠
const APP_HTML = fs.readFileSync(path.join(ROOT, 'index.html'));
const APP_GZ = zlib.gzipSync(APP_HTML, { level: 9 });
const APP_ETAG = '"' + crypto.createHash('sha1').update(APP_HTML).digest('hex').slice(0, 16) + '"';

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const randomId = len => Array.from(crypto.randomBytes(len), b => BASE62[b % 62]).join('');
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');

// 간단한 요청 제한 (IP·종류별, 10분 창). 강의실은 여러 학생이 IP 하나를 쓰므로 결과 제출은 넉넉히
const LIMITS = { share: 60, result: 1500, read: 600 };
const hits = new Map();
function limited(kind, ip) {
  const key = kind + '|' + ip, now = Date.now(), win = 600000;
  const list = (hits.get(key) || []).filter(t => now - t < win);
  list.push(now);
  hits.set(key, list);
  return list.length > LIMITS[kind];
}
setInterval(() => { const now = Date.now(); for (const [k, l] of hits) if (!l.some(t => now - t < 600000)) hits.delete(k); }, 600000).unref();
const clientIp = req => (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

const BASE_HEADERS = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin' };
function send(res, status, body, headers = {}) { res.writeHead(status, { ...BASE_HEADERS, ...headers }); res.end(body); }
const json = (res, status, obj) => send(res, status, JSON.stringify(obj), { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
const htmlPage = (res, status, body) => send(res, status, body, { 'content-type': 'text/html; charset=utf-8' });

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
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', etag: APP_ETAG, vary: 'Accept-Encoding',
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
async function readJson(req) { return JSON.parse(await readBody(req)); }

// 공유 기록: 새 형식 <id>.json { code, quizId, tokenHash, createdAt } / 예전 형식 <id>.txt (코드만, 결과 집계 없음)
function loadShare(id) {
  if (!ID_RE.test(id)) return null;
  try { return JSON.parse(fs.readFileSync(path.join(SHARE_DIR, id + '.json'), 'utf8')); } catch {}
  try { return { code: fs.readFileSync(path.join(SHARE_DIR, id + '.txt'), 'utf8'), legacy: true }; } catch {}
  return null;
}

async function createShare(req, res) {
  if (limited('share', clientIp(req))) return json(res, 429, { error: '잠시 후 다시 시도하세요.' });
  let body;
  try { body = await readJson(req); } catch { return json(res, 400, { error: '잘못된 요청입니다.' }); }
  const { code, quizId } = body || {};
  if (typeof code !== 'string' || !CODE_RE.test(code)) return json(res, 400, { error: '퀴즈 데이터가 올바르지 않습니다.' });
  const token = randomId(32);
  for (let tries = 0; tries < 10; tries++) {
    const id = randomId(7);
    try {
      fs.writeFileSync(path.join(SHARE_DIR, id + '.json'),
        JSON.stringify({ code, quizId: typeof quizId === 'string' ? quizId.slice(0, 64) : '', tokenHash: sha256(token), createdAt: new Date().toISOString() }),
        { flag: 'wx' });
    } catch (e) { if (e.code === 'EEXIST') continue; throw e; }
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const proto = req.headers['x-forwarded-proto'] || 'http';
    return json(res, 200, { id, url: `${proto}://${host}/s/${id}`, token });
  }
  return json(res, 500, { error: '링크를 만들지 못했습니다.' });
}

function openShare(req, res, id) {
  const s = loadShare(id);
  if (!s) return htmlPage(res, 404, notFoundPage('링크가 잘못되었거나 삭제되었습니다. 교수님께 링크를 다시 받아 주세요.'));
  // 앱이 #quiz= 를 읽어 문제지를 그림. &s= 가 있으면 채점 직후 결과를 이 서버로 자동 제출
  send(res, 302, '', { location: `/#quiz=${s.code}${s.legacy ? '' : `&s=${id}`}`, 'cache-control': 'no-store' });
}

// 학생 결과 검증: 형식·크기만 확인 (점수 위변조 여부는 교수 화면이 check 값으로 표시)
const str = (v, n) => typeof v === 'string' && v.length <= n;
function validResult(r) {
  return r && r.app === 'quizlab-result' && r.student && str(r.student.id, 40) && r.student.id.trim() && str(r.student.name, 60) && str(r.student.dept || '', 80)
    && Array.isArray(r.answers) && r.answers.length <= 300 && r.score && Number.isFinite(r.score.pct) && str(r.submittedAt, 40);
}

async function submitResult(req, res) {
  if (limited('result', clientIp(req))) return json(res, 429, { error: '잠시 후 다시 시도하세요.' });
  let body;
  try { body = await readJson(req); } catch { return json(res, 400, { error: '잘못된 요청입니다.' }); }
  const { sid, result } = body || {};
  const share = typeof sid === 'string' ? loadShare(sid) : null;
  if (!share || share.legacy) return json(res, 404, { error: '공유 링크를 찾을 수 없습니다.' });
  if (!validResult(result)) return json(res, 400, { error: '결과 형식이 올바르지 않습니다.' });
  const dir = path.join(RESULT_DIR, sid);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, sha256(result.student.id.trim()).slice(0, 24) + '.json');
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  if (!prev && fs.readdirSync(dir).length >= MAX_RESULTS_PER_SHARE) return json(res, 507, { error: '이 퀴즈의 제출 수가 한도를 넘었습니다.' });
  // 같은 학번은 나중에 낸 것만 남김 (다시 풀기 → 새 결과로 바뀜)
  if (!prev || String(prev.result.submittedAt) <= String(result.submittedAt)) {
    fs.writeFileSync(file, JSON.stringify({ receivedAt: new Date().toISOString(), result }));
  }
  return json(res, 200, { ok: true });
}

function listResults(req, res, sid) {
  if (limited('read', clientIp(req))) return json(res, 429, { error: '잠시 후 다시 시도하세요.' });
  const share = loadShare(sid);
  const token = String(req.headers['x-quizlab-token'] || '');
  if (!share || share.legacy || !token) return json(res, 404, { error: '없음' });
  const a = Buffer.from(sha256(token), 'hex'), b = Buffer.from(share.tokenHash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return json(res, 403, { error: '권한이 없습니다.' });
  const dir = path.join(RESULT_DIR, sid);
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.json')); } catch {}
  const results = [];
  for (const f of files) { try { results.push(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).result); } catch {} }
  return json(res, 200, { quizId: share.quizId, results });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (req.method === 'POST' && p === '/api/share') return await createShare(req, res);
    if (req.method === 'POST' && p === '/api/results') return await submitResult(req, res);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method Not Allowed', { allow: 'GET, HEAD, POST' });
    if (p === '/' || p === '/index.html' || decodeURIComponent(p) === '/01 AI 강의자료 퀴즈 생성기.html') return serveApp(req, res);
    let m = p.match(/^\/s\/([^/]+)\/?$/);
    if (m) return openShare(req, res, m[1]);
    m = p.match(/^\/api\/results\/([A-Za-z0-9]{6,16})$/);
    if (m) return listResults(req, res, m[1]);
    if (p === '/healthz') return send(res, 200, 'ok', { 'content-type': 'text/plain' });
    htmlPage(res, 404, notFoundPage('페이지가 없습니다.'));
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: '서버 오류' });
  }
});

server.listen(PORT, () => console.log(`QUIZLAB server on :${PORT}, data in ${BASE}`));
