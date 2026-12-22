#!/usr/bin/env node
// Builds site/data/stats.json for the nerf watch page from the Eternal Return Open API.
//
// Two samples, both counted through /v1/games/{gameId}, which returns every participant of a game:
//  - random: game ids grow with time, so random ids between "N hours ago" and the newest id we saw
//    are random recent games of every mode and tier. Ranked squad games among them are counted.
//    This is what gives the lower tiers (diamond, platinum, gold ...).
//  - seed:   top-ranked players (rank/top) -> their recent ranked squad games. Extra high-tier games.
// Each game is counted once (store/state.json remembers which games were already counted),
// so the sample grows run by run. Totals are kept per patch (versionSeason.versionMajor), tier,
// character and weapon.
//
// The API key is read ONLY from the ER_API_KEY environment variable.
// It is never written to a file and never printed. Before saving, the script checks that
// the key does not appear in the output files and stops if it does.
//
// usage:  ER_API_KEY=... node scripts/collect-stats.mjs
// Needs Node 18 or newer. No packages to install.

import { readFile, writeFile, mkdir, readdir, rename } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = 1;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SITE = path.join(ROOT, 'site');
const OUT = path.join(SITE, 'data', 'stats.json');
const STATE = path.join(ROOT, 'store', 'state.json');
const CONFIG = path.join(ROOT, 'config', 'collect.json');
const BASE = (process.env.ER_API_BASE || 'https://open-api.bser.io').replace(/\/+$/, '');
const KEY = (process.env.ER_API_KEY || '').trim();
const GAP_MS = Number(process.env.ER_API_GAP_MS ?? 1100);

const DEFAULTS = {
  randomProbesPerRun: 500, // 무작위 표본: 한 번 실행할 때 확인할 게임 번호 수 (번호 1개 = API 1번, 랭크 스쿼드가 아니면 버려요)
  randomWindowHours: 48,   // 무작위 표본: 최근 몇 시간 안의 경기에서 고를지
  seedsPerRun: 120,      // 랭커 표본: 한 번 실행할 때 최근 경기를 살펴볼 상위 랭커 수
  pagesPerSeed: 1,       // 랭커 한 명당 최근 경기 목록을 몇 페이지까지 볼지
  gamesPerRun: 300,      // 랭커 표본: 한 번 실행할 때 새로 받을 경기 수 (경기 1판 = API 1번)
  keepPatches: 4,        // 보관할 패치 수 (오래된 패치부터 지워요)
  prevPatchTarget: 2000, // 지난 패치 경기가 이보다 적으면 한 번 실행에 최대 30%까지 지난 패치 경기도 받아요
  seedServers: [],       // 비우면 전체 상위 랭커. 예: [10, 17, 18] = 아시아 서버별 상위 랭커
  maxRunMinutes: 45,     // 이 시간이 넘으면 그때까지 모은 것만 저장하고 끝내요
  tiers: [               // 위에서부터 검사해요. RP 기준은 시즌마다 바뀔 수 있어요
    { name: '미스릴 이상', min: 7600 },
    { name: '메테오라이트', min: 6400 },
    { name: '다이아몬드', min: 5000 },
    { name: '플래티넘', min: 3600 },
    { name: '골드', min: 2400 },
    { name: '실버 이하', min: 0 },
  ],
};

