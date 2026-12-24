#!/usr/bin/env node
// Builds site/data/stats.json for the nerf watch page from the Eternal Return Open API.
//
// How it collects: game ids grow with time and all modes share one sequence. Each run walks the ids one by one
// from where the last run stopped (state.sweep.next) through /v1/games/{gameId}, which returns every participant,
// and counts the ranked squad games. It stops at games that started less than finishDelayMinutes ago, because
// those may still be running and have no result yet. If time runs out first (busy hours), the next run simply
// continues from the saved id, so nothing is skipped or counted twice.
// Totals are kept per patch (season.versionMajor), tier, character and weapon.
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
const PAST = path.join(ROOT, 'config', 'past-patches.json');
const BASE = (process.env.ER_API_BASE || 'https://open-api.bser.io').replace(/\/+$/, '');
const KEY = (process.env.ER_API_KEY || '').trim();
const GAP_MS = Number(process.env.ER_API_GAP_MS ?? 1100);

const DEFAULTS = {
  seasonLabel: '',       // 정규 시즌 번호 (예: '13'). API의 시즌 이름(Season22)은 정규 시즌 번호와 달라서 직접 적어요
  finishDelayMinutes: 30, // 시작한 지 이만큼 지난 경기까지만 훑어요 (아직 진행 중인 경기는 다음 실행에서)
  startHoursBack: 3,     // 처음 시작할 때 몇 시간 전 경기부터 훑을지
  maxBacklogHours: 48,   // 이보다 오래 멈춰 있었으면 밀린 경기를 건너뛰고 최근부터 다시 시작해요
  keepPatches: 4,        // 보관할 패치 수 (오래된 패치부터 지워요)
  maxRunMinutes: 25,     // 이 시간이 넘으면 그때까지 모은 것만 저장하고, 다음 실행이 이어서 훑어요
  replaysPerPick: 10,    // IN1000 우승 리플레이(게임 ID)를 실험체+무기마다 최근 몇 판씩 남길지 (0이면 안 모아요)
  replayNicknames: false, // 우승자 닉네임도 같이 공개할지. 약관(식별 가능한 정보 공개 금지)에 괜찮은지 확인한 뒤에만 켜요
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
// New character skins named in an official patch note, e.g. "**다인 시셀라 (희귀)** 스킨이 출시됩니다".
// A skin is "<words> <character name> (<grade>)"; names = { code: Korean name }. Returns [[character, skin name, grade]].
const squash = s => String(s).replace(/\s+/g, '');
function findSkins(html, names){
  const ent = s => s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  let t = String(html).replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, m => /스킨|\\uc2a4/i.test(m) ? m : ' ');
  t = t.replace(/\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\[nrt]/g, '\n').replace(/\\\//g, '/').replace(/\\"/g, '"');
  t = ent(t); if(/&lt;|&#/.test(t)) t = ent(t);          // the body can sit in the page as escaped text
  t = t.replace(/<\/?(?:b|strong)\b[^>]*>|\*\*/gi, '\u0001').replace(/<\/?(?:span|em|i|u|a|font)\b[^>]*>/gi, '').replace(/<[^>]+>/g, '\n').replace(/[\u00a0\u200b]/g, ' ');
  const chars = Object.entries(names).filter(([c, n]) => Number(c) > 0 && n).map(([c, n]) => [Number(c), squash(n)]).sort((a, b) => b[1].length - a[1].length);
  const out = new Map();
  for(const m of t.matchAll(/([^()\[\]<>{}"“”,\n\u0001:]{3,60})[\s\u0001]*[(（]\s*(?:신규\s*)?(신화|전설|영웅|희귀|고급|일반)(?:\s*등급)?\s*[)）]/g)){
    const name = m[1].replace(/^.*스킨\s+/, '').replace(/^[\s\-–•·*]+/, '').replace(/\s+/g, ' ').trim().slice(-40), flat = squash(name);
    // the character name has to be the last words, on its own: "하이틴 피스 칼라" yes, "...버니아" for 니아 no
    const hit = chars.find(([, n]) => {
      if(!flat.endsWith(n)) return false;
      let i = name.length, left = n.length; while(left > 0) if(!/\s/.test(name[--i])) left--;
      return i > 0 && /\s/.test(name[i - 1]);
    });
    if(!hit) continue;
    out.set(`${hit[0]}|${flat}`, [hit[0], name, m[2]]);
  }
  return [...out.values()].slice(0, 30);
}

function mergePatch(a, b){
  for(const f of ['agg', 'tierSource', 'sources']) a[f] = a[f] || {};
  for(const [k, v] of Object.entries(b.agg || {})){ const t = a.agg[k] || (a.agg[k] = [0, 0, 0, 0, 0, 0, 0]); v.forEach((x, i) => t[i] += x); }
  a.games += b.games || 0; a.players += b.players || 0;
  for(const f of ['tierSource', 'sources']) for(const [k, v] of Object.entries(b[f] || {})) a[f][k] = (a[f][k] || 0) + v;
  if(b.items && !a.items) a.items = b.items;
  else if(b.items){
    for(const [k, t] of Object.entries(b.items.tiers || {})){
      const x = a.items.tiers[k] || (a.items.tiers[k] = { n: 0, w: {}, it: {} });
      x.n += t.n;
      for(const [w, n] of Object.entries(t.w)) x.w[w] = (x.w[w] || 0) + n;
      for(const [c, v] of Object.entries(t.it)){ const y = x.it[c] || (x.it[c] = [0, 0]); y[0] += v[0]; y[1] += v[1]; }
    }
    a.items.days = a.items.days || {};
    for(const [d, by] of Object.entries(b.items.days || {})) for(const [k, t] of Object.entries(by)){
      const D = a.items.days[d] || (a.items.days[d] = {}), x = D[k] || (D[k] = { n: 0, it: {} });
      x.n += t.n; for(const [c, n] of Object.entries(t.it)) x.it[c] = (x.it[c] || 0) + n;
    }
  }
  for(const [ch, by] of Object.entries(b.skins || {})){ const x = (a.skins = a.skins || {})[ch] || (a.skins[ch] = {}); for(const [c, n] of Object.entries(by)) x[c] = (x[c] || 0) + n; }
  if(b.wins){ a.wins = a.wins || {}; for(const [k, v] of Object.entries(b.wins)) a.wins[k] = [...(a.wins[k] || []), ...v]; }
  if(b.top){
    if(!a.top) a.top = b.top;
    else {
      for(const [k, v] of Object.entries(b.top.agg)){ const t = a.top.agg[k] || (a.top.agg[k] = [0, 0, 0, 0, 0, 0, 0]); v.forEach((x, i) => t[i] += x); }
      a.top.games += b.top.games; a.top.players += b.top.players;
      if(b.top.from < a.top.from) a.top.from = b.top.from;
      if(b.top.to > a.top.to) a.top.to = b.top.to;
    }
  }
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
// used only to pick the very first id. ok=false unless ids clearly grow with time.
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
  for(const k of ['finishDelayMinutes', 'startHoursBack', 'maxBacklogHours', 'keepPatches', 'maxRunMinutes']){
    const env = process.env[k.replace(/[A-Z]/g, m => '_' + m).toUpperCase()]; // MAX_RUN_MINUTES ...
    if(env !== undefined && env !== '' && Number(env) >= 0) c[k] = Number(env);
    c[k] = Math.max(0, Math.floor(Number(c[k]) || 0));
  }
  c.replaysPerPick = Math.min(30, Math.max(0, Math.floor(Number(c.replaysPerPick) || 0)));
  c.replayNicknames = c.replayNicknames === true;
  c.keepPatches = Math.max(2, c.keepPatches);
  c.finishDelayMinutes = Math.max(25, c.finishDelayMinutes);
  c.startHoursBack = Math.max(1, c.startHoursBack);
  c.maxBacklogHours = Math.max(6, c.maxBacklogHours);
  c.tiers = (Array.isArray(c.tiers) ? c.tiers : DEFAULTS.tiers)
    .filter(t => t && t.name && Number.isFinite(Number(t.min)))
    .map(t => ({ name: String(t.name), min: Number(t.min) }))
    .sort((a, b) => b.min - a.min);
  if(!c.tiers.length) c.tiers = DEFAULTS.tiers;
  c.seasonLabel = String(process.env.SEASON_LABEL || c.seasonLabel || '').trim().replace(/[^\w-]/g, '');
  return c;
}

// ---------- main ----------
// Before a patch leaves the running totals, keep its counts in state.archive (not on the page):
// a season change used to delete them, and collecting them again would take weeks.
function archive(state, keys){
  const A = state.archive || (state.archive = {});
  for(const k of keys){
    const p = state.patches[k]; if(!p || !(p.games >= 300)) continue;
    const name = A[k] ? `${k}@${p.to || Date.now()}` : k;
    A[name] = { season: state.meta.seasonId || null, games: p.games, players: p.players, from: p.from, to: p.to, agg: p.agg, top: p.top || null, skins: ((state.meta.skins || {})[k] || {}).list || [] };
  }
  const all = Object.keys(A).sort((a, b) => String(A[a].to).localeCompare(String(A[b].to)));
  for(const k of all.slice(0, Math.max(0, all.length - 12))) delete A[k];   // about 40KB each
}

async function main(){
  const started = Date.now();
  const now = new Date().toISOString();
  const cfg = loadConfig(await readJson(CONFIG, {}));
  const deadline = started + cfg.maxRunMinutes * 60000;
  const timeUp = () => Date.now() > deadline;
  const tierNames = [...cfg.tiers.map(t => t.name), '알 수 없음'];
  const tierSig = sha(JSON.stringify(cfg.tiers));

  let state = await readJson(STATE, null);
  if(!state || state.version !== VERSION) state = { version: VERSION, meta: {}, patches: {} };
  if(state.tierSig && state.tierSig !== tierSig){
    log('티어 기준이 바뀌어서 지금까지 모은 집계를 비우고 새로 모아요.');
    archive(state, Object.keys(state.patches)); state.patches = {};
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
    archive(state, Object.keys(state.patches)); state.patches = {};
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

  // 1b. counts of past patches from config/past-patches.json: put in once per version of the file, never over the patch being played
  const past = await readJson(PAST, null), pastId = past && past.patches ? sha(JSON.stringify(past.patches)) : null;
  if(pastId && state.meta.pastId !== pastId){
    const newest = Object.keys(state.patches).sort(comparePatch)[0], put = [];
    for(const [k, p] of Object.entries(past.patches)){
      if(!newest || k === newest || k.split('.')[0] !== newest.split('.')[0] || comparePatch(newest, k) > 0 || !(p.games > 0)) continue;
      const old = state.patches[k] || { minors: [0], seen: '' };
      state.patches[k] = { ...old, games: p.games, players: p.players, from: p.from, to: p.to, sources: p.sources, tierSource: p.tierSource, agg: p.agg, top: p.top || old.top || null };
      put.push(`${k} ${p.games}판`);
    }
    if(newest){ state.meta.pastId = pastId; log(`  지난 패치 집계를 넣었어요: ${put.join(', ') || '넣을 것 없음'}`); }
  }

  // 2. Korean character names (the language file itself needs no key; only re-read when its address changes)
  const readNames = async url => {
    const res = await fetch(url);
    if(!res.ok) throw new Error(`언어 파일: HTTP ${res.status}`);
    const names = {}, itemNames = {}, skinNames = {};
    for(const line of (await res.text()).replace(/^\uFEFF/, '').split(/\r?\n/)){
      const i = line.indexOf('┃'); if(i < 0) continue;
      const m = /^(Character|Item)\/Name\/(\d+)$/.exec(line.slice(0, i).trim());
      if(m) (m[1] === 'Item' ? itemNames : names)[m[2]] = line.slice(i + 1).replace(/<[^>]+>/g, '').trim();
      const k = m ? null : /^[A-Za-z]*Skin[A-Za-z]*\/Name\/(\d+)$/i.exec(line.slice(0, i).trim());
      if(k) skinNames[k[1]] = line.slice(i + 1).replace(/<[^>]+>/g, '').trim();
    }
    if(!Object.keys(names).length) throw new Error('언어 파일에서 캐릭터 이름을 찾지 못했어요');
    return { names, itemNames, skinNames };
  };
  let namesUrl = null;
  try{
    const l = await api('/v1/l10n/Korean');
    const l10nPath = l && l.data && l.data.l10Path;
    if(typeof l10nPath !== 'string' || !/^https?:\/\//i.test(l10nPath)) throw new Error('언어 파일 주소(l10Path)가 없어요');
    const l10nId = sha(l10nPath); namesUrl = l10nPath;
    const itemsOld = state.meta.itemsId !== l10nId || !state.meta.items;
    if(state.meta.l10nId !== l10nId || !state.meta.names || itemsOld){
      const { names, itemNames } = await readNames(l10nPath);
      state.meta.names = names; state.meta.l10nId = l10nId;
      log('  캐릭터 이름: 새로 받음');
      if(itemsOld){ // weapons and armor: name + grade (L 전설, M 초월, E 영웅, 그 아래는 '')
        const items = {};
        for(const t of ['ItemWeapon', 'ItemArmor']) for(const r of (await api(`/v2/data/${t}`)).data || []){
          if(r && r.code) items[r.code] = [itemNames[r.code] || `아이템 ${r.code}`, { Legend: 'L', Mythic: 'M', Epic: 'E' }[r.itemGrade] || ''];
        }
        if(!Object.keys(items).length) throw new Error('아이템 표가 비어 있어요');
        state.meta.items = items; state.meta.itemsId = l10nId;
        log(`  아이템 이름: ${Object.keys(items).length}개 새로 받음`);
      }
    } else log('  캐릭터 이름: 그대로');
  }catch(e){
    if(e.fatal) throw e;
    log(`  캐릭터 이름은 이번엔 건너뛰어요 (${e.message})`);
  }

  // 2a. official patch notes: titles and links only, from the game's own website (no key is sent there).
  // Asked at most once an hour. If the website changes or is down, the links we already know stay.
  if(Date.now() - (state.meta.notesAt || 0) > 55 * 60000){
    state.meta.notesAt = Date.now();
    try{
      const res = await fetch(process.env.ER_NEWS_URL || 'https://playeternalreturn.com/api/v1/posts/news?category=patchnote&page=1&hl=ko-KR',
        { headers: { accept: 'application/json', 'user-agent': 'ERnerfWatcher (fan site, hourly)' }, signal: AbortSignal.timeout(10000) });
      if(!res.ok) throw new Error(`HTTP ${res.status}`);
      const found = [];
      for(const a of (await res.json()).articles || []){
        const t = a && a.i18ns && a.i18ns.ko_KR, title = String((t && t.title) || '').replace(/\s+/g, ' ').trim().slice(0, 80), id = Number(a && a.id);
        if(!Number.isSafeInteger(id) || id <= 0 || a.is_hidden || (t && t.is_hidden)) continue;
        const m = /(?<![\d.])(\d{1,2}\.\d{1,2})([a-z]?)\s*(패치\s*노트|핫\s*픽스)(?:\s*Part\.?\s*(\d))?/i.exec(title);
        const at = Date.parse(a.created_at);   // when it was posted: games don't carry a hotfix number, so this tells before from after
        if(m) found.push({ id, patch: m[1], ...(at > 0 ? { at } : {}), name: `${m[1]}${m[2]} ${/핫/.test(m[3]) ? '핫픽스' : '패치노트'}${m[4] ? ` Part ${m[4]}` : ''}` });
      }
      if(!found.length) throw new Error('목록에서 패치노트를 찾지 못했어요');
      const ids = new Set(found.map(n => n.id));
      state.meta.notes = [...found, ...(state.meta.notes || []).filter(n => !ids.has(n.id))].sort((a, b) => a.id - b.id).slice(-40);
      log(`  공식 패치노트: ${found.length}개 확인 (최신 ${state.meta.notes.at(-1).name})`);
    }catch(e){ log(`  공식 패치노트 링크는 이번엔 건너뛰어요 (${e.message})`); }
  }

  // 2b. new skins of each patch, from the text of its official patch note (never from the API's skin list: that can hold skins that aren't on sale).
  // The newest patch is read again once a day, older ones only once.
  const skinBook = state.meta.skins || (state.meta.skins = {});
  for(const k of Object.keys(skinBook)) if(!state.patches[k]) delete skinBook[k];
  const newestKey = Object.keys(state.patches).sort(comparePatch)[0];
  const inGame = Object.fromEntries((state.meta.roster || []).filter(c => (state.meta.names || {})[c]).map(c => [c, state.meta.names[c]]));   // characters already seen in a game
  if(Object.keys(inGame).length) for(const pk of Object.keys(state.patches)){
    const B = skinBook[pk], notes = (state.meta.notes || []).filter(n => n.patch === pk && n.name.includes('패치노트'));
    if(!notes.length || (B && B.ok && (pk !== newestKey || Date.now() - B.at < 23 * 3600e3)) || (B && Date.now() - B.at < 3 * 3600e3)) continue;
    try{
      const list = [];
      for(const n of notes){
        const res = await fetch(`${process.env.ER_NOTE_URL || 'https://playeternalreturn.com/posts/news/'}${n.id}?hl=ko-KR`,
          { headers: { accept: 'text/html', 'user-agent': 'ERnerfWatcher (fan site, daily)' }, signal: AbortSignal.timeout(15000) });
        if(!res.ok) throw new Error(`HTTP ${res.status}`);
        list.push(...findSkins(await res.text(), inGame));
      }
      const old = new Map((B && B.list || []).map(s => [`${s[0]}|${s[1]}`, s[3]]));
      skinBook[pk] = { at: Date.now(), ok: true, list: list.map(s => [...s, old.get(`${s[0]}|${s[1]}`) || 0]) };   // [character, name, grade, skin code (0: not known yet)]
      log(`  ${pk} 새 스킨: ${list.map(s => `${s[1]} (${s[2]})`).join(', ') || '패치노트에 없음'}`);
    }catch(e){
      skinBook[pk] = { ...(B || { list: [] }), at: Date.now() };
      log(`  ${pk} 새 스킨은 이번엔 건너뛰어요 (${e.message})`);
    }
  }
  // the language file tells which skin code belongs to an announced skin, so its use can be counted
  if(namesUrl && Object.values(skinBook).some(B => B.list.some(s => !s[3])) && Date.now() - (state.meta.skinCodeAt || 0) > 6 * 3600e3){
    state.meta.skinCodeAt = Date.now();
    try{
      const byName = new Map(Object.entries((await readNames(namesUrl)).skinNames).map(([c, n]) => [squash(n), Number(c)]));
      let ok = 0, all = 0;
      for(const B of Object.values(skinBook)) for(const s of B.list){ if(!s[3]) s[3] = byName.get(squash(s[1])) || 0; all++; if(s[3]) ok++; }
      log(`  새 스킨 코드: ${ok}/${all}개 찾음`);
    }catch(e){ log(`  새 스킨 코드는 다음에 다시 찾아요 (${e.message})`); }
  }

  const hhmm = t => new Date(t).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  const seen = {};
  for(const [k, p] of Object.entries(state.patches)) seen[k] = decodeIds(p.seen);
  const isSeen = (pk, id) => !!(seen[pk] && seen[pk].has(id));
  const rankedRow = g => g && Number(g.matchingMode) === 3 && Number(g.matchingTeamMode) === 3 && (g.seasonId === undefined || g.seasonId === null || Number(g.seasonId) === seasonId);
  let stopReason = null; // 키 오류·요청 과다 등으로 중간에 멈춘 이유

  // 3. known (game id, start time) pairs from top rankers' recent games.
  // Only needed on the very first run, after a long stop, or when the ids jumped.
  async function knownGames(){
    const top = (await api(`/v1/rank/top/${seasonId}/3`)).topRanks || [];
    const pts = [];
    let asked = 0;
    for(const r of top.slice(0, 60)){
      if(asked >= 25) break;
      try{
        let uid = uidOf(r);
        if(!uid) uid = uidFromLookup(await api(`/v1/user/nickname?query=${encodeURIComponent(pick(r, 'nickname'))}`));
        if(!uid) continue;
        const g = await api(`/v1/user/games/uid/${encodeURIComponent(uid)}`);
        asked++;
        for(const x of g.userGames || []){
          const id = Number(x.gameId), t = Date.parse(x.startDtm) || 0;
          if(Number.isSafeInteger(id) && id > 0 && t) pts.push({ id, t });
        }
      }catch(e){ if(e.fatal) throw e; }
    }
    return pts;
  }

  // 4a. IN1000: the RP of the player ranked 1000th right now. Anyone at or above it before a game counts as IN1000.
  // Only the cut is kept (no names). Early in a season there may be fewer than 1000 ranked players: then there is no cut yet.
  let topCut = null;
  try{
    const list = (await api(`/v1/rank/top/${seasonId}/3`)).topRanks || [];
    const rp = list.map(r => posNum(r.mmr)).filter(Boolean).sort((a, b) => b - a);
    if(rp.length >= 1000){ topCut = rp[999]; log(`  IN1000 컷: RP ${topCut}`); }
    else log(`  IN1000: 순위표에 아직 ${rp.length}명뿐이라 이번엔 따로 세지 않아요`);
  }catch(e){
    if(e.fatal) throw e;
    log(`  IN1000 컷은 이번엔 건너뛰어요 (${e.message})`);
  }

  // 5. counting
  const ensure = pk => {
    const P = state.patches[pk] || (state.patches[pk] = { games: 0, players: 0, from: null, to: null, minors: [], tierSource: {}, sources: {}, agg: {}, seen: '' });
    P.tierSource = { before: 0, avg: 0, seed: 0, lobby: 0, none: 0, ...P.tierSource };
    P.sources = { all: 0, random: 0, seed: 0, ...P.sources }; // random/seed: 예전 방식으로 모은 기록
    if(!seen[pk]) seen[pk] = new Set();
    return P;
  };
  const added = { all: 0 };
  // what each player wore at the end of the game: slot order 무기, 옷, 머리, 팔, 다리
  const gearOf = u => {
    const e = u.equipment; if(!e || typeof e !== 'object') return [];
    return [...new Set(Object.keys(e).sort((a, b) => a - b).map(k => Number(e[k])).filter(n => n > 0))];
  };
  // item pick rates, kept for later (not on the page yet): legendary and mythic items only.
  // tiers: whole patch per tier (and IN1000) · days: per day, for everyone and for diamond and up
  // both stay as long as the patch itself does (keepPatches), so a patch can still be looked at day by day after it ended
  const highMin = (cfg.tiers.find(t => t.name.startsWith('다이아몬드')) || { min: 5000 }).min;
  function countGear(P, u, w, tier, mmr, isTop, won){
    const gear = gearOf(u); if(!gear.length) return;
    const known = state.meta.items || {};
    if(gear.some(c => !known[c])) state.meta.itemsId = null; // a new item: read the item list again next time
    const codes = gear.filter(c => !known[c] || known[c][1] === 'L' || known[c][1] === 'M');
    const I = P.items || (P.items = { tiers: {}, days: {} }); I.days = I.days || {};
    for(const k of isTop ? [tier, 'top'] : [tier]){
      const t = I.tiers[k] || (I.tiers[k] = { n: 0, w: {}, it: {} });
      t.n++; t.w[w] = (t.w[w] || 0) + 1;
      for(const c of codes){ const a = t.it[c] || (t.it[c] = [0, 0]); a[0]++; a[1] += won; }
    }
    const ms = Date.parse(u.startDtm); if(!ms) return;
    const day = new Date(ms + 9 * 3600e3).toISOString().slice(0, 10), D = I.days[day] || (I.days[day] = {});
    for(const k of mmr !== null && mmr >= highMin ? ['all', 'high'] : ['all']){
      const t = D[k] || (D[k] = { n: 0, it: {} });
      t.n++; for(const c of codes) t.it[c] = (t.it[c] || 0) + 1;
    }
  }
  let rowsAdded = 0, topRows = 0;
  // fallbackMmr: one participant's current RP, used when the API gives no RP for the game
  function addGame(pk, id, rows, fallbackMmr, fallbackSrc, source){
    const P = ensure(pk);
    let used = 0, usedTop = 0;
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
      const vals = [
        1,                                            // 판수
        gain,                                         // RP 합
        gain * gain,                                  // RP 제곱합 (편차 계산용)
        u.victory === true || Number(u.victory) === 1 || rank === 1 ? 1 : 0, // 1위
        rank <= 3 ? 1 : 0,                            // TOP 3
        rank,                                         // 순위 합
        gain > 0 ? 1 : 0,                             // RP를 얻은 판
      ];
      const count = (agg, key) => { const a = agg[key] || (agg[key] = [0, 0, 0, 0, 0, 0, 0]); vals.forEach((x, i) => a[i] += x); };
      count(P.agg, `${tier}|${ch}|${w}`);
      const isTop = topCut !== null && src === 'before' && mmr >= topCut;
      countGear(P, u, w, tier, mmr, isTop, vals[3]);
      const skin = Number(u.skinCode);   // how often each skin was used: shows how much of a pick rate comes from a new skin
      if(skin > 0){ const S = P.skins || (P.skins = {}), x = S[ch] || (S[ch] = {}); x[skin] = (x[skin] || 0) + 1; }
      if(isTop){ // 랭커는 원래 티어에도 세고 IN1000에도 따로 세요
        if(!P.top) P.top = { games: 0, players: 0, from: null, to: null, agg: {} };
        count(P.top.agg, `${ch}|${w}`);
        usedTop++;
        if(vals[3] && cfg.replaysPerPick){ // 우승 경기: 게임 ID가 곧 리플레이 코드예요
          const W = P.wins || (P.wins = {}), list = W[`${ch}|${w}`] || (W[`${ch}|${w}`] = []);
          const e = [id, Math.floor((Date.parse(u.startDtm) || 0) / 1000), 
            ['teamKill', 'playerKill', 'playerDeaths', 'playerAssistant'].map(f => pick(u, f) === undefined ? null : Number(u[f])), // TK, K, D, A
            Number(pick(u, 'versionMinor')) || 0,
            // 같은 실험체가 여러 팀에 있어도 우승 팀을 찾을 수 있게 팀원 실험체를 같이 적어요
            rows.filter(m => m !== u && Number(m.teamNumber) > 0 && Number(m.teamNumber) === Number(u.teamNumber)).filter(m => Number(m.characterNum) > 0).slice(0, 3).map(m => {
              // [실험체, 무기, K, D, A, 장비]. 랭커 팀원은 자기 기록에 장비가 있으니 여기서는 빼요
              const ranker = topCut !== null && (posNum(m.mmrBefore) || 0) >= topCut;
              return [Number(m.characterNum), Number(m.bestWeapon) || 0, ...['playerKill', 'playerDeaths', 'playerAssistant'].map(f => pick(m, f) === undefined ? null : Number(m[f])), ...(ranker ? [] : [gearOf(m)])];
            }),
            rows.filter(m => Number(m.characterNum) === ch).length, // 이 경기에서 같은 실험체를 고른 사람 수
            gearOf(u)]; // 마지막에 입고 있던 장비
          if(cfg.replayNicknames && pick(u, 'nickname')) e.push(String(pick(u, 'nickname')).slice(0, 30));
          list.push(e);
          list.sort((x, y) => y[0] - x[0]);
          list.length = Math.min(list.length, cfg.replaysPerPick);
        }
      }
      used++;
    }
    if(!used) return 0;
    seen[pk].add(id);
    P.games++; P.players += used; P.sources[source]++;
    const t = Date.parse(rows[0].startDtm);
    if(t){ const iso = new Date(t).toISOString(); if(!P.from || iso < P.from) P.from = iso; if(!P.to || iso > P.to) P.to = iso; }
    if(usedTop){
      const T = P.top, iso = t ? new Date(t).toISOString() : now;
      T.games++; T.players += usedTop; T.cut = topCut;
      if(!T.from || iso < T.from) T.from = iso; if(!T.to || iso > T.to) T.to = iso;
      topRows += usedTop;
    }
    const minor = pick(rows[0], 'versionMinor');
    if(minor !== undefined && !P.minors.includes(Number(minor))){ P.minors.push(Number(minor)); P.minors.sort((a, b) => a - b); }
    added[source]++; rowsAdded += used;
    return used;
  }

  // when the API hides both mmrBefore and mmrAvg,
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

  // 4. where to start
  const nowMs = Date.now(), cutoff = nowMs - cfg.finishDelayMinutes * 60000;
  let sw = state.sweep && Number.isSafeInteger(state.sweep.next) ? state.sweep : null;
  if(sw && sw.t && nowMs - sw.t > cfg.maxBacklogHours * 3600e3 && nowMs - (sw.ranAt || 0) > cfg.maxBacklogHours * 3600e3){
    log(`  ${cfg.maxBacklogHours}시간 넘게 멈춰 있어서 최근 경기부터 다시 시작해요`);
    sw = { ...sw, restart: true };
  }
  if(!sw || sw.restart){
    const pts = await knownGames();
    if(!pts.length) throw new Error('시작할 게임 번호를 찾지 못했어요 (랭커 최근 경기가 비어 있어요)');
    const clock = idClock(pts), maxId = pts.reduce((m, x) => Math.max(m, x.id), 0);
    const guess = clock.ok ? clock.idAt(nowMs - cfg.startHoursBack * 3600e3) : maxId - 1000;
    sw = { next: Math.max(1, sw ? sw.next : 1, Math.min(guess, maxId)), t: 0, retry: sw ? sw.retry : [] };
    log(`  시작 번호를 정했어요: ${sw.next} (약 ${cfg.startHoursBack}시간 전 경기부터)`);
  }

  // 5. walk the ids
  const MISS_LIMIT = 80; // 이만큼 연달아 비어 있으면 아직 안 만들어진 번호로 봐요
  const from = sw.next;
  let base = from; // 새로 찾은 경기가 없을 때 다음 실행이 시작할 번호
  let id = sw.next, lastFound = null, lastT = sw.t || 0, misses = 0;
  let checked = 0, other = 0, empty = 0, dup = 0, reason = null, jumped = false;
  const retryNext = [];
  // returns 'ok' | 'miss' | 'recent' (too new to be sure everything around it has finished)
  async function visit(gid){
    checked++;
    let rows;
    try{ rows = (await api(`/v1/games/${gid}`)).userGames || []; }
    catch(e){
      if(e.fatal) throw e;
      if(e.code !== 404) return 'error';
      return 'miss';
    }
    if(!rows.length) return 'miss';
    const t = Date.parse(rows[0].startDtm) || 0;
    if(t > cutoff) return 'recent';
    if(t) lastT = Math.max(lastT, t);
    const ranked = rows.filter(rankedRow);
    if(!ranked.length){ other++; return 'ok'; }
    const pk = patchKey(ranked[0]);
    if(!pk){ other++; return 'ok'; }
    if(isSeen(pk, gid)){ dup++; return 'ok'; }
    let lob = null;
    if(ranked.every(u => posNum(u.mmrBefore) === null && posNum(u.mmrAvg) === null)) lob = await lobbyMmr(ranked);
    if(!addGame(pk, gid, ranked, lob, 'lobby', 'all')) other++;
    return 'ok';
  }
  try{
    // ids that answered with an odd error last time: one more try
    for(const gid of (sw.retry || []).slice(0, 100)){ if(timeUp()) { retryNext.push(gid); continue; } await visit(gid); }
    while(!reason){
      if(timeUp()){ reason = 'time'; break; }
      const r = await visit(id);
      if(r === 'recent'){ reason = 'caughtUp'; break; }
      if(r === 'ok'){ lastFound = id; misses = 0; }
      else {
        if(r === 'error') retryNext.push(id);
        empty++; misses++;
        if(misses >= MISS_LIMIT){
          // end of the ids, or a hole in them (e.g. after maintenance)? Ask the rankers' games only when we look stale.
          if(!jumped && nowMs - lastT > 3 * 3600e3){
            jumped = true;
            const later = (await knownGames()).map(x => x.id).filter(x => x > id).sort((a, b) => a - b);
            if(later.length){
              if(later[0] - id > 5000){ log(`  게임 번호가 건너뛰어서 ${later[0] - 500}번부터 이어서 훑어요`); id = later[0] - 501; base = id + 1; }
              misses = -5000; // walk through the hole
              id++; continue;
            }
          }
          reason = 'end'; break;
        }
      }
      id++;
    }
  }catch(e){
    if(!e.fatal) throw e;
    stopReason = e.message; reason = 'stopped';
  }
  // caught up: empty ids right before the end may be games still running, so look at them again next time
  const next = reason === 'caughtUp' || reason === 'end' ? (lastFound !== null ? Math.max(base, lastFound + 1) : base) : id;
  state.sweep = { next, t: lastT, ranAt: nowMs, retry: retryNext.slice(0, 100) };
  log(`  번호 ${from}~${id} 훑음: ${checked}개 확인 → 랭크 스쿼드 ${added.all}판 추가 · 다른 모드 ${other} · 없는 번호 ${empty}${dup ? ` · 이미 센 경기 ${dup}` : ''} · 이번에 센 기록 ${rowsAdded}개 (IN1000 ${topRows}개)`);
  const behind = lastT ? Math.round((nowMs - lastT) / 60000) : null;
  if(reason === 'time') log(`  시간이 다 돼서 여기까지 저장해요. 다음 실행이 ${next}번부터 이어서 훑어요 (${lastT ? hhmm(lastT) + ' 경기까지 봤어요, ' + behind + '분 전' : ''})`);
  else if(reason !== 'stopped') log(`  밀린 경기 없음: ${lastT ? hhmm(lastT) + '에 시작한 경기까지 다 셌어요' : '새 경기가 없어요'} (그 뒤 경기는 끝난 다음 실행에서 세요)`);

  const gamesAdded = added.all;
  // stopped by a key/limit error: keep what was counted so far, fail only if nothing was counted
  if(stopReason && !gamesAdded) throw new Error(stopReason);
  if(stopReason) log(`  경고: 중간에 멈췄어요 (${stopReason}). 그때까지 센 ${gamesAdded}판은 저장해요.`);

  // drop old patches
  const finalKeep = new Set(Object.keys(state.patches).sort(comparePatch).slice(0, cfg.keepPatches));
  archive(state, Object.keys(state.patches).filter(k => !finalKeep.has(k)));
  for(const k of Object.keys(state.patches)) if(!finalKeep.has(k)) delete state.patches[k];
  for(const [k, p] of Object.entries(state.patches)) p.seen = encodeIds(new Set([...(seen[k] || [])].filter(x => x >= next || retryNext.includes(x)))); // 지나간 번호는 다시 안 봐서 지워요

  // replays only open on the current game version: keep the newest patch's list, and no names when they are switched off
  const newest = Object.keys(state.patches).sort(comparePatch)[0];
  for(const [k, p] of Object.entries(state.patches)){
    if(k !== newest || !cfg.replaysPerPick) delete p.wins;
    else for(const c of Object.keys(p.wins || {})) p.wins[c] = p.wins[c].slice(0, cfg.replaysPerPick).map(e => cfg.replayNicknames ? e : e.filter(x => typeof x !== 'string').slice(0, 7));
  }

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
    // IN1000 rows: same order as rows, but without the tier
    const top = p.top ? { games: p.top.games, players: p.top.players, from: p.top.from, to: p.top.to, cut: p.top.cut,
      rows: Object.entries(p.top.agg).map(([key, a]) => [...key.split('|').map(Number), ...a]).sort((x, y) => x[0] - y[0] || x[1] - y[1]) } : null;
    // [character, skin name, grade, games with this skin, games of the character with a known skin]
    const newSkins = ((skinBook[k] || {}).list || []).map(([ch, name, grade, code]) => {
      const by = (p.skins || {})[ch] || {}, of = Object.values(by).reduce((s, n) => s + n, 0);
      return [ch, name, grade, code ? by[code] || 0 : null, of];
    });
    return { key: k, newSkins, games: p.games, players: p.players, from: p.from, to: p.to, minors: p.minors, sources: p.sources || { all: 0, random: 0, seed: p.games }, tierSource: p.tierSource, rows, top };
  });
  const characters = {};
  // the roster and the saved names hold only characters seen in a recorded game (now or in an earlier season)
  const roster = [...new Set([...(state.meta.roster || []), ...[...usedChars].map(Number)])].sort((a, b) => a - b);
  let names = state.meta.names || {};
  if(namesUrl && roster.some(c => !names[c])) try{ names = (await readNames(namesUrl)).names; }catch(e){ log(`  캐릭터 이름은 다음에 다시 받아요 (${e.message})`); }
  state.meta.roster = roster;
  state.meta.names = Object.fromEntries(roster.filter(c => names[c]).map(c => [c, names[c]]));
  for(const c of roster) characters[c] = names[c] || `캐릭터 ${c}`;

  const usedItems = wins => {
    const o = {}, known = state.meta.items || {};
    const add = l => { for(const c of Array.isArray(l) ? l : []) if(known[c]) o[c] = known[c]; };
    for(const v of Object.values(wins || {})) for(const e of v){ add(e[6]); for(const m of e[4] || []) if(Array.isArray(m)) add(m[5]); }
    return o;
  };
  const prev = await readJson(OUT, null);
  const content = { season: { id: seasonId, name: seasonShown, apiName: state.meta.seasonName || null }, tiers: tierNames, tierMins: [...cfg.tiers.map(t => t.min), null], roster: roster.length ? roster : null, characters, weapons: WEAPONS, patches, notes: state.meta.notes || [],
    replays: cfg.replaysPerPick && newest ? { patch: newest, fields: ['gameId', 'startSec', 'tk_k_d_a', 'hotfix', 'teammates', 'sameCharacter', 'equipment', 'nickname'], wins: state.patches[newest].wins || {}, items: usedItems(state.patches[newest].wins) } : null };
  const contentHash = sha(JSON.stringify(content));
  const changed = !prev || prev.contentHash !== contentHash;
  const stats = {
    format: 'er-nerf-watch', version: VERSION,
    updatedAt: changed ? now : prev.updatedAt,
    checkedAt: now,
    contentHash,
    rowFields: ['tier', 'character', 'weapon', 'games', 'rpSum', 'rpSqSum', 'wins', 'top3', 'rankSum', 'rpPlus'],
    sample: '랭크 스쿼드 경기 전체의 참가자 전원',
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
