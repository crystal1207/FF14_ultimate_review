// 從 FFLogs 讀報告（API v2）。純前端：用 OAuth 的 PKCE 流程登入，不需要密鑰，也不經過其他伺服器。
// 登入後的 token 只存在使用者自己的瀏覽器。
const CLIENT_ID = '01a2a18c-2bfc-717a-ac2b-71e781e61455'; // 公開的 Client ID（不是密鑰）
const HOST = 'https://www.fflogs.com';
const TOKEN_KEY = 'ur.fflogs';
const FLOW_KEY = 'ur.fflogsLogin';

const redirectUri = () => location.origin + location.pathname.replace(/index\.html$/, '');
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = () => b64url(crypto.getRandomValues(new Uint8Array(32)));

function readToken() {
  try {
    const t = JSON.parse(localStorage.getItem(TOKEN_KEY));
    return t?.token && t.expires > Date.now() + 60_000 ? t.token : null;
  } catch { return null; }
}
export const loggedIn = () => Boolean(readToken());
export function logout() { try { localStorage.removeItem(TOKEN_KEY); } catch { /* 忽略 */ } }

// 「https://www.fflogs.com/reports/代碼?fight=11」→ { code, fight }；fight 可以是 last，沒寫就是 null
export function parseReportUrl(s) {
  const m = String(s).trim().match(/fflogs\.com\/reports\/((?:a:)?[A-Za-z0-9]{16})(?![A-Za-z0-9])/i);
  if (!m) return null;
  const f = String(s).match(/[?#&]fight=(\d+|last)/i)?.[1];
  return { code: m[1], fight: f ? (/^\d+$/.test(f) ? Number(f) : 'last') : null };
}

// 前往 FFLogs 登入頁；resume：登入回來後要繼續開的報告網址
export async function login(resume = '') {
  const verifier = random();
  const st = random();
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  sessionStorage.setItem(FLOW_KEY, JSON.stringify({ verifier, state: st, resume }));
  location.href = `${HOST}/oauth/authorize?` + new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: 'code',
    redirect_uri: redirectUri(),
    state: st,
    code_challenge: b64url(hash),
    code_challenge_method: 'S256',
  });
}