// 숙련도 코드 (공식 문서 4.5)
const WEAPONS = {
  1: '글러브', 2: '톤파', 3: '방망이', 4: '채찍', 5: '투척', 6: '암기', 7: '활', 8: '석궁',
  9: '권총', 10: '돌격 소총', 11: '저격총', 13: '망치', 14: '도끼', 15: '단검', 16: '양손검',
  17: '폴암', 18: '쌍검', 19: '창', 20: '쌍절곤', 21: '레이피어', 22: '기타', 23: '카메라',
  24: '아르카나', 25: 'VF의수',
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
const sha = s => createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
const log = (...a) => console.log(...a);
function fail(text){ console.error('실패: ' + text); process.exit(1); }

if(Number(process.versions.node.split('.')[0]) < 18) fail('Node 18 이상이 필요해요.');
if(!KEY) fail('ER_API_KEY 환경변수가 비어 있어요. GitHub에서는 저장소 Settings > Secrets and variables > Actions에 ER_API_KEY를 넣어주세요.');

// ---------- API ----------
class ApiError extends Error {
  constructor(msg, { fatal = false, code = null, detail = '' } = {}){ super(msg); this.fatal = fatal; this.code = code; this.detail = detail || msg; }
}
let lastCall = 0, calls = 0;
async function api(p){
  for(let attempt = 0; ; attempt++){
    const wait = lastCall + GAP_MS - Date.now();
    if(wait > 0) await sleep(wait);
    lastCall = Date.now(); calls++;
    let res;
    try{
      res = await fetch(BASE + p, { headers: { 'x-api-key': KEY, accept: 'application/json' } });
    }catch(e){
      if(attempt < 3){ await sleep(2000 * (attempt + 1)); continue; }
      throw new ApiError(`${p}: 서버에 연결하지 못했어요 (${e.cause && e.cause.code || e.name})`, { fatal: true });
    }
    // 403/429 = 요청이 너무 많을 때도 와요 → 쉬었다가 다시
    if((res.status === 429 || res.status === 403 || res.status >= 500) && attempt < 3){
      const ra = Number(res.headers.get('retry-after'));
      log(`  ${p}: HTTP ${res.status}, 잠시 기다렸다가 다시 시도해요`);
      await sleep(ra > 0 ? Math.min(ra, 60) * 1000 : 3000 * (attempt + 1));
      continue;
    }
    if(res.status === 401) throw new ApiError(`${p}: HTTP 401 — API 키가 틀렸어요`, { fatal: true });
    if(res.status === 403 || res.status === 429) throw new ApiError(`${p}: HTTP ${res.status} — 키가 틀렸거나 요청이 너무 많아요`, { fatal: true });
    if(res.status >= 500) throw new ApiError(`${p}: HTTP ${res.status} — API 서버 오류`, { fatal: true });
    if(!res.ok) throw new ApiError(`${p}: HTTP ${res.status}`, { code: res.status, detail: `HTTP ${res.status}` });
    const body = await res.json();
    // 오류도 HTTP 200으로 오고 code만 다를 수 있어요
    const code = body && body.code !== undefined ? Number(body.code) : 200;
    if(code === 429 && attempt < 3){ await sleep(3000 * (attempt + 1)); continue; }
    if(code === 401 || code === 403 || code === 429) throw new ApiError(`${p}: code ${code} ${String(body.message || '').slice(0, 80)}`, { fatal: true, code });
    if(code !== 200) throw new ApiError(`${p}: code ${code} ${String(body.message || '').slice(0, 80)}`, { code, detail: `code ${code} ${String(body.message || '').slice(0, 80)}`.trim() });
    return body;
  }
}

// ---------- helpers ----------
const pick = (o, ...ks) => { for(const k of ks) if(o && o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k]; return undefined; };
const posNum = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
// the user id field has been renamed before (userNum -> uid), so accept the likely names
const UID_KEYS = ['uid', 'userUid', 'userId', 'userNum'];
const uidOf = o => (o && typeof o === 'object' && !Array.isArray(o)) ? pick(o, ...UID_KEYS) : undefined;
const uidFromLookup = u => uidOf(u && pick(u, 'user', 'userInfo', 'data')) || uidOf(u);
const fieldsOf = o => (o && typeof o === 'object') ? Object.keys(o).slice(0, 25).join(', ') : String(typeof o);
async function readJson(p, fallback){
  try{ return JSON.parse(await readFile(p, 'utf8')); }
  catch(e){ if(e.code === 'ENOENT') return fallback; throw new Error(`${path.relative(ROOT, p)}를 읽지 못했어요: ${e.message}`); }
}
async function* walk(dir){
  for(const e of await readdir(dir, { withFileTypes: true })){
    const p = path.join(dir, e.name);
    if(e.isDirectory()) yield* walk(p); else yield p;
  }
}
async function writeAtomic(file, text){
  if(text.includes(KEY)) throw new Error(`${path.relative(ROOT, file)}에 API 키가 들어갈 뻔해서 저장을 멈췄어요`);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file + '.tmp', text);
  await rename(file + '.tmp', file);
}

