// 在背景執行緒解析 log，避免大檔案讓畫面卡住。解析結果留在這裡，主畫面需要哪一把再來拿。
import { createParser, lineSplitter } from './lib/actlog.js?v=dev';
import { learn, judge } from './lib/positional.js?v=dev';

let report = null;
let posTable = null; // 這份 log 學到的身位判定表

// ACT 打本時會一直往 log 後面寫入。瀏覽器給的檔案是「快照」，檔案一變就不能再讀，
// 所以一段一段讀：有 handle（選資料夾、拖曳）時每段都重新取得最新快照，只讀到開始時的大小。
// log 只會往後加，前面的內容不會變，分段讀出來的就是開始那一刻的完整內容。
const CHUNK = 8 * 1024 * 1024;
const NOT_READABLE = '瀏覽器讀不到這個檔案（通常是 ACT 正在寫入這個 log）。';

async function readChunk(src, start, end) {
  if (!src.handle) return src.file.slice(start, end).arrayBuffer();
  let lastErr;
  for (let i = 0; i < 6; i++) {
    try {
      const f = await src.handle.getFile();
      return await f.slice(start, end).arrayBuffer();
    } catch (e) {
      lastErr = e; // 剛好碰到 ACT 寫入，稍等再重讀這一段
      await new Promise((r) => setTimeout(r, 50 * (i + 1)));
    }
  }
  throw lastErr;
}

async function parse(src) {
  const first = src.handle ? await src.handle.getFile() : src.file;
  const size = first.size;
  const parser = createParser({ title: first.name });
  const split = lineSplitter(parser.push);
  const decoder = new TextDecoder();
  let lastPost = 0;
  try {
    for (let pos = 0; pos < size; pos += CHUNK) {
      const buf = await readChunk(src, pos, Math.min(size, pos + CHUNK));
      split.write(decoder.decode(buf, { stream: true }));
      const now = performance.now();
      if (now - lastPost > 250) { lastPost = now; postMessage({ type: 'progress', ratio: Math.min(0.99, (pos + buf.byteLength) / size) }); }
    }
  } catch (e) {
    const err = new Error(NOT_READABLE + (e.message ? `（${e.message}）` : ''));
    err.code = 'notReadable';
    throw err;
  }
  split.write(decoder.decode());
  // 正在寫入的 log，最後一行可能只寫了一半，丟掉；一般檔案照常收尾
  if (!src.handle) split.end();
  report = parser.finish();
  posTable = learn(report.posStats);
  return summary(report);
}

// 給主畫面的摘要（不含事件）
function summary(r) {
  return {
    title: r.title,
    lines: r.lines,
    startTime: r.startTime,
    endTime: r.endTime,
    me: r.me,
    fights: r.fights.map((f) => ({
      id: f.id,
      name: f.zone,
      startTime: f.startTime - r.startTime,
      endTime: f.endTime - r.startTime,
      wipeTime: f.wipeTime - r.startTime,
      kill: f.kill,
      boss: f.boss,
      players: f.players,
      phases: f.phases,
      deaths: f.deaths.length,
    })),
  };
}

// 一把的事件：自己的技能（含寵物）、敵人招式、死亡，時間換成「開打後幾秒」
function fight(fightId, playerId) {
  const f = report?.fights.find((x) => x.id === fightId);
  if (!f) throw new Error('找不到這一把，請重新載入 log');
  const rel = (ms) => (ms - f.startTime) / 1000;
  const cast = (c) => ({
    id: c.id,
    t: rel(c.ts),
    castStart: c.castStart != null ? rel(c.castStart) : undefined,
    cancelled: c.cancelled || undefined,
    name: c.name,
    pet: c.src !== playerId || undefined,
    positional: c.positional ? judge(posTable, c.positional) || undefined : undefined,
  });
  return {
    fightId,
    playerId,
    duration: rel(f.endTime),
    phases: f.phases,
    down: f.down,
    mine: f.friendly.filter((c) => c.src === playerId || c.owner === playerId).map(cast),
    boss: f.enemy.map((c) => ({ ...cast(c), pet: undefined })),
    deaths: f.deaths.map((d) => deathOut(d, f)),
  };
}

const deathOut = (d, f) => ({
  t: (d.ts - f.startTime) / 1000,
  target: d.target,
  name: d.name,
  killer: d.killer,
  ability: d.by,
  byAgo: d.byAgo,
  hpPct: d.hpPct,
  vuln: d.vuln,
  doom: d.doom,
  dot: d.dot,
  wall: d.wall,
  buster: d.buster,
});

// 好幾把的死亡（死法統計用）
function deaths(fightIds) {
  const out = {};
  for (const id of fightIds) {
    const f = report?.fights.find((x) => x.id === id);
    if (!f) continue;
    out[id] = f.deaths.map((d) => deathOut(d, f));
  }
  return out;
}

onmessage = async (e) => {
  const { id, type } = e.data;
  try {
    let result;
    if (type === 'parse') result = await parse({ file: e.data.file, handle: e.data.handle });
    else if (type === 'fight') result = fight(e.data.fightId, e.data.playerId);
    else if (type === 'deaths') result = deaths(e.data.fightIds);
    postMessage({ id, result });
  } catch (err) {
    postMessage({ id, error: err.message || String(err), code: err.code });
  }
};
