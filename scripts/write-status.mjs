#!/usr/bin/env node
// Writes STATUS.md (수집 현황) from site/data/stats.json. No API calls, no key.
// The workflow commits it to main about once a week so GitHub keeps the hourly schedule running.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const kst = t => t ? new Date(t).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'medium', timeStyle: 'short' }) : '-';
const num = n => Number(n || 0).toLocaleString('ko-KR');

let s;
try{ s = JSON.parse(await readFile(path.join(ROOT, 'site', 'data', 'stats.json'), 'utf8')); }
catch(e){ s = null; }

const lines = ['# 수집 현황', ''];
if(!s || !Array.isArray(s.patches)){
  lines.push('아직 모은 데이터가 없어요.');
} else {
  lines.push(`- 마지막 수집: ${kst(s.checkedAt)} (한국 시간)`);
  if(s.season) lines.push(`- 시즌: ${s.season.name || s.season.id}`);
  lines.push('', '| 패치 | 경기 | 전체 수집 | 예전 표본 | 기간 |', '|---|---:|---:|---:|---|');
  for(const p of s.patches){
    const src = p.sources || {};
    lines.push(`| ${p.key} | ${num(p.games)} | ${num(src.all)} | ${num((src.random || 0) + (src.seed || 0))} | ${kst(p.from)} ~ ${kst(p.to)} |`);
  }
}
lines.push('', '이 파일은 Actions가 일주일에 한 번쯤 자동으로 고쳐요. 저장소가 쉬고 있다고 보고 GitHub가 예약 실행을 멈추는 걸 막으려는 용도예요.');
await writeFile(path.join(ROOT, 'STATUS.md'), lines.join('\n') + '\n');
console.log('STATUS.md를 새로 썼어요');