// 從 FFLogs 登入頁回來時，網址會帶 code。換成 token 後回傳要繼續開的報告網址；不是登入回來就回傳 null
export async function finishLogin() {
  const q = new URLSearchParams(location.search);
  if (!q.has('state') || !(q.has('code') || q.has('error'))) return null;
  let flow = null;
  try { flow = JSON.parse(sessionStorage.getItem(FLOW_KEY)); sessionStorage.removeItem(FLOW_KEY); } catch { /* 忽略 */ }
  history.replaceState(null, '', redirectUri()); // 用過的 code 不要留在網址上
  if (q.has('error')) throw new Error('FFLogs 沒有完成授權，沒有登入。');
  if (!flow || flow.state !== q.get('state')) throw new Error('FFLogs 登入沒有完成，請再試一次。');
  const res = await fetch(`${HOST}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ grant_type: 'authorization_code', client_id: CLIENT_ID, code_verifier: flow.verifier, redirect_uri: redirectUri(), code: q.get('code') }),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok || !d.access_token) throw new Error(`FFLogs 登入失敗（${d.error || res.status}），請再試一次。`);
  localStorage.setItem(TOKEN_KEY, JSON.stringify({ token: d.access_token, expires: Date.now() + (d.expires_in || 3600) * 1000 }));
  return flow.resume || '';
}

export async function gql(query, variables) {
  const token = readToken();
  if (!token) throw Object.assign(new Error('請先登入 FFLogs。'), { code: 'login' });
  let res;
  try {
    res = await fetch(`${HOST}/api/v2/user`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ query, variables }),
    });
  } catch { throw new Error('連不上 FFLogs，請檢查網路後再試一次。'); }
  if (res.status === 401) { logout(); throw Object.assign(new Error('FFLogs 登入已過期，請重新登入。'), { code: 'login' }); }
  if (res.status === 429) throw new Error('FFLogs 這個帳號這一小時的讀取量用完了，請晚點再試。');
  if (!res.ok) throw new Error(`FFLogs 回應錯誤（${res.status}），請稍後再試。`);
  const d = await res.json();
  if (d.errors?.length) throw new Error('FFLogs：' + d.errors[0].message);
  return d.data;
}

// ---------- 讀報告 ----------
// 版本參數跟著這個檔案走，部署後才不會用到舊的快取檔
const V = new URL(import.meta.url).search;
const { wipeTime, untargetable, downtime, targetSegments, AUTO_NAMES } = await import(`./actlog.js${V}`);
const { POSITIONAL, zoneOf, learn, judge } = await import(`./positional.js${V}`);
const TRUE_NORTH = 1001250;
const STATUS_ID = 1_000_000; // 這個數字以上是狀態（DoT 等），不是招式

// 一次查好幾種事件（各自翻頁到讀完）。specs：名稱 -> events 的參數
async function events(code, specs) {
  const out = Object.fromEntries(Object.keys(specs).map((k) => [k, []]));
  let todo = Object.entries(specs).map(([k, a]) => ({ k, ...a }));
  while (todo.length) {
    const body = todo.map((t) => `${t.k}: events(startTime: ${t.from}, endTime: ${t.to}, limit: 10000, translate: false, ${t.args}) { data nextPageTimestamp }`).join('\n');
    const d = await gql(`query($code: String!) { reportData { report(code: $code) { ${body} } } }`, { code });
    const r = d.reportData.report;
    todo = todo.flatMap((t) => {
      for (const e of r[t.k].data) out[t.k].push(e);
      const next = r[t.k].nextPageTimestamp;
      return next ? [{ ...t, from: next }] : [];
    });
  }
  return out;
}

// 開一份報告。回傳的物件和 parser-worker 的摘要格式相同，另外有 fight()、deaths() 可以拿事件
export async function openReport(code) {
  const d = await gql(
    `query($code: String!) { reportData { report(code: $code) {
      title startTime endTime
      masterData(translate: false) { actors { id name type subType petOwner } abilities { gameID name } }
      fights { id name startTime endTime kill encounterID bossPercentage friendlyPlayers enemyNPCs { id } }
    } } }`,
    { code }
  );
  const r = d.reportData?.report;
  if (!r) throw new Error('找不到這份 FFLogs 報告，或你的帳號沒有權限看。');
  const actors = new Map((r.masterData?.actors ?? []).map((a) => [a.id, { ...a, name: (a.name || '').trim() }]));
  const abilities = new Map((r.masterData?.abilities ?? []).map((a) => [a.gameID, a.name || '']));
  const nameOf = (id) => abilities.get(id) || '';
  const isHuman = (id) => { const a = actors.get(id); return a?.type === 'Player' && a.subType !== 'LimitBreak'; };
  const total = r.endTime - r.startTime;

  const list = (r.fights ?? []).filter((f) => f.endTime - f.startTime >= 15_000 && f.friendlyPlayers?.length);
  // Boss 名稱：FFLogs 給的是英文，報告裡的角色名稱才是 log 的語言。同一個副本只有一種 Boss 時改用它
  const bossNames = new Map();
  for (const f of list) {
    if (!bossNames.has(f.name)) bossNames.set(f.name, new Set());
    for (const e of f.enemyNPCs ?? []) if (actors.get(e.id)?.subType === 'Boss') bossNames.get(f.name).add(actors.get(e.id).name);
  }
  const label = (f) => { const s = bossNames.get(f.name); return s?.size === 1 ? [...s][0] : f.name; };

  const deathsBy = new Map();
  if (list.length) {
    const { d: evs } = await events(code, { d: { from: 0, to: total + 1, args: 'dataType: Deaths' } });
    for (const e of evs) {
      if (e.type !== 'death' || !isHuman(e.targetID)) continue;
      if (!deathsBy.has(e.fight)) deathsBy.set(e.fight, []);
      const by = e.killingAbilityGameID || 0;
      deathsBy.get(e.fight).push({
        ts: e.timestamp, target: e.targetID, name: actors.get(e.targetID).name,
        killer: actors.get(e.killerID)?.name || '', ability: by ? nameOf(by) : '', dot: by >= STATUS_ID,
      });
    }
  }
  const deathOut = (x, f) => ({
    t: (x.ts - f.startTime) / 1000, target: x.target, name: x.name, killer: x.killer, ability: x.ability, dot: x.dot,
    byAgo: null, hpPct: null, vuln: 0, doom: false, wall: false, buster: false,
  });

  const cache = new Map(); // 每一把只跟 FFLogs 拿一次，換職業時直接用
  function raw(f) {
    if (!cache.has(f.id)) cache.set(f.id, loadFight(code, f, actors).catch((e) => { cache.delete(f.id); throw e; }));
    return cache.get(f.id);
  }

  return {
    title: r.title,
    startTime: r.startTime,
    endTime: r.endTime,
    me: null, // FFLogs 沒有「記錄者是誰」
    fights: list.map((f) => {
      const players = f.friendlyPlayers.filter(isHuman);
      return {
        id: f.id,
        name: label(f),
        startTime: f.startTime,
        endTime: f.endTime,
        wipeTime: f.kill ? f.endTime : wipeTime({ end: f.endTime, deaths: deathsBy.get(f.id) || [] }, players),
        kill: Boolean(f.kill),
        boss: { name: label(f), hp: f.bossPercentage ?? null },
        players: players.map((id) => ({ id, name: actors.get(id).name, job: actors.get(id).subType })),
        phases: [],
        deaths: (deathsBy.get(f.id) || []).length,
      };
    }),
    deaths: (ids) => Object.fromEntries(list.filter((f) => ids.includes(f.id)).map((f) => [f.id, (deathsBy.get(f.id) || []).map((x) => deathOut(x, f))])),
    async fight(fightId, playerId) {
      const f = list.find((x) => x.id === fightId);
      if (!f) throw new Error('找不到這一把，請重新載入。');
      const w = await raw(f);
      const mine = w.casts.filter((c) => c.src === playerId || actors.get(c.src)?.petOwner === playerId);
      return {
        fightId, playerId,
        duration: (f.endTime - f.startTime) / 1000,
        phases: w.phases,
        down: w.down,
        mine: mine.map((c) => ({
          id: c.id, t: c.t, castStart: c.castStart, cancelled: c.cancelled, name: nameOf(c.id),
          pet: c.src !== playerId || undefined,
          positional: w.positional(c),
        })),
        boss: bossCasts(w.enemy, nameOf),
        deaths: (deathsBy.get(f.id) || []).map((x) => deathOut(x, f)),
      };
    },
  };
}

// 把「開始讀條」和「施放」配成一筆；讀了條卻沒放出來的標成取消
function pairCasts(evs, f) {
  const rel = (ms) => (ms - f.startTime) / 1000;
  const out = [];
  const pending = new Map();
  const seen = new Set();
  const drop = (p) => out.push({ src: p.src, id: p.id, ts: p.ts, t: rel(p.ts), castStart: rel(p.ts), dur: p.dur, cancelled: true });
  for (const e of evs) {
    const key = `${e.sourceID}.${e.sourceInstance || 1}`;
    const p = pending.get(key);
    if (e.type === 'begincast') {
      if (p) drop(p);
      pending.set(key, { src: e.sourceID, id: e.abilityGameID, ts: e.timestamp, dur: e.duration || 0 });
    } else if (e.type === 'cast') {
      if (e.packetID != null) {
        const k = `${key}.${e.abilityGameID}.${e.packetID}`;
        if (seen.has(k)) continue; // 打到多個目標時只記一次
        seen.add(k);
      }
      const c = { src: e.sourceID, id: e.abilityGameID, ts: e.timestamp, t: rel(e.timestamp) };
      if (p && p.id === c.id) {
        pending.delete(key);
        if (c.ts - p.ts <= p.dur + 3000) { c.castStart = rel(p.ts); c.dur = p.dur; } else drop(p);
      }
      out.push(c);
    }
  }
  for (const p of pending.values()) if (p.ts + p.dur < f.endTime) drop(p); // 結束時還在讀條的不算取消
  return out.sort((a, b) => a.ts - b.ts);
}

// Boss 招式：多個分身同時放同一招只留一筆，沒有名字的和普通攻擊不顯示（和讀 log 檔時相同）
function bossCasts(casts, nameOf) {
  const out = [];
  const usable = casts.map((c) => ({ ...c, name: nameOf(c.id) })).filter((c) => c.name && !/^unknown/i.test(c.name) && !AUTO_NAMES.has(c.name.toLowerCase()));
  const start = (c) => c.castStart ?? c.t;
  for (const c of usable.sort((a, b) => start(a) - start(b))) {
    const bar = c.castStart != null;
    const dup = out.some((o) => o.name === c.name && (bar && o.castStart != null
      ? Math.abs(o.castStart - c.castStart) < 0.8
      : o.castStart != null ? c.t >= o.castStart && c.t - o.t < 3 : Math.abs(o.t - c.t) < 0.8));
    // 讀條的實際效果常由看不見的分身放出，Boss 自己沒有「施放」紀錄不代表被取消
    if (!dup) out.push({ id: c.id, name: c.name, t: c.cancelled ? c.castStart + (c.dur || 0) / 1000 : c.t, castStart: c.castStart });
  }
  return out;
}

async function loadFight(code, f, actors) {
  const base = { from: f.startTime, to: f.endTime + 1 };
  const F = `fightIDs: [${f.id}]`;
  const e = await events(code, {
    casts: { ...base, args: `${F}, dataType: Casts, hostilityType: Friendlies` },
    enemy: { ...base, args: `${F}, dataType: Casts, hostilityType: Enemies` },
    hits: { ...base, args: `${F}, dataType: DamageDone, hostilityType: Friendlies, includeResources: true, filterExpression: "type = \\"calculateddamage\\""` },
    toggles: { ...base, args: `${F}, dataType: All, filterExpression: "type = \\"targetabilityupdate\\""` },
    north: { ...base, args: `${F}, dataType: Buffs, abilityID: ${TRUE_NORTH}` },
  });

  const unit = (id, inst) => `${id}.${inst || 1}`;
  const p = { start: f.startTime, end: f.endTime, enemies: new Map(), targets: [] };
  for (const x of e.hits) {
    const max = x.targetResources?.maxHitPoints;
    if (!max || actors.get(x.targetID)?.type !== 'NPC') continue;
    const id = unit(x.targetID, x.targetInstance);
    const en = p.enemies.get(id) || { name: actors.get(x.targetID).name, max: 0, firstT: x.timestamp, lastT: 0 };
    en.max = max;
    en.lastT = x.timestamp;
    p.enemies.set(id, en);
    const lt = p.targets[p.targets.length - 1];
    if (!lt || lt.id !== id || x.timestamp - lt.ts > 1000) p.targets.push({ ts: x.timestamp, id });
  }
  const toggles = new Map();
  for (const x of e.toggles) {
    const id = unit(x.targetID, x.targetInstance);
    if (!toggles.has(id)) toggles.set(id, []);
    toggles.get(id).push({ ts: x.timestamp, on: Boolean(x.targetable) });
  }

  // 身位：加成百分比＋當時的站位。FFLogs 的面向是「x 軸起算」，換成 log 檔的面向（0 朝南）
  const northAt = (who, ts) => {
    let on = false;
    for (const x of e.north) {
      if (x.targetID !== who || x.timestamp > ts) continue;
      if (/^(apply|refresh)buff/.test(x.type)) on = true;
      else if (x.type === 'removebuff') on = false;
    }
    return on;
  };
  const stats = {};
  const posHits = new Map(); // 玩家.技能 -> 每一下
  const anyBonus = e.hits.some((x) => x.bonusPercent != null);
  for (const x of e.hits) {
    if (!anyBonus || !POSITIONAL[x.abilityGameID] || !x.amount) continue;
    const s = x.sourceResources;
    const t = x.targetResources;
    const zone = s && t ? zoneOf(t.x, t.y, Math.PI / 2 - t.facing / 100, s.x, s.y) : null;
    const h = { ts: x.timestamp, id: x.abilityGameID, bonus: x.bonusPercent || 0, zone, tn: northAt(x.sourceID, x.timestamp) };
    if (zone || h.tn) {
      const st = ((stats[h.id] ||= {})[h.bonus] ||= { n: 0, ok: 0 });
      st.n++;
      if (h.tn || zone === POSITIONAL[h.id]) st.ok++;
    }
    const k = `${x.sourceID}.${h.id}`;
    if (!posHits.has(k)) posHits.set(k, []);
    posHits.get(k).push(h);
  }
  const table = learn(stats);

  return {
    casts: pairCasts(e.casts, f),
    enemy: pairCasts(e.enemy, f),
    phases: targetSegments(p),
    down: untargetable(p, toggles) || downtime(p),
    positional(c) {
      if (c.cancelled) return undefined;
      const h = posHits.get(`${c.src}.${c.id}`)?.find((x) => Math.abs(x.ts - c.ts) < 1000);
      return h ? judge(table, h) || undefined : undefined;
    },
  };
}