// patch key "10.1" = versionSeason.versionMajor (hotfixes = versionMinor are kept inside the same patch)
function patchKey(g){
  const major = pick(g, 'versionMajor');
  if(major === undefined) return null;
  const season = pick(g, 'versionSeason');
  return `${season !== undefined ? season : 's' + pick(g, 'seasonId')}.${major}`;
}
const patchNums = k => String(k).split('.').map(x => Number(String(x).replace(/\D/g, '')) || 0);
function comparePatch(a, b){ // newest first
  const x = patchNums(a), y = patchNums(b);
  for(let i = 0; i < Math.max(x.length, y.length); i++){ const d = (y[i] || 0) - (x[i] || 0); if(d) return d; }
  return 0;
}

// seen game ids: sorted, delta-encoded in base 36 to keep store/state.json small
function encodeIds(set){
  const nums = [...set].filter(Number.isSafeInteger).sort((a, b) => a - b);
  let prev = 0; const parts = [];
  for(const n of nums){ parts.push((n - prev).toString(36)); prev = n; }
  return parts.join(',');
}
function decodeIds(s){
  const set = new Set(); let prev = 0;
  if(typeof s === 'string' && s) for(const p of s.split(',')){ prev += parseInt(p, 36); set.add(prev); }
  return set;
}

// game id <-> start time, fitted on the seed players' recent games.
// Returns null unless ids clearly grow with time (then random ids can't be mapped to recent games).
function idClock(points){
  const p = points.filter(x => x.t > 0 && Number.isSafeInteger(x.id)).sort((a, b) => a.t - b.t || a.id - b.id);
  if(p.length < 20) return null;
  let up = 0;
  for(let i = 1; i < p.length; i++) if(p[i].id >= p[i - 1].id) up++;
  if(up / (p.length - 1) < 0.9) return null;
  const a = p[Math.floor(p.length * 0.05)], b = p[Math.floor(p.length * 0.95)];
  const rate = (b.id - a.id) / (b.t - a.t); // ids per ms
  if(!(rate > 0) || !Number.isFinite(rate)) return null;
  return { rate, maxId: Math.max(...p.map(x => x.id)), idAt: t => Math.round(b.id + (t - b.t) * rate) };
}

function loadConfig(raw){
  const c = { ...DEFAULTS };
  for(const k of Object.keys(DEFAULTS)) if(raw && raw[k] !== undefined) c[k] = raw[k];
  for(const k of ['randomProbesPerRun', 'randomWindowHours', 'seedsPerRun', 'pagesPerSeed', 'gamesPerRun', 'keepPatches', 'prevPatchTarget', 'maxRunMinutes']){
    const env = process.env[k.replace(/[A-Z]/g, m => '_' + m).toUpperCase()]; // SEEDS_PER_RUN, GAMES_PER_RUN ...
    if(env !== undefined && env !== '' && Number(env) >= 0) c[k] = Number(env);
    c[k] = Math.max(0, Math.floor(Number(c[k]) || 0));
  }
  c.keepPatches = Math.max(2, c.keepPatches);
  c.pagesPerSeed = Math.max(1, c.pagesPerSeed);
  c.randomWindowHours = Math.max(1, c.randomWindowHours);
  c.seedServers = (Array.isArray(c.seedServers) ? c.seedServers : []).map(Number).filter(n => n > 0);
  c.tiers = (Array.isArray(c.tiers) ? c.tiers : DEFAULTS.tiers)
    .filter(t => t && t.name && Number.isFinite(Number(t.min)))
    .map(t => ({ name: String(t.name), min: Number(t.min) }))
    .sort((a, b) => b.min - a.min);
  if(!c.tiers.length) c.tiers = DEFAULTS.tiers;
  return c;
}

