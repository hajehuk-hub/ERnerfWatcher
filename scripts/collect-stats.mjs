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
  seasonLabel: '',       // 정규 시즌 번호 (예: '13'). API의 시즌 이름(Season22)은 정규 시즌 번호와 달라서 직접 적어요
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

// patch key "13.3" = season.versionMajor (hotfixes = versionMinor are kept inside the same patch).
// Games may come without versionSeason; then seasonLabel from config/collect.json is used
// (the API's season name, e.g. "Season22", is not the regular season number).
let SEASON_LABEL = null;
function patchKey(g){
  const major = pick(g, 'versionMajor');
  if(major === undefined) return null;
  const season = pick(g, 'versionSeason');
  return `${season !== undefined ? season : (SEASON_LABEL || 's' + pick(g, 'seasonId'))}.${major}`;
}
// merge patch b into a (used when a patch key is renamed)
function mergePatch(a, b){
  for(const f of ['agg', 'tierSource', 'sources']) a[f] = a[f] || {};
  for(const [k, v] of Object.entries(b.agg || {})){ const t = a.agg[k] || (a.agg[k] = [0, 0, 0, 0, 0, 0, 0]); v.forEach((x, i) => t[i] += x); }
  a.games += b.games || 0; a.players += b.players || 0;
  for(const f of ['tierSource', 'sources']) for(const [k, v] of Object.entries(b[f] || {})) a[f][k] = (a[f][k] || 0) + v;
  if(b.from && (!a.from || b.from < a.from)) a.from = b.from;
  if(b.to && (!a.to || b.to > a.to)) a.to = b.to;
  a.minors = [...new Set([...(a.minors || []), ...(b.minors || [])])].sort((x, y) => x - y);
  a.seen = encodeIds(new Set([...decodeIds(a.seen), ...decodeIds(b.seen)]));
  return a;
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

// game id <-> start time, fitted on the seed players' recent RANKED games only
// (other modes use other id ranges on this API). ok=false unless ids clearly grow with time.
function idClock(points){
  const p = points.filter(x => x.t > 0 && Number.isSafeInteger(x.id)).sort((a, b) => a.t - b.t || a.id - b.id);
  let up = 0;
  for(let i = 1; i < p.length; i++) if(p[i].id >= p[i - 1].id) up++;
  const info = { ok: false, n: p.length, upRatio: p.length > 1 ? up / (p.length - 1) : 0 };
  if(p.length < 20 || info.upRatio < 0.9) return info;
  const a = p[Math.floor(p.length * 0.05)], b = p[Math.floor(p.length * 0.95)];
  const rate = (b.id - a.id) / (b.t - a.t); // ids per ms
  if(!(rate > 0) || !Number.isFinite(rate)) return info;
  return { ...info, ok: true, rate, maxId: Math.max(...p.map(x => x.id)), idAt: t => Math.round(b.id + (t - b.t) * rate) };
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
  c.seasonLabel = String(process.env.SEASON_LABEL || c.seasonLabel || '').trim().replace(/[^\w-]/g, '');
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
    if(cfg.seasonLabel) log(`  config/collect.json의 seasonLabel이 아직 '${cfg.seasonLabel}'이에요. 새 정규 시즌 번호로 바꿔 주세요.`);
    state.patches = {}; state.seedCursor = 0;
  }
  state.meta.seasonId = seasonId;
  if(seasonName) state.meta.seasonName = seasonName;
  const nameNum = (/(\d+)/.exec(String(state.meta.seasonName || '')) || [])[1] || null;
  SEASON_LABEL = cfg.seasonLabel || nameNum;
  const seasonShown = cfg.seasonLabel ? `정규 시즌 ${cfg.seasonLabel}` : (state.meta.seasonName || null);
  log(`  시즌: ${seasonId}${seasonName ? ' (' + seasonName + ')' : ''}${cfg.seasonLabel ? ` → 페이지에는 '${seasonShown}', 패치는 ${cfg.seasonLabel}.x로 표시` : ' · config/collect.json에 seasonLabel(정규 시즌 번호)을 적으면 패치 이름이 맞게 나와요'}`);
  // earlier runs keyed patches as "s43.3" or by the API season name ("22.3"): rename them to "13.3"
  if(SEASON_LABEL){
    const olds = [`s${seasonId}.`, ...(nameNum && nameNum !== SEASON_LABEL ? [`${nameNum}.`] : [])];
    for(const k of Object.keys(state.patches)){
      const pre = olds.find(o => k.startsWith(o));
      if(!pre) continue;
      const nk = `${SEASON_LABEL}.${k.slice(pre.length)}`;
      const P = state.patches[k];
      for(const f of ['tierSource', 'sources']) P[f] = P[f] || {};
      state.patches[nk] = state.patches[nk] ? mergePatch(state.patches[nk], P) : P;
      delete state.patches[k];
    }
  }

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
    if(e.fatal) throw e;
    log(`  캐릭터 이름은 이번엔 건너뛰어요 (${e.message})`);
  }

  // 2b. full roster, so characters nobody picked this patch still show up on the page ("기록 없음")
  let roster = Array.isArray(state.meta.roster) ? state.meta.roster : null;
  try{
    const c = await api('/v2/data/Character');
    const codes = (Array.isArray(c.data) ? c.data : []).map(r => Number(pick(r, 'code', 'characterNum', 'id'))).filter(n => n > 0);
    if(codes.length){ roster = [...new Set(codes)].sort((a, b) => a - b); state.meta.roster = roster; }
    log(`  실험체 목록: ${roster ? roster.length + '명' : '없음'}`);
  }catch(e){
    if(e.fatal) throw e;
    log(`  실험체 목록은 이번엔 건너뛰어요 (${e.message})`);
  }

  // 3. seed players: top ranks (squad)
  const seedMap = new Map();
  const addSeeds = list => { for(const r of list || []){ const nick = pick(r, 'nickname'); const uid = uidOf(r); const id = uid || nick; if(id && !seedMap.has(id)) seedMap.set(id, { uid: uid || null, nickname: nick || null, mmr: posNum(pick(r, 'mmr')) }); } };
  const topBody = await api(`/v1/rank/top/${seasonId}/3`);
  const topList = topBody.topRanks;
  // field names only (no nicknames or ids), to check the response shape in the public Actions log
  log(`  (확인용) 랭커 목록 필드: ${Array.isArray(topList) && topList.length ? fieldsOf(topList[0]) : '목록 없음 / 응답 필드: ' + fieldsOf(topBody)}`);
  addSeeds(topList);
  for(const sv of cfg.seedServers){
    try{ addSeeds((await api(`/v1/rank/top/${seasonId}/3/${sv}`)).topRanks); }
    catch(e){ if(e.fatal) throw e; log(`  서버 ${sv} 랭커 목록은 건너뛰어요 (${e.message})`); }
  }
  const seeds = [...seedMap.values()];
  if(!seeds.length) throw new Error('상위 랭커 목록이 비어 있어요');
  const start = (state.seedCursor || 0) % seeds.length;
  const batch = [];
  for(let i = 0; i < Math.min(cfg.seedsPerRun, seeds.length); i++) batch.push(seeds[(start + i) % seeds.length]);
  state.seedCursor = (start + batch.length) % seeds.length;
  log(`  상위 랭커 ${seeds.length}명 중 ${start + 1}번째부터 ${batch.length}명을 살펴봐요 (uid가 바로 있는 랭커 ${seeds.filter(x => x.uid).length}명)`);

  // seen sets, decoded once
  const seen = {};
  for(const [k, p] of Object.entries(state.patches)) seen[k] = decodeIds(p.seen);
  const isSeen = (pk, id) => !!(seen[pk] && seen[pk].has(id));
  const seenAny = id => Object.values(seen).some(set => set.has(id));
  const rankedSquad = g => g && Number(g.matchingMode) === 3 && Number(g.matchingTeamMode) === 3 && Number(g.seasonId) === seasonId;
  // rows from /v1/games/{id}: same check, but a missing seasonId is accepted
  const rankedRow = g => g && Number(g.matchingMode) === 3 && Number(g.matchingTeamMode) === 3 && (g.seasonId === undefined || g.seasonId === null || Number(g.seasonId) === seasonId);
  // what kind of games the filters threw away (mode/team/season only), for the log
  const kindOf = g => g ? `모드${g.matchingMode}·팀${g.matchingTeamMode}·시즌${g.seasonId}` : '빈 응답';
  const tally = (m, k) => m.set(k, (m.get(k) || 0) + 1);
  const topOf = m => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k}=${v}`).join(', ');
  const randomKinds = new Map(), seedKinds = new Map();

  // 4. recent games of each seed -> candidate ranked squad games, plus (game id, start time) pairs for the id clock
  const cands = new Map(), clockPts = [];
  let seedFail = 0, seedDone = 0, stopReason = null; // stopReason: 키 오류·요청 과다 등으로 중간에 멈춘 이유
  let shownLookup = false, shownGames = false, rawPath = false;
  for(const s of batch){
    if(timeUp()) { log('  시간이 다 돼서 랭커 살펴보기를 멈춰요'); break; }
    let stage = '닉네임으로 uid 찾기';
    try{
      let uid = s.uid;
      if(!uid){
        const u = await api(`/v1/user/nickname?query=${encodeURIComponent(s.nickname)}`);
        if(!shownLookup){ shownLookup = true; log(`  (확인용) 닉네임 조회 응답 필드: ${fieldsOf(u)} / user 필드: ${fieldsOf(u && u.user)}`); }
        uid = uidFromLookup(u);
        if(!uid) throw new ApiError('uid 없음', { detail: '응답에 uid가 없어요' });
      }
      stage = '최근 경기 목록';
      let next = null;
      for(let page = 0; page < cfg.pagesPerSeed; page++){
        const q = next != null ? `?next=${encodeURIComponent(next)}` : '';
        const path1 = `/v1/user/games/uid/${encodeURIComponent(uid)}${q}`, path2 = `/v1/user/games/uid/${encodeURI(String(uid))}${q}`;
        let r;
        try{ r = await api(rawPath ? path2 : path1); }
        catch(e){
          // some gateways refuse an encoded "/" or "=" in the path: try the id as is, once, and keep using it if it works
          if(e.fatal || rawPath || path1 === path2) throw e;
          r = await api(path2); rawPath = true;
          log('  (확인용) uid를 그대로 넣은 주소가 통해서 그 방식으로 계속해요');
        }
        if(!shownGames){
          shownGames = true;
          const g0 = (r.userGames || [])[0];
          log(g0 ? `  (확인용) 첫 경기: matchingMode=${g0.matchingMode} matchingTeamMode=${g0.matchingTeamMode} seasonId=${g0.seasonId} versionSeason=${g0.versionSeason} versionMajor=${g0.versionMajor} gameId 형식=${typeof g0.gameId} startDtm=${g0.startDtm}`
                 : `  (확인용) 최근 경기 목록이 비어 있어요. 응답 필드: ${fieldsOf(r)}`);
        }
        for(const g of r.userGames || []){
          const id = Number(g.gameId), t = Date.parse(g.startDtm) || 0;
          if(!rankedSquad(g)) continue; // 랭크 스쿼드만
          if(Number.isSafeInteger(id) && t) clockPts.push({ id, t }); // ranked games only: other modes use other id ranges
          const pk = patchKey(g);
          if(!pk || !Number.isSafeInteger(id) || cands.has(id) || isSeen(pk, id)) continue;
          cands.set(id, { id, pk, t, seedMmr: s.mmr });
        }
        next = r.next;
        if(next === undefined || next === null || next === '') break;
      }
      seedDone++;
    }catch(e){
      if(e.fatal){ stopReason = e.message; break; }
      seedFail++; // 닉네임이 바뀌었거나 기록이 없는 랭커는 건너뛰어요
      if(seedFail <= 3) log(`  (확인용) 랭커 건너뜀 ${seedFail}: ${stage} 단계 — ${e.detail || e.message}`);
    }
  }
  log(`  랭커 ${seedDone}명 확인${seedFail ? ` · ${seedFail}명 건너뜀` : ''} · 아직 안 센 랭크 경기 ${cands.size}판 발견`);

  // keep only the newest patches
  const allPatches = [...new Set([...Object.keys(state.patches), ...[...cands.values()].map(c => c.pk)])].sort(comparePatch);
  const keep = new Set(allPatches.slice(0, cfg.keepPatches));
  const newest = allPatches[0];
  const patchOk = pk => keep.has(pk) || !newest || comparePatch(pk, newest) < 0;

  // 5. counting
  const ensure = pk => {
    const P = state.patches[pk] || (state.patches[pk] = { games: 0, players: 0, from: null, to: null, minors: [], tierSource: {}, sources: {}, agg: {}, seen: '' });
    P.tierSource = { before: 0, avg: 0, seed: 0, lobby: 0, none: 0, ...P.tierSource };
    P.sources = { random: 0, seed: 0, ...P.sources };
    if(!seen[pk]) seen[pk] = new Set();
    return P;
  };
  const added = { random: 0, seed: 0 };
  let rowsAdded = 0;
  // fallbackMmr: the seed player's RP (seed games) or one participant's current RP (random games)
  function addGame(pk, id, rows, fallbackMmr, fallbackSrc, source){
    const P = ensure(pk);
    let used = 0;
    for(const u of rows){
      const ch = Number(u.characterNum), rank = Number(u.gameRank), gain = Number(u.mmrGain);
      if(!(ch > 0) || !(rank > 0) || !Number.isFinite(gain)) continue;
      const w = Number(u.bestWeapon) || 0;
      // tier: RP before the game (only some keys get it) -> team average RP -> fallback
      let mmr = posNum(u.mmrBefore), src = 'before';
      if(mmr === null){ mmr = posNum(u.mmrAvg); src = 'avg'; }
      if(mmr === null){ mmr = posNum(fallbackMmr); src = fallbackSrc; }
      if(mmr === null) src = 'none';
      P.tierSource[src]++;
      let tier = mmr === null ? cfg.tiers.length : cfg.tiers.findIndex(t => mmr >= t.min);
      if(tier < 0) tier = cfg.tiers.length;
      const key = `${tier}|${ch}|${w}`;
      const a = P.agg[key] || (P.agg[key] = [0, 0, 0, 0, 0, 0, 0]);
      a[0]++;                                         // 판수
      a[1] += gain;                                   // RP 합
      a[2] += gain * gain;                            // RP 제곱합 (편차 계산용)
      if(u.victory === true || Number(u.victory) === 1 || rank === 1) a[3]++; // 1위
      if(rank <= 3) a[4]++;                           // TOP 3
      a[5] += rank;                                   // 순위 합
      if(gain > 0) a[6]++;                            // RP를 얻은 판
      used++;
    }
    if(!used) return 0;
    seen[pk].add(id);
    P.games++; P.players += used; P.sources[source]++;
    const t = Date.parse(rows[0].startDtm);
    if(t){ const iso = new Date(t).toISOString(); if(!P.from || iso < P.from) P.from = iso; if(!P.to || iso > P.to) P.to = iso; }
    const minor = pick(rows[0], 'versionMinor');
    if(minor !== undefined && !P.minors.includes(Number(minor))){ P.minors.push(Number(minor)); P.minors.sort((a, b) => a - b); }
    added[source]++; rowsAdded += used;
    return used;
  }

  // a random game has no seed player, so when the API hides both mmrBefore and mmrAvg,
  // look up the current RP of one participant (nickname -> uid -> rank). Matchmaking keeps lobbies close in RP.
  const mmrCache = new Map();
  async function lobbyMmr(rows){
    const nicks = [...new Set(rows.map(r => pick(r, 'nickname')).filter(Boolean))];
    for(let tries = 0; tries < 2 && nicks.length; tries++){
      const nick = nicks.splice(Math.floor(Math.random() * nicks.length), 1)[0];
      if(mmrCache.has(nick)){ const m = mmrCache.get(nick); if(m) return m; continue; }
      try{
        const u = await api(`/v1/user/nickname?query=${encodeURIComponent(nick)}`);
        const uid = uidFromLookup(u);
        let m = null;
        if(uid){
          const rk = await api(`/v1/rank/uid/${encodeURIComponent(uid)}/${seasonId}/3`);
          m = posNum(pick(rk && rk.userRank, 'mmr'));
        }
        mmrCache.set(nick, m);
        if(m) return m;
      }catch(e){
        if(e.fatal) throw e;
        mmrCache.set(nick, null);
      }
    }
    return null;
  }

  // 5a. random sample: random game ids from the last randomWindowHours
  const clock = idClock(clockPts);
  let probes = 0, hitOther = 0, miss = 0, lookups = 0;
  if(!stopReason && cfg.randomProbesPerRun > 0){
    log(`  (확인용) 번호-시간 맞춤: 랭크 경기 ${clock.n}개 · 시간 순서대로 번호가 커진 비율 ${Math.round(clock.upRatio * 100)}%`);
    if(!clock.ok) log('  무작위 표본: 게임 번호가 시간 순서로 늘어나는지 확인하지 못해서 이번엔 건너뛰어요');
    else {
      const hi = clock.maxId;
      const lo = Math.max(1, Math.min(hi - 1, clock.idAt(Date.now() - cfg.randomWindowHours * 3600e3)));
      const tried = new Set();
      for(let guard = 0; probes < cfg.randomProbesPerRun && guard < cfg.randomProbesPerRun * 20; guard++){
        if(timeUp()) { log('  시간이 다 돼서 무작위 표본을 멈춰요'); break; }
        const id = lo + Math.floor(Math.random() * (hi - lo + 1));
        if(tried.has(id)) continue;
        tried.add(id);
        if(seenAny(id)) continue;
        probes++;
        let rows;
        try{ rows = (await api(`/v1/games/${id}`)).userGames || []; }
        catch(e){
          if(e.fatal){ stopReason = e.message; break; }
          miss++; continue; // 없는 번호, 아직 진행 중인 경기 등
        }
        if(!rows.length){ miss++; continue; }
        if(!rankedRow(rows[0])){ hitOther++; tally(randomKinds, kindOf(rows[0])); continue; }
        const pk = patchKey(rows[0]);
        if(!pk || !patchOk(pk) || isSeen(pk, id)){ hitOther++; tally(randomKinds, `랭크·패치 ${pk}`); continue; }
        rows = rows.filter(rankedRow);
        let lob = null;
        if(rows.every(u => posNum(u.mmrBefore) === null && posNum(u.mmrAvg) === null)){
          try{ lob = await lobbyMmr(rows); lookups++; }
          catch(e){ stopReason = e.message; break; }
        }
        if(!addGame(pk, id, rows, lob, 'lobby', 'random')) miss++;
      }
      log(`  무작위 표본: 게임 번호 ${probes}개 확인 → 랭크 스쿼드 ${added.random}판 추가 · 다른 모드/지난 패치 ${hitOther} · 없는 번호 ${miss}${lookups ? ` · 티어 확인용 조회 ${lookups}판` : ''}`);
      log(`  (확인용) 무작위 번호 범위 ${lo}~${hi} (약 ${Math.round((hi - lo) / cfg.randomWindowHours)}개/시간) · 걸러진 경기 종류: ${topOf(randomKinds) || '없음'}`);
    }
  }

  // 5b. seed sample: newest games first. If an older patch still has few games (e.g. right after the
  //     first setup), up to 30% goes to it, so the page has something to compare the current patch with.
  const sorted = [...cands.values()].filter(c => keep.has(c.pk)).sort((a, b) => comparePatch(a.pk, b.pk) || b.t - a.t);
  const fresh = sorted.filter(c => c.pk === newest);
  const older = sorted.filter(c => c.pk !== newest && ((state.patches[c.pk] || {}).games || 0) < cfg.prevPatchTarget);
  const olderTake = Math.min(older.length, Math.floor(cfg.gamesPerRun * 0.3));
  const freshTake = Math.min(fresh.length, cfg.gamesPerRun - olderTake);
  const queue = [...fresh.slice(0, freshTake), ...older.slice(0, cfg.gamesPerRun - freshTake)];
  let gameFail = 0;
  for(const c of stopReason ? [] : queue){
    if(timeUp()) { log('  시간이 다 돼서 랭커 경기 받기를 멈춰요'); break; }
    if(isSeen(c.pk, c.id)) continue; // 무작위 표본에서 이미 셈
    let rows;
    try{
      const r = await api(`/v1/games/${c.id}`);
      const all = r.userGames || [];
      rows = all.filter(rankedRow);
      if(!rows.length) tally(seedKinds, kindOf(all[0]));
    }catch(e){
      if(e.fatal){ stopReason = e.message; break; }
      gameFail++; continue;
    }
    if(!rows.length || !addGame(c.pk, c.id, rows, c.seedMmr, 'seed', 'seed')) gameFail++;
  }
  log(`  랭커 표본: 새 경기 ${added.seed}판 추가${gameFail ? ` · ${gameFail}판 실패` : ''} · 이번에 센 기록 ${rowsAdded}개`);
  if(seedKinds.size) log(`  (확인용) 랭커 경기인데 걸러진 경기 종류: ${topOf(seedKinds)}`);

  const gamesAdded = added.random + added.seed;
  // stopped by a key/limit error: keep what was counted so far, fail only if nothing was counted
  if(stopReason && !gamesAdded) throw new Error(stopReason);
  if(stopReason) log(`  경고: 중간에 멈췄어요 (${stopReason}). 그때까지 센 ${gamesAdded}판은 저장해요.`);

  // drop old patches
  const finalKeep = new Set(Object.keys(state.patches).sort(comparePatch).slice(0, cfg.keepPatches));
  for(const k of Object.keys(state.patches)) if(!finalKeep.has(k)) delete state.patches[k];
  for(const [k, p] of Object.entries(state.patches)) p.seen = encodeIds(seen[k] || new Set());

  // 6. public stats file (no seen ids, no seed names)
  const order = Object.keys(state.patches).sort(comparePatch);
  const usedChars = new Set();
  const patches = order.map(k => {
    const p = state.patches[k];
    const rows = Object.entries(p.agg).map(([key, a]) => {
      const [tier, ch, w] = key.split('|').map(Number);
      usedChars.add(String(ch));
      return [tier, ch, w, ...a];
    }).sort((x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2]);
    return { key: k, games: p.games, players: p.players, from: p.from, to: p.to, minors: p.minors, sources: p.sources || { random: 0, seed: p.games }, tierSource: p.tierSource, rows };
  });
  const characters = {};
  const names = state.meta.names || {};
  for(const c of [...new Set([...usedChars, ...(roster || []).map(String)])].sort((a, b) => a - b)) characters[c] = names[c] || `캐릭터 ${c}`;

  const prev = await readJson(OUT, null);
  const content = { season: { id: seasonId, name: seasonShown, apiName: state.meta.seasonName || null }, tiers: tierNames, tierMins: [...cfg.tiers.map(t => t.min), null], roster: roster || null, characters, weapons: WEAPONS, patches };
  const contentHash = sha(JSON.stringify(content));
  const changed = !prev || prev.contentHash !== contentHash;
  const stats = {
    format: 'er-nerf-watch', version: VERSION,
    updatedAt: changed ? now : prev.updatedAt,
    checkedAt: now,
    contentHash,
    rowFields: ['tier', 'character', 'weapon', 'games', 'rpSum', 'rpSqSum', 'wins', 'top3', 'rankSum', 'rpPlus'],
    sample: '최근 랭크 스쿼드 경기(무작위 + 상위 랭커 경기)의 참가자 전원',
    ...content,
  };

  state.updatedAt = now;
  await writeAtomic(STATE, JSON.stringify(state));
  const json = JSON.stringify(stats);
  await writeAtomic(OUT, json);
  for await (const f of walk(SITE)){
    if((await readFile(f, 'utf8')).includes(KEY)) throw new Error(`${path.relative(ROOT, f)}에 API 키가 들어 있어요. 이 파일을 공개하면 안 돼요`);
  }
  const total = patches.reduce((s, p) => s + p.games, 0);
  log(`${changed ? '저장했어요' : '새로 센 경기가 없어요'}: site/data/stats.json (${Math.round(json.length / 1024)}KB) · 패치 ${patches.map(p => `${p.key}=${p.games}판`).join(', ') || '없음'} · 누적 ${total}판 · API 호출 ${calls}번 · ${Math.round((Date.now() - started) / 1000)}초`);
}

main().catch(e => fail(e.message));