// ---------- main ----------
async function main(){
  const started = Date.now();
  const now = new Date().toISOString();
  const cfg = loadConfig(await readJson(CONFIG, {}));
  const deadline = started + cfg.maxRunMinutes * 60000;
  const timeUp = () => Date.now() > deadline;
  const tierNames = [...cfg.tiers.map(t => t.name), '알 수 없음'];
  const tierSig = sha(JSON.stringify(cfg.tiers));

  let state = await readJson(STATE, null);
  if(!state || state.version !== VERSION) state = { version: VERSION, seedCursor: 0, meta: {}, patches: {} };
  if(state.tierSig && state.tierSig !== tierSig){
    log('티어 기준이 바뀌어서 지금까지 모은 집계를 비우고 새로 모아요.');
    state.patches = {};
  }
  state.tierSig = tierSig;

  log(`API: ${BASE}`);

  // 1. current season
  let seasonId = Number(process.env.SEASON_ID) || null, seasonName = null;
  if(!seasonId){
    const s = await api('/v2/data/Season');
    const rows = Array.isArray(s.data) ? s.data : [];
    const isCur = r => { const v = pick(r, 'isCurrent', 'IsCurrent', 'current'); return v === true || Number(v) === 1; };
    let cur = rows.find(isCur);
    if(!cur){ // fallback: the season whose period contains now
      const t = Date.now();
      cur = rows.find(r => { const a = Date.parse(pick(r, 'seasonStart', 'startDtm', 'start')), b = Date.parse(pick(r, 'seasonEnd', 'endDtm', 'end')); return a <= t && (!b || t < b); });
    }
    seasonId = Number(pick(cur, 'seasonID', 'seasonId', 'id', 'code'));
    seasonName = pick(cur, 'seasonName', 'name') || null;
    if(!seasonId) throw new Error('Season 테이블에서 현재 시즌을 찾지 못했어요. SEASON_ID 환경변수로 직접 지정할 수 있어요');
  }
  if(state.meta.seasonId && state.meta.seasonId !== seasonId){
    log(`시즌이 바뀌었어요 (${state.meta.seasonId} → ${seasonId}). 새 시즌 집계를 시작해요.`);
    state.patches = {}; state.seedCursor = 0;
  }
  state.meta.seasonId = seasonId;
  if(seasonName) state.meta.seasonName = seasonName;
  log(`  시즌: ${seasonId}${seasonName ? ' (' + seasonName + ')' : ''}`);

  // 2. Korean character names (the language file itself needs no key; only re-read when its address changes)
  try{
    const l = await api('/v1/l10n/Korean');
    const l10nPath = l && l.data && l.data.l10Path;
    if(typeof l10nPath !== 'string' || !/^https?:\/\//i.test(l10nPath)) throw new Error('언어 파일 주소(l10Path)가 없어요');
    const l10nId = sha(l10nPath);
    if(state.meta.l10nId !== l10nId || !state.meta.names){
      const res = await fetch(l10nPath);
      if(!res.ok) throw new Error(`언어 파일: HTTP ${res.status}`);
      const text = (await res.text()).replace(/^\uFEFF/, '');
      const names = {};
      for(const line of text.split(/\r?\n/)){
        const i = line.indexOf('┃'); if(i < 0) continue;
        const m = /^Character\/Name\/(\d+)$/.exec(line.slice(0, i).trim());
        if(m) names[m[1]] = line.slice(i + 1).replace(/<[^>]+>/g, '').trim();
      }
      if(!Object.keys(names).length) throw new Error('언어 파일에서 캐릭터 이름을 찾지 못했어요');
      state.meta.names = names; state.meta.l10nId = l10nId;
      log(`  캐릭터 이름: ${Object.keys(names).length}개 새로 받음`);
    } else log('  캐릭터 이름: 그대로');
  }catch(e){
    if(e.fatal) throw
