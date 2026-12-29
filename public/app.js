// 絕本復盤器：YouTube 第一視角影片 × ACT／IINACT 戰鬥紀錄同步。純前端，log 只在使用者的瀏覽器裡解析。
import { lookupActions, lookupItems, itemFromAbility, isMountAbility } from './lib/xivapi.js?v=dev';
import { saveHandle, loadHandle, ensurePermission, listLogs } from './lib/handles.js?v=dev';
import { analyzeGcd } from './lib/gcd.js?v=dev';
import * as ffl from './lib/fflogs.js?v=dev';

const $ = (id) => document.getElementById(id);
const FRAME = 1 / 30;

const state = {
  logs: [], // { name, size, mtime, handle?（資料夾裡的檔案）, file?（直接選的檔案） }；FFLogs 報告是 { name, ffl: 報告代碼, fight }
  online: null, // 目前開的是 FFLogs 報告時，用它拿事件；log 檔則是 null
  dir: null, // 選過的 log 資料夾
  report: null,
  videoId: null,
  videoLen: 0, // 影片長度（秒），播放器載入後取得
  cal: null, // { anchorVideo: 影片秒數, anchorWall: 本機時間毫秒, base }
  rangeOnly: true,
  day: null, // 沒有校正時用日期篩選場次
  zone: null,
  fightId: null,
  fight: null,
  data: null,
  job: null, // 使用者選的職業
  playerId: null,
  notes: {},
  events: [],
  compare: [], // LOG比對的軸：{ label, job, name, data, ga, shift }
  px: Number(lsGet('zoom', 18)),
  lead: Number(lsGet('lead', 3)),
  pullJump: lsGet('pullJump', 'wipe'), // 點左邊場次時跳到哪裡：wipe（滅團前 30 秒）／start（開打前）
  follow: true,
  autoSwitch: true,
  loadingFight: 0,
};

let player = null;
let ytReady = false;
let pendingVideo = null;

// ---------- 小工具 ----------
function lsGet(k, d) {
  try { const v = localStorage.getItem('ur.' + k); return v == null ? d : v; } catch { return d; }
}
function lsSet(k, v) {
  try { localStorage.setItem('ur.' + k, v); } catch { /* 無痕模式等情況忽略 */ }
}
const pad = (n, w = 2) => String(Math.floor(n)).padStart(w, '0');
function fmtDur(sec, withTenths = false) {
  const neg = sec < 0;
  sec = Math.abs(sec);
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  const str = withTenths ? `${m}:${s.toFixed(1).padStart(4, '0')}` : `${m}:${pad(s)}`;
  return (neg ? '-' : '') + str;
}
function fmtVideo(sec) {
  if (!isFinite(sec)) return '--:--';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return (h ? h + ':' + pad(m) : m) + ':' + s.toFixed(1).padStart(4, '0');
}
function fmtClock(ms, tenths = false) {
  const d = new Date(ms);
  const base = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return tenths ? base + '.' + Math.floor(d.getMilliseconds() / 100) : base;
}
function fmtSize(b) {
  return b > 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b > 1e6 ? (b / 1e6).toFixed(0) + ' MB' : Math.ceil(b / 1e3) + ' KB';
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
function banner(msg, kind = 'error') {
  const b = $('banner');
  if (!msg) { b.hidden = true; return; }
  b.textContent = msg;
  b.className = 'banner' + (kind === 'info' ? ' info' : '');
  b.hidden = false;
}
// 筆記、校正值存在瀏覽器（localStorage）
const STORE_PREFIX = 'ur.s.';
function storeGet(key) {
  try { const v = localStorage.getItem(STORE_PREFIX + key); return v == null ? null : JSON.parse(v); } catch { return null; }
}
function storePrefix(prefix) {
  const out = {};
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k.startsWith(STORE_PREFIX + prefix)) out[k.slice(STORE_PREFIX.length)] = JSON.parse(localStorage.getItem(k));
    }
  } catch { /* 無痕模式等情況 */ }
  return out;
}
function saveStore(key, value) {
  try {
    if (value == null) localStorage.removeItem(STORE_PREFIX + key);
    else localStorage.setItem(STORE_PREFIX + key, JSON.stringify(value));
    return true;
  } catch (e) {
    banner('儲存失敗（瀏覽器空間不足或禁止儲存）：' + e.message);
    return false;
  }
}
const jobName = (job) => (JOBS[job] || [job || '未知'])[0];
const jobRole = (job) => (JOBS[job] || [])[1] || '';

function parseVideoId(s) {
  s = s.trim();
  const m =
    s.match(/youtube\.com\/(?:live|embed|shorts)\/([\w-]{11})/) ||
    s.match(/[?&]v=([\w-]{11})/) ||
    s.match(/youtu\.be\/([\w-]{11})/) ||
    s.match(/^([\w-]{11})$/);
  return m ? m[1] : null;
}

// ---------- 時間換算 ----------
// log 的時間和畫面右上角的時鐘是同一個電腦時鐘；校正點把它對到影片秒數。
const wallToVideo = (ms) => state.cal.anchorVideo + (ms - state.cal.anchorWall) / 1000;
const videoToWall = (v) => state.cal.anchorWall + (v - state.cal.anchorVideo) * 1000;
const fightWall = (f, t) => state.report.startTime + f.startTime + t * 1000;
function videoToFightT(v, f = state.fight) {
  if (!state.cal || !f) return null;
  return (videoToWall(v) - state.report.startTime - f.startTime) / 1000;
}

// 影片涵蓋的本機時間範圍（毫秒）；不知道時回傳 null
function videoRange() {
  if (state.cal && state.videoLen) return [videoToWall(0), videoToWall(state.videoLen)];
  return null;
}

// 「打本日」：凌晨 6 點前算前一天（深夜直播跨過午夜時不會被切成兩天）
const DAY_SHIFT = 6 * 3600_000;
function dayKey(ms) {
  const d = new Date(ms - DAY_SHIFT);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
const dayLabel = (key) => { const [, m, d] = key.split('-'); return `${Number(m)}/${Number(d)}`; };
const fightDay = (f) => dayKey(state.report.startTime + f.startTime);

// 「21:47」或「21:47:03」→ 最接近參考時段的那一天的本機時間。
// 參考時段：已校正就用影片時段；否則用選取的這一把（或列表中的場次）的時間
// atVideo：畫面上顯示這個時間時的影片秒數。還沒校正時，畫面時鐘只有時間沒有日期，
// 所以把前後幾天都試一次，選「影片時段內打的場次最多」的那一天（連續幾天同一時段打本也能分辨）。
function resolveClock(text, atVideo = null) {
  const m = text.trim().match(/^(\d{1,2})[:：](\d{2})(?:[:：](\d{2}(?:\.\d+)?))?$/);
  if (!m) return null;
  const [h, mi, s] = [Number(m[1]), Number(m[2]), Number(m[3] || 0)];
  if (h > 23 || mi > 59 || s >= 60) return null;
  const vr = videoRange();
  const [lo, hi] = vr || refRange();
  const base = new Date(lo);
  const byCount = !vr && atVideo != null && state.videoLen > 0;
  let best = null;
  for (const off of [-2, -1, 0, 1, 2]) {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + off, h, mi, 0, 0).getTime() + s * 1000;
    const dist = d < lo ? lo - d : d > hi ? d - hi : 0;
    const count = byCount ? fightsBetween(d - atVideo * 1000, d + (state.videoLen - atVideo) * 1000) : 0;
    if (!best || count > best.count || (count === best.count && dist < best.dist)) best = { ms: d, dist, count };
  }
  return best.ms;
}
// 這段本機時間內有幾把（有重疊就算）
function fightsBetween(from, to) {
  const b = state.report.startTime;
  return state.report.fights.filter((f) => b + f.startTime < to && b + f.endTime > from).length;
}
function refRange() {
  const base = state.report.startTime;
  if (state.fight) return [base + state.fight.startTime, base + state.fight.endTime];
  const list = zoneFights();
  if (list.length) return [base + list[0].startTime, base + list[list.length - 1].endTime];
  return [state.report.startTime, state.report.endTime];
}

// ---------- YouTube ----------
window.onYouTubeIframeAPIReady = () => {
  ytReady = true;
  if (pendingVideo) createPlayer(pendingVideo);
};
if (window.YT?.Player) ytReady = true; // 這個檔案是 module，可能比 YouTube API 晚執行
function createPlayer(videoId, { clean = false, start = 0 } = {}) {
  clearBrowse();
  if (!ytReady) { pendingVideo = videoId; return Promise.resolve(); }
  $('videoEmpty').hidden = true;
  if (player && !clean && !player.__clean) { player.cueVideoById(videoId); return Promise.resolve(); }
  if (player) { player.destroy(); player = null; }
  // clean：沒有控制列與按鈕的播放器，讀取畫面時鐘時用，避免 YouTube 的按鈕蓋住右上角時鐘
  const vars = clean
    ? { rel: 0, playsinline: 1, origin: location.origin, controls: 0, disablekb: 1, fs: 0, iv_load_policy: 3, start: Math.floor(start) }
    : { rel: 0, playsinline: 1, origin: location.origin, modestbranding: 1, start: Math.floor(start) };
  return new Promise((resolve) => {
    const p = new YT.Player('player', {
      videoId,
      playerVars: vars,
      events: {
        onReady: () => { updateVideoLen(); resolve(); },
        onStateChange: (e) => { updateVideoLen(); if (!clean) browseOnState(e.data); $('playBtn').textContent = e.data === YT.PlayerState.PLAYING ? '❚❚' : '▶︎'; },
        onError: (e) => banner(`YouTube 播放器錯誤（代碼 ${e.data}）。私人影片無法嵌入，請把影片設成「不公開」。`),
      },
    });
    p.__clean = clean;
    player = p;
  });
}
// 影片長度要等播放器載入後才知道；知道後重新依影片時段篩選場次
function updateVideoLen() {
  const len = playerReady() ? player.getDuration() : 0;
  if (!(len > 0) || Math.abs(len - state.videoLen) < 1) return;
  state.videoLen = len;
  if (state.report && state.cal) { refreshFilters(); fillCalDate(); rematchCalDate(); }
}
const playerReady = () => player && typeof player.getCurrentTime === 'function';
const isPlaying = () => playerReady() && player.getPlayerState?.() === YT.PlayerState.PLAYING;
function curVideo() { return playerReady() ? player.getCurrentTime() : NaN; }
function seekVideo(sec) {
  clearBrowse();
  if (playerReady()) player.seekTo(Math.max(0, sec), true);
}
function seekFightT(t) {
  if (!state.cal) { needCal(); return; }
  seekVideo(wallToVideo(fightWall(state.fight, t)));
}
function needCal() {
  banner('還沒有校正：先在左邊點一把這部影片裡打的場次，再到「時間校正」按「讀取畫面時鐘自動校正」（或用方法一、二）。', 'info');
  $('calPanel').open = true;
}

// ---------- log 清單 ----------
// Chrome／Edge 可以選「資料夾」，之後每次打開都會列出裡面的 Network_*.log；其他瀏覽器一次選一個檔案
const canPickDir = 'showDirectoryPicker' in window;
async function refreshLogList({ ask = false } = {}) {
  const files = state.logs.filter((l) => l.file || l.own || l.ffl); // 直接選的、拖進來的檔案和 FFLogs 報告保留
  let fromDir = [];
  if (state.dir && (await ensurePermission(state.dir, ask))) {
    try { fromDir = await listLogs(state.dir); } catch { fromDir = []; }
  }
  state.logs = [...files, ...fromDir];
  renderLogList();
}
function renderLogList() {
  const sel = $('logSel');
  const last = lsGet('logName', '');
  const opts = state.logs.map((l, i) => {
    if (l.ffl) return `<option value="${i}">${esc(l.name)}</option>`;
    const d = new Date(l.mtime);
    const when = `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    return `<option value="${i}">${esc(l.name)}（${when} · ${fmtSize(l.size)}）</option>`;
  });
  if (!opts.length) {
    const hint = state.dir ? `按「選擇資料夾…」重新開啟 ${state.dir.name}` : canPickDir ? '請按「選擇資料夾…」或「選擇檔案…」' : '請按「選擇檔案…」';
    opts.push(`<option value="">${esc(hint)}</option>`);
  }
  sel.innerHTML = opts.join('');
  const idx = state.logs.findIndex((l) => l.name === last);
  if (state.logs[0]?.file || state.logs[0]?.own) sel.value = '0';
  else if (idx >= 0) sel.value = String(idx);
}
async function pickDir() {
  try {
    // 上次選的資料夾還在的話，重新要求權限就好
    if (state.dir && !state.logs.some((l) => l.handle && !l.own) && (await ensurePermission(state.dir, true))) {
      await refreshLogList();
      if (state.logs.some((l) => l.handle && !l.own)) return;
    }
    const dir = await window.showDirectoryPicker({ id: 'actlogs', mode: 'read' });
    state.dir = dir;
    await saveHandle('logDir', dir);
    await refreshLogList();
    if (!state.logs.some((l) => l.handle && !l.own)) banner(`「${dir.name}」裡沒有 Network_*.log。請選 ACT／IINACT 存 log 的資料夾。`, 'info');
    else banner(null);
  } catch (e) {
    // Chrome 擋下 AppData 時只會跳它自己的提示，網頁收到的只是「取消」，所以取消時都提醒一次
    if (e.name === 'AbortError') banner(SYS_DIR_HINT, 'info');
    else banner('無法開啟資料夾：' + e.message + '　' + SYS_DIR_HINT, 'info');
  }
}
// ACT 預設把 log 存在 %APPDATA%（C:\Users\你\AppData\Roaming），Chrome／Edge 不讓網頁讀那裡
const SYS_DIR_HINT =
  '如果瀏覽器說資料夾「含有系統檔案」無法開啟：ACT 預設把 log 存在 C:\\Users\\你的名字\\AppData 裡，Chrome／Edge 不允許網頁讀取那裡，這是瀏覽器的限制。' +
  '解法一（推薦）：到 ACT 的 Plugins → FFXIV Settings，把 log 存放位置改到別的資料夾（例如 D:\\ACTLogs 或「文件」裡），再按「選擇資料夾…」選新位置。' +
  '解法二：按「選擇檔案…」直接選 Network_*.log（單一檔案不會被擋，但 ACT 寫入新內容後要再選一次同一個檔案）。';

// 用「選擇檔案…」開、ACT 又正在寫入時的替代做法
const FILE_ALT_HINT =
  '　「選擇檔案…」只能拿到選取當下的快照，ACT 開著時幾乎一定會失敗。可以：' +
  '①把 log 檔從檔案總管直接拖進這個網頁（瀏覽器允許的話，ACT 開著也能讀）；' +
  '②到 ACT 的 Plugins → FFXIV Settings 把 log 位置改到 AppData 以外，改用「選擇資料夾…」；' +
  '③在檔案總管把 log 複製一份，選複本；④打完把 ACT 關掉再選。';

// 「選擇檔案…」拿到的檔案是快照，ACT 之後寫入新內容就讀不到了，要重新選
async function fileStale(f) {
  try { await f.slice(Math.max(0, f.size - 1)).arrayBuffer(); return false; } catch { return true; }
}

// ---------- 背景解析 ----------
let worker = null;
let rpcSeq = 0;
const rpcWait = new Map();
let onParseProgress = null;
function rpc(msg) {
  if (!worker) {
    worker = new Worker('parser-worker.js?v=dev', { type: 'module' });
    worker.onmessage = (e) => {
      const d = e.data;
      if (d.type === 'progress') { onParseProgress?.(d.ratio); return; }
      const w = rpcWait.get(d.id);
      if (!w) return;
      rpcWait.delete(d.id);
      if (d.error) w.reject(Object.assign(new Error(d.error), { code: d.code }));
      else w.resolve(d.result);
    };
    worker.onerror = (e) => {
      for (const w of rpcWait.values()) w.reject(new Error(e.message || '解析程式發生錯誤'));
      rpcWait.clear();
    };
  }
  const id = ++rpcSeq;
  return new Promise((resolve, reject) => {
    rpcWait.set(id, { resolve, reject });
    worker.postMessage({ ...msg, id });
  });
}

// ---------- 載入 ----------
async function loadAll() {
  const entry = state.logs[Number($('logSel').value)];
  const videoId = parseVideoId($('videoInput').value);
  if (ffl.parseReportUrl($('videoInput').value)) { // 把 FFLogs 網址貼到影片欄位了
    const url = $('videoInput').value;
    $('videoInput').value = '';
    openFflogs(url);
    return;
  }
  if (!entry || $('logSel').value === '') { banner('請先選擇當天的 log（ACT／IINACT 的 Network_*.log）。'); return; }
  banner(null);
  lsSet('video', $('videoInput').value.trim());
  lsSet('logName', entry.name);

  const list = $('pullList');
  list.innerHTML = '<p class="muted pad">讀取 log 中…</p>';
  const t0 = performance.now();
  try {
    const file = entry.file;
    if (file && !entry.sample && (await fileStale(file))) {
      throw Object.assign(new Error('這個 log 在選取之後被 ACT 寫入了新內容，瀏覽器不讓網頁讀更新後的檔案。'), { code: 'notReadable' });
    }
    if (entry.handle && !(await ensurePermission(entry.own ? entry.handle : state.dir, true))) {
      throw new Error(entry.own ? '沒有讀取這個檔案的權限，請重新把檔案拖進來。' : '沒有讀取資料夾的權限，請重新按「選擇資料夾…」。');
    }
    onParseProgress = (ratio) => {
      list.innerHTML = `<p class="muted pad">解析 log 中… ${Math.round(ratio * 100)}%<br><span class="small">log 只在你的瀏覽器裡解析，不會上傳。</span></p>`;
    };
    // 有 handle 時交給背景執行緒一段一段重新取得最新內容，ACT 正在寫入也讀得到
    if (entry.ffl) {
      list.innerHTML = '<p class="muted pad">從 FFLogs 讀取中…</p>';
      state.report = state.online = await ffl.openReport(entry.ffl);
    } else {
      state.report = await rpc(entry.handle ? { type: 'parse', handle: entry.handle } : { type: 'parse', file });
      state.online = null;
    }
    console.log(`[log] ${state.report.lines ?? 'FFLogs'} 行、${state.report.fights.length} 把，${((performance.now() - t0) / 1000).toFixed(1)} 秒`);
  } catch (e) {
    list.innerHTML = '';
    if (e.code === 'login') { startFflLogin(entry); return; }
    if (e.code === 'notReadable' && !entry.handle) banner(e.message + FILE_ALT_HINT);
    else banner((entry.ffl ? '讀取 FFLogs 失敗：' : '解析失敗：') + e.message);
    return;
  } finally {
    onParseProgress = null;
  }
  state.notes = storePrefix('note:');
  state.fight = null;
  state.fightId = null;

  const sameVideo = videoId && videoId === state.videoId;
  if (videoId) {
    if (!sameVideo) {
      state.videoId = videoId;
      state.videoLen = 0;
      createPlayer(videoId);
    }
    state.cal = storeGet('cal:' + videoId);
    if (sameVideo) updateVideoLen(); // 換影片時播放器還回報舊影片的長度，等它載入好再更新
  } else {
    state.videoId = null;
    state.cal = null;
    banner('沒有影片網址：可以先看時間軸，但不能跳到影片。', 'info');
  }
  state.day = null;
  // FFLogs 網址指定的那一把：先選起來，日期和副本篩選就會跟著它
  const fights = state.report.fights;
  const want = entry.fight === 'last' ? fights[fights.length - 1] : entry.fight ? fights.find((f) => f.id === entry.fight) : null;
  if (want) { state.fight = want; state.zone = want.name; }
  updateCalStatus();
  refreshFilters();
  if (want && state.fight === want) selectFight(want.id, { seek: Boolean(state.cal) });
  if (videoId && !state.cal) {
    banner('這部影片還沒校正：先在左上選日期、在左邊點一把這部影片裡打的場次，再打開「時間校正」按「讀取畫面時鐘自動校正」。', 'info');
    $('calPanel').open = true;
  }
  rematchCalDate();
}

// 重新整理日期／副本篩選與場次列表
function refreshFilters() {
  fillDays();
  fillZones();
  fillJobs();
  renderPulls();
  const list = zoneFights();
  if (state.fight && list.includes(state.fight)) { markActivePull(); return; }
  if (list.length) selectFight(list[0].id, { seek: false });
  else {
    state.fight = null;
    state.fightId = null;
    state.data = null;
    $('tlCanvas').innerHTML = '<div class="tl-empty">沒有可顯示的戰鬥。</div>';
  }
}

function calOffset() {
  const c = state.cal;
  if (!c) return 0;
  const b = c.base || c;
  return Math.round((c.anchorVideo - b.anchorVideo - (c.anchorWall - b.anchorWall) / 1000) * 100) / 100;
}
function updateOffsetUI() {
  const off = calOffset();
  const inp = $('offsetInput');
  if (document.activeElement !== inp) inp.value = off.toFixed(1);
  inp.disabled = !state.cal;
  $('offsetReset').disabled = !state.cal || off === 0;
  inp.closest('.offset').classList.toggle('moved', off !== 0);
}
// 手動調整時間軸：把標記往影片後面（正）或前面（負）移，以自動校正結果為基準
function setOffset(sec) {
  if (!state.cal) { needCal(); return; }
  const c = state.cal;
  const b = c.base || { anchorVideo: c.anchorVideo, anchorWall: c.anchorWall };
  sec = Math.round(sec * 100) / 100;
  setCal(b.anchorVideo + sec, b.anchorWall, b);
}
// 「影片日期」選單：時鐘只有時間沒有日期，配錯天時可以整段往前／往後移一天
const DAY_MS = 86_400_000;
function fillCalDate() {
  const row = $('calDateRow');
  const hint = $('rangeHint');
  if (!state.cal || !state.report) { row.hidden = true; hint.hidden = true; return; }
  row.hidden = false;
  // 左邊列表上方的提示：目前對到哪一天，配錯天可以點過去改
  const s0 = new Date(videoToWall(0));
  hint.hidden = false;
  hint.innerHTML = `影片日期：<b>${s0.getMonth() + 1}/${s0.getDate()} ${fmtClock(s0.getTime()).slice(0, 5)} 開始</b><br>場次對不上？<a href="#" id="fixDateLink">點這裡手動改日期</a>`;
  const len = state.videoLen || 0;
  const opts = [];
  // 前後兩天，加上這份 log 裡同一時段有打本的所有日期
  const days = new Set([-2, -1, 0, 1, 2, ...(len ? calDayCounts().keys() : [])]);
  for (const k of [...days].sort((a, b) => a - b)) {
    const start = videoToWall(0) + k * DAY_MS;
    const d = new Date(start);
    const n = len ? fightsBetween(start, start + len * 1000) : null;
    opts.push(`<option value="${k}">${d.getMonth() + 1}/${d.getDate()} ${fmtClock(start).slice(0, 5)} 開始${n != null ? `（影片內 ${n} 把）` : ''}</option>`);
  }
  $('calDateSel').innerHTML = opts.join('');
  $('calDateSel').value = '0';
}
// 這份 log 裡，影片時段往前／往後移幾天會有場次：移幾天 -> 幾把
function calDayCounts() {
  const [lo, hi] = videoRange();
  const out = new Map();
  for (const f of state.report.fights) {
    const near = Math.round((fightWall(f, 0) - lo) / DAY_MS);
    for (const k of [near - 1, near, near + 1]) {
      if (out.has(k)) continue;
      const n = fightsBetween(lo + k * DAY_MS, hi + k * DAY_MS);
      if (n) out.set(k, n);
    }
  }
  return out;
}
// 校正記住的日期在這份 log 裡沒有場次（例如之前用別天的 log 校正過）：時鐘的時間沿用，日期改配場次最多的那一天
function rematchCalDate() {
  if (!state.cal || !state.report || !videoRange()) return;
  const counts = calDayCounts();
  if (counts.has(0) || !counts.size) return;
  const [k] = [...counts].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0];
  const label = () => { const d = new Date(videoToWall(0)); return `${d.getMonth() + 1}/${d.getDate()}`; };
  const from = label();
  shiftCalDays(k);
  banner(`這部影片之前校正成 ${from}，但這份 log 那天的影片時段沒有場次，已改成 ${label()}。不對的話請在「時間校正」的「日期」選單修改。`, 'info');
}
function shiftCalDays(k) {
  const c = state.cal;
  if (!c || !k) return;
  const b = c.base || c;
  state.rangeOnly = true;
  $('rangeOnly').checked = true;
  setCal(c.anchorVideo, c.anchorWall + k * DAY_MS, { anchorVideo: b.anchorVideo, anchorWall: b.anchorWall + k * DAY_MS });
}
function updateCalStatus() {
  updateOffsetUI();
  fillCalDate();
  const el = $('calStatus');
  if (state.cal) {
    const how = '已校正';
    const off = calOffset();
    const adj = off ? `（手動偏移 ${off > 0 ? '+' : ''}${off.toFixed(1)} 秒）` : '';
    const d0 = new Date(videoToWall(0));
    el.textContent = `${how}：影片 0:00 ＝ ${d0.getMonth() + 1}/${d0.getDate()} ${fmtClock(videoToWall(0), true)}${adj}`;
    el.classList.add('ok');
  } else {
    el.textContent = '尚未校正';
    el.classList.remove('ok');
  }
}
// base：自動校正（直播時間／讀取時鐘／方法一、二）的結果；手動微調只改 anchorVideo，偏移量＝和 base 的差
async function setCal(anchorVideo, anchorWall, base = null) {
  if (!base) {
    // 新的校正：列表直接切到影片時段內的場次
    state.rangeOnly = true;
    $('rangeOnly').checked = true;
  }
  state.cal = { anchorVideo, anchorWall, base: base || { anchorVideo, anchorWall } };
  updateCalStatus();
  banner(null);
  if (state.videoId) saveStore('cal:' + state.videoId, state.cal);
  renderPlayhead(true);
  refreshFilters();
}

// ---------- 我的職業（第一視角） ----------
// 職業選單：選了場次後只列出這一把隊伍裡有的職業；還沒選場次時列出全部
function renderJobOptions(fight) {
  const sel = $('jobSel');
  const groups = [['tank', '坦克'], ['healer', '治療'], ['melee', '近戰'], ['ranged', '遠程物理'], ['caster', '魔法']];
  const inFight = fight ? new Set(fight.players.map((p) => p.job).filter(Boolean)) : null;
  let html = groups
    .map(([role, label]) => {
      const opts = Object.entries(JOBS)
        .filter(([k, v]) => v[1] === role && (!inFight || inFight.has(k)))
        .map(([k, v]) => `<option value="${k}">${v[0]}</option>`)
        .join('');
      return opts ? `<optgroup label="${label}">${opts}</optgroup>` : '';
    })
    .join('');
  // 之前選的職業這一把沒有：仍保留在最上面，讓使用者知道目前選的是什麼
  if (inFight && state.job && !inFight.has(state.job)) {
    html = `<option value="${state.job}">${esc(jobName(state.job))}（這一把沒有）</option>` + html;
  }
  sel.innerHTML = html;
  sel.value = state.job;
}
function fillJobs() {
  // 預設：這部影片上次選的職業 → log 記錄者（ACT 的主角，通常就是第一視角）在這段時間最常玩的職業
  const meId = state.report.me?.id;
  const count = {};
  for (const f of zoneFights()) {
    const p = f.players.find((x) => x.id === meId);
    if (p?.job) count[p.job] = (count[p.job] || 0) + 1;
  }
  const meJob = Object.entries(count).sort((a, b) => b[1] - a[1])[0]?.[0];
  const saved = (state.videoId && lsGet('job:' + state.videoId, '')) || meJob || lsGet('job', '');
  // FFLogs 報告不知道記錄者是誰：上次選的職業都沒出現時，先用第一位玩家的職業，至少看得到技能
  const jobs = state.online ? new Set(zoneFights().flatMap((f) => f.players.map((p) => p.job))) : null;
  state.job = (jobs?.size && !jobs.has(saved) ? [...jobs][0] : saved) || 'Paladin';
  renderJobOptions(state.fight && zoneFights().includes(state.fight) ? state.fight : null);
  fillGcdInput();
}

// 依選的職業找出這一把裡的「我」；同職業有兩個人時優先選 log 記錄者
function resolveMe(f) {
  const same = f.players.filter((p) => p.job === state.job);
  if (!same.length) return null;
  return same.find((p) => p.id === state.report.me?.id) || same[0];
}

// ---------- 場次篩選與列表 ----------
// 先依影片時段篩選（多天的 log 只留影片那段時間），再依副本篩選
// 已校正：依影片時段篩選；還沒校正（或取消勾選）：依日期篩選
function rangeFights() {
  const r = state.rangeOnly ? videoRange() : null;
  if (r) {
    const base = state.report.startTime;
    return state.report.fights.filter((f) => base + f.startTime < r[1] && base + f.endTime > r[0]);
  }
  if (state.day && state.day !== '__all') return state.report.fights.filter((f) => fightDay(f) === state.day);
  return state.report.fights;
}
function fillDays() {
  const sel = $('daySel');
  const useRange = state.rangeOnly && videoRange();
  const counts = new Map();
  for (const f of state.report.fights) { const k = fightDay(f); counts.set(k, (counts.get(k) || 0) + 1); }
  const days = [...counts.keys()].sort().reverse();
  if (useRange || days.length <= 1) { sel.innerHTML = ''; state.day = null; return; }
  sel.innerHTML = days.map((k) => `<option value="${k}">${dayLabel(k)}（${counts.get(k)} 把）</option>`).join('') + '<option value="__all">全部日期</option>';
  // 預設：選取中那一把的日期 → 最近一天
  if (!state.day || (state.day !== '__all' && !counts.has(state.day))) state.day = state.fight ? fightDay(state.fight) : days[0];
  sel.value = state.day;
}
function fillZones() {
  const counts = new Map();
  for (const f of rangeFights()) counts.set(f.name, (counts.get(f.name) || 0) + 1);
  const zones = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const sel = $('zoneSel');
  const prev = state.zone;
  if (zones.length <= 1) { sel.innerHTML = ''; state.zone = zones[0]?.[0] ?? null; return; }
  sel.innerHTML = zones.map(([z, n]) => `<option value="${esc(z)}">${esc(z)}（${n} 把）</option>`).join('') + '<option value="__all">全部副本</option>';
  state.zone = prev && (prev === '__all' || counts.has(prev)) ? prev : zones[0][0];
  sel.value = state.zone;
}
const zoneFights = () => rangeFights().filter((f) => !state.zone || state.zone === '__all' || f.name === state.zone);
const noteKey = (f) => `note:${state.report.startTime + f.startTime}`;

function fightLabel(f) {
  if (f.kill) return { text: '擊殺', cls: 'kill' };
  if (f.boss) return { text: `${f.boss.name} ${f.boss.hp != null ? f.boss.hp.toFixed(1) + '%' : ''}`, cls: '' };
  return { text: '滅團', cls: '' };
}
function renderPulls() {
  const list = $('pullList');
  const fights = zoneFights();
  if (!fights.length) {
    const r = state.rangeOnly ? videoRange() : null;
    list.innerHTML = r
      ? `<p class="muted pad">影片時段（${dayLabel(dayKey(r[0]))} ${fmtClock(r[0]).slice(0, 5)}～${fmtClock(r[1]).slice(0, 5)}）內沒有戰鬥。請確認 log 有包含影片那天，或取消勾選「只看影片時段內的場次」。</p>`
      : '<p class="muted pad">沒有戰鬥紀錄。</p>';
    return;
  }
  let html = '';
  let lastGroup = null;
  fights.forEach((f, i) => {
    const day = dayLabel(fightDay(f)); // 和日期選單一樣用「打本日」：凌晨 6 點前算前一天
    const group = `${f.name}｜${day}`;
    if (group !== lastGroup) { html += `<div class="pull-group">${esc(f.name)} · ${day}</div>`; lastGroup = group; }
    const lab = fightLabel(f);
    const dur = (f.endTime - f.startTime) / 1000;
    const note = state.notes[noteKey(f)];
    html += `<button class="pull" data-fight="${f.id}" title="${esc(lab.text)}">
      <span class="pull-no">#${i + 1}</span>
      <span class="pull-res ${lab.cls}">${esc(lab.text)}</span>
      <span>${fmtDur(dur)}</span>
      <span class="pull-meta">${fmtClock(state.report.startTime + f.startTime)} 開打${f.deaths ? ` · 死亡 ${f.deaths}` : ''}${note ? ' · <span class="pull-note" title="' + esc(note) + '">有筆記</span>' : ''}</span>
    </button>`;
  });
  list.innerHTML = html;
  markActivePull();
  if (!$('funPanel').hidden) renderFun();
}
function markActivePull() {
  document.querySelectorAll('.pull').forEach((b) => b.classList.toggle('active', Number(b.dataset.fight) === state.fightId));
  document.querySelector('.pull.active')?.scrollIntoView({ block: 'nearest' });
}

// ---------- 選取一把 ----------
const WIPE_LEAD = 30; // 滅團前幾秒
// 點場次時要跳到這一把的第幾秒；打不到 30 秒就滅團的，從開打前開始看
function pullJumpT(f) {
  const start = -Math.max(state.lead, 3);
  if (state.pullJump !== 'wipe') return start;
  return Math.max(start, (f.wipeTime - f.startTime) / 1000 - WIPE_LEAD);
}
async function selectFight(id, { seek = true } = {}) {
  const f = state.report.fights.find((x) => x.id === id);
  if (!f) return;
  state.fightId = id;
  state.fight = f;
  markActivePull();
  loadNote();
  if (seek) {
    if (state.cal) seekVideo(wallToVideo(fightWall(f, pullJumpT(f))));
    else needCal();
  }
  await loadFightData();
  // 影片暫停或沒有影片時，時間軸不會自己捲動，直接捲到要看的地方
  if (seek && state.follow && state.fightId === id && state.data?.fightId === id) {
    const sc = $('tlScroll');
    sc.scrollLeft = (Math.max(state.t0, pullJumpT(f)) - state.t0) * state.px - sc.clientWidth * 0.3;
  }
}

async function loadFightData() {
  const token = ++state.loadingFight;
  clearBrowse();
  renderJobOptions(state.fight);
  const me = resolveMe(state.fight);
  state.playerId = me?.id ?? null;
  $('jobWho').textContent = me
    ? `＝ ${me.name}`
    : `這一把隊伍裡沒有${jobName(state.job)}（隊伍：${state.fight.players.map((p) => jobName(p.job)).join('、')}）`;
  $('tlCanvas').innerHTML = '<div class="tl-empty">讀取這一把的事件中…</div>';
  try {
    const data = await fightData(state.fightId, state.playerId || '');
    if (token !== state.loadingFight) return; // 已經切到別把
    state.data = data;
    renderTimeline();
  } catch (e) {
    if (token !== state.loadingFight) return;
    state.data = null;
    $('tlCanvas').innerHTML = `<div class="tl-empty">讀取失敗：${esc(e.message)}</div>`;
  }
}

// 從背景解析程式拿這一把的事件，再用 XIVAPI 補上技能分類與圖示
async function fightData(fightId, playerId, online = state.online) {
  const raw = online ? await online.fight(fightId, playerId) : await rpc({ type: 'fight', fightId, playerId });
  // 道具（爆發藥等）和技能分開查；坐騎召喚直接略過
  const mine = raw.mine.filter((c) => !isMountAbility(c.id));
  const itemOf = new Map(mine.map((c) => [c, itemFromAbility(c.id)]).filter(([, it]) => it));
  const items = await lookupItems([...itemOf.values()].map((it) => it.item));
  const info = await lookupActions([...mine, ...raw.boss].filter((c) => !itemOf.has(c)).map((c) => c.id));
  const decorate = (c) => {
    const it = itemOf.get(c);
    if (it) {
      const d = items[it.item];
      // 只顯示藥品（爆發藥等）；食物、寵物召喚等標成 hidden
      const potion = /gemdraught|tincture|draught|elixir/i.test(d?.name || '');
      return {
        ...c,
        name: potion ? '爆發藥' : d?.name || `道具 #${it.item}`,
        detail: d?.name ? `${d.name}${it.hq ? ' HQ' : ''}` : '',
        kind: d?.medicine ? 'item' : 'hidden',
        icon: d?.icon ?? null,
        gcd: false,
        recast: 0,
      };
    }
    const a = info[c.id];
    return {
      ...c,
      name: c.name || a?.name || `#${c.id}`,
      kind: c.pet ? 'pet' : a?.kind ?? 'other',
      icon: a?.icon ?? null,
      gcd: Boolean(a?.gcd),
      recast: a?.recast ?? 0,
    };
  };
  const casts = mine.map(decorate).filter((c) => c.kind !== 'auto' && c.kind !== 'hidden');
  return {
    fightId,
    playerId,
    duration: raw.duration,
    preStart: Math.min(0, ...casts.map((c) => c.castStart ?? c.t)),
    phases: raw.phases,
    down: raw.down || [],
    casts,
    boss: raw.boss.map(decorate),
    deaths: raw.deaths,
  };
}

// ---------- 死法統計（趣味） ----------
// 只頒準確度高的獎項：死最多、最常第一個倒、撞電網、非坦克吃死刑、滿血被一招秒殺、帶著易傷還硬吃、死亡宣告時間到、一招團滅
const AWARDS = [
  { key: 'most', icon: '⚰️', title: '地板常客', desc: '死最多次' },
  { key: 'first', icon: '🚩', title: '開路先鋒', desc: '最常是該把第一個倒下的人' },
  { key: 'wall', icon: '⚡', title: '電網之友', desc: '走出（或被擊退出）場地邊界，撞到電網', list: true },
  { key: 'buster', icon: '⚖️', title: '把你加入減傷軸', desc: '不是坦克，卻吃到死刑（只該打坦克的強力單體攻擊）被打死', list: true },
  { key: 'oneshot', icon: '🔪', title: '一刀入魂', desc: '滿血（90% 以上）被一招直接打死', list: true },
  { key: 'vuln', icon: '🎯', title: '易傷收藏家', desc: '身上帶著受傷加重（易傷）還硬吃，被打死', list: true },
  { key: 'doom', icon: '💀', title: '死神的約定', desc: '死亡宣告時間到', list: true },
  { key: 'wipe', icon: '🌊', title: '一招團滅', desc: '同一招在幾秒內帶走 6 人以上', list: true, team: true },
];
const LOG_ONLY_AWARDS = new Set(['wall', 'buster', 'oneshot', 'vuln', 'doom']); // FFLogs 模式沒有去拿這些獎項需要的資料
function killText(d) {
  if (d.dot) return '被持續傷害（DoT）殺死';
  if (!d.ability) return '死因不明';
  return d.killer ? `被 ${d.killer} 的「${d.ability}」殺死` : `被「${d.ability}」殺死`;
}
let funToken = 0;
async function renderFun() {
  const body = $('funBody');
  const fights = state.report ? zoneFights() : [];
  if (!fights.length) { $('funScope').textContent = ''; body.innerHTML = '<p class="muted">左邊的列表沒有場次。</p>'; return; }
  const token = ++funToken;
  const ids = fights.map((f) => f.id);
  const byFight = state.online ? state.online.deaths(ids) : await rpc({ type: 'deaths', fightIds: ids });
  if (token !== funToken) return;

  const people = new Map(); // 名字 -> { name, job, me, count: {most, first, ...} }
  const items = { wall: [], buster: [], oneshot: [], vuln: [], doom: [], wipe: [] };
  const others = new Map(); // 名字 -> [死亡]
  let total = 0;
  const person = (f, d) => {
    const p = f.players.find((x) => x.id === d.target);
    const name = p ? p.name : d.name;
    let e = people.get(name);
    if (!e) people.set(name, (e = { name, job: p?.job, me: false, count: {} }));
    if (resolveMe(f)?.id === d.target) e.me = true;
    return e;
  };
  const bump = (e, k) => { e.count[k] = (e.count[k] || 0) + 1; };
  fights.forEach((f, idx) => {
    const list = byFight[f.id] || [];
    // 一招團滅：同一招 4 秒內 6 人以上
    const wipeSet = new Set();
    list.forEach((d, i) => {
      if (!d.ability || wipeSet.has(i)) return;
      const grp = list.map((x, j) => j).filter((j) => list[j].ability === d.ability && Math.abs(list[j].t - d.t) <= 4);
      if (grp.length >= 6) {
        grp.forEach((j) => wipeSet.add(j));
        items.wipe.push({ fightId: f.id, no: idx + 1, t: d.t, text: `被 ${d.killer || 'Boss'} 的「${d.ability}」帶走 ${grp.length} 人` });
      }
    });
    list.forEach((d, i) => {
      total++;
      const e = person(f, d);
      bump(e, 'most');
      if (i === 0) bump(e, 'first');
      const occ = { fightId: f.id, no: idx + 1, t: d.t, who: e.name, me: e.me, text: killText(d) };
      let awarded = wipeSet.has(i);
      if (!d.dot && d.hpPct != null && d.hpPct >= 0.9 && d.byAgo != null && d.byAgo <= 4) { bump(e, 'oneshot'); items.oneshot.push(occ); awarded = true; }
      if (!d.dot && d.vuln > 0) { bump(e, 'vuln'); items.vuln.push({ ...occ, text: `${occ.text}，易傷 ${d.vuln} 層` }); awarded = true; }
      if (d.doom) { bump(e, 'doom'); items.doom.push(occ); awarded = true; }
      if (d.buster) { bump(e, 'buster'); items.buster.push(occ); awarded = true; }
      if (d.wall) { bump(e, 'wall'); items.wall.push({ ...occ, text: '撞到場地邊界' }); awarded = true; }
      if (!awarded) {
        if (!others.has(e.name)) others.set(e.name, { e, list: [] });
        others.get(e.name).list.push(occ);
      }
    });
  });
  $('funScope').textContent = `範圍：左邊列表 ${fights.length} 把，共 ${total} 次死亡`;
  if (!total) { body.innerHTML = '<p class="muted">這些場次都沒有人死亡，全員優秀！</p>'; return; }

  const who = (e) => `<span class="${e.me ? 'me' : ''}">${esc(e.name)}${e.job ? `（${esc(jobName(e.job))}）` : ''}${e.me ? '・我' : ''}</span>`;
  const occBtn = (o, withWho = true) =>
    `<button type="button" data-fight="${o.fightId}" data-t="${o.t}">#${o.no} ${fmtDur(o.t)} ${withWho && o.who ? esc(o.who) + ' ' : ''}<span class="cause">（${esc(o.text)}）</span></button>`;
  const cards = AWARDS.map((a) => {
    if (state.online && LOG_ONLY_AWARDS.has(a.key)) return `<div class="award none"><h4>${a.icon} ${a.title}</h4><div class="desc">${a.desc}</div>FFLogs 報告無法判斷，請改用 log 檔</div>`;
    if (a.team) {
      const list = items.wipe;
      if (!list.length) return `<div class="award none"><h4>${a.icon} ${a.title}</h4><div class="desc">${a.desc}</div>從缺</div>`;
      return `<div class="award"><h4>${a.icon} ${a.title}</h4><div class="desc">${a.desc}</div><div class="winner">🏅 全隊 × ${list.length} 次</div><div class="occ">${list.map((o) => occBtn(o, false)).join('')}</div></div>`;
    }
    const ranked = [...people.values()].filter((e) => e.count[a.key]).sort((x, y) => y.count[a.key] - x.count[a.key]);
    if (!ranked.length) return `<div class="award none"><h4>${a.icon} ${a.title}</h4><div class="desc">${a.desc}</div>從缺</div>`;
    const top = ranked[0].count[a.key];
    const winners = ranked.filter((e) => e.count[a.key] === top);
    const rest = ranked.filter((e) => e.count[a.key] < top).slice(0, 5);
    const occ = a.list ? `<div class="occ">${items[a.key].map((o) => occBtn(o)).join('')}</div>` : '';
    return `<div class="award"><h4>${a.icon} ${a.title}</h4><div class="desc">${a.desc}</div>
      <div class="winner">🏅 ${winners.map(who).join('、')} × ${top} 次</div>
      ${rest.length ? `<div class="others">其他：${rest.map((e) => `${esc(e.name)} ${e.count[a.key]}`).join('、')}</div>` : ''}
      ${occ}</div>`;
  }).join('');
  const otherHtml = [...others.values()]
    .sort((x, y) => y.list.length - x.list.length)
    .map(({ e, list }) => `<div class="person"><b class="${e.me ? 'me' : ''}">${esc(e.name)}${e.job ? `（${esc(jobName(e.job))}）` : ''}${e.me ? '・我' : ''}</b> × ${list.length}<div class="occ">${list.map((o) => occBtn(o, false)).join('')}</div></div>`)
    .join('');
  body.innerHTML = `<div class="awards">${cards}</div>${otherHtml ? `<div class="fun-other"><h4>其他死法</h4>${otherHtml}</div>` : ''}`;
}
function toggleFun(show = $('funPanel').hidden) {
  $('funPanel').hidden = !show;
  $('funBtn').classList.toggle('active', show);
  if (show) {
    renderFun();
    $('funPanel').scrollIntoView({ block: 'start', behavior: 'smooth' });
  }
}
$('funBtn').addEventListener('click', () => toggleFun());
$('funClose').addEventListener('click', () => toggleFun(false));
$('funBody').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-fight][data-t]');
  if (!b) return;
  const fightId = Number(b.dataset.fight);
  // 死亡紀錄通常比實際倒地晚 1～2 秒，所以多往前一點
  const t = Number(b.dataset.t) - 2 - state.lead;
  if (state.fightId !== fightId) await selectFight(fightId, { seek: false });
  seekFightT(t);
});

// ---------- 時間軸 ----------
// 使用者自己填的 GCD 秒數，依職業分別記住（裝備不同 GCD 就不同）；沒填回傳 null（自動推算）
function manualGcd() {
  const v = Number(lsGet('gcd:' + state.job, ''));
  return v >= 1 && v <= 3.5 ? v : null;
}
function fillGcdInput() {
  const v = manualGcd();
  $('gcdInput').value = v ? v.toFixed(2) : '';
  $('gcdInput').placeholder = '自動';
}
function renderGcdSummary(ga) {
  const el = $('gcdSummary');
  if (!ga || !ga.gaps.length) { el.textContent = ''; return; }
  const parts = [ga.manual ? `GCD ${ga.gcd.toFixed(2)} 秒（自己填的）` : `GCD 約 ${ga.gcd.toFixed(2)} 秒（推算）`, `共 ${ga.count} 個 GCD`];
  parts.push(ga.idleCount ? `空轉 ${ga.idleCount} 次、合計 ${ga.idleTotal.toFixed(1)} 秒` : '沒有空轉');
  if (ga.stops) parts.push(`停手 ${ga.stops} 次（轉場等，不算空轉）`);
  if (ga.downs) parts.push(`打不到敵人 ${ga.downs} 段（不算空轉）`);
  const pos = state.data.casts.filter((c) => c.positional);
  if (pos.length) {
    const hit = pos.filter((c) => c.positional.ok).length;
    parts.push(`身位 ${hit}/${pos.length}（${Math.round((hit / pos.length) * 100)}%）`);
  }
  el.textContent = parts.join(' · ');
  el.classList.toggle('warn', ga.idleTotal >= 3);
}
function iconHtml(c) {
  if (state.px < 9) return '<div class="tickmark"></div>';
  const pet = c.kind === 'pet' ? ' pet-mark' : c.kind === 'item' ? ' item-mark' : '';
  if (c.icon) return `<img class="icon${pet}" src="${esc(c.icon)}" alt="" loading="lazy" draggable="false">`;
  return `<div class="icon icon-fallback${pet}">${esc((c.name || '?').slice(0, 2))}</div>`;
}
const KIND_LABEL = { gcd: 'GCD', ogcd: 'oGCD', pet: '寵物', item: '藥品', other: '' };
function tip(c, kindLabel) {
  const cast = c.castStart != null && !c.cancelled && c.t > c.castStart ? `（讀條 ${(c.t - c.castStart).toFixed(1)} 秒）` : '';
  return `${fmtDur(c.t, true)}  ${c.name}${c.detail ? `（${c.detail}）` : ''}  ${kindLabel}${cast}${c.cancelled ? '  ※讀條取消或被打斷' : ''}${posText(c.positional)}`;
}
const ZONE_LABEL = { rear: '背面', flank: '側面', front: '正面' };
function posText(p) {
  if (!p) return '';
  const res = p.ok ? '✔ 有打到' : '✘ 沒打到';
  const how = p.how === 'tn' ? '（開了真北）' : p.how === 'guess' ? '（依站位推測）' : '';
  const where = p.zone ? `，當時站在${ZONE_LABEL[p.zone]}` : '';
  return `
身位（${ZONE_LABEL[p.need]}）：${res}${how}${where}`;
}
function posMark(c) {
  const p = c.positional;
  if (!p || state.px < 9) return '';
  return `<span class="pos-mark ${p.ok ? 'ok' : 'miss'}${p.how === 'guess' ? ' guess' : ''}">${p.ok ? '✔' : '✘'}</span>`;
}
// 依序把元素分到不重疊的列，回傳列號
function assignRows(items, startOf, endOf, maxRows) {
  const rowsEnd = [];
  return items.map((it) => {
    const s = startOf(it);
    let r = rowsEnd.findIndex((e) => e <= s);
    if (r === -1) r = rowsEnd.length < maxRows ? rowsEnd.length : rowsEnd.indexOf(Math.min(...rowsEnd));
    rowsEnd[r] = endOf(it);
    return r;
  });
}

// 畫時間軸的各列。X：把「這一把的第幾秒」換成畫面位置；shift：比對軸往後移了幾秒，
// data-t 一律用主時間軸的秒數，點了影片才會跳對地方
function bossLane(boss, X, shift = 0) {
  const px = state.px;
  // 讀條長度畫成色條，重疊時分到兩列
  const rows = assignRows(
    boss,
    (c) => X(c.castStart ?? c.t),
    (c) => Math.max(X(c.t), X(c.castStart ?? c.t) + 6 + Math.min(c.name.length * 11, 140)),
    2
  );
  let h = '';
  boss.forEach((c, i) => {
    const s = c.castStart ?? c.t - 0.3;
    const w = Math.max(4, (c.t - s) * px);
    h += `<div class="ev boss-bar${c.cancelled ? ' cancelled' : ''}" data-t="${s + shift}" style="left:${X(s)}px;width:${w}px;top:${3 + rows[i] * 21}px" title="${esc(tip(c, 'Boss'))}"><span>${esc(c.name)}</span></div>`;
  });
  return `<div class="lane boss">${h}</div>`;
}
function gcdLane(casts, X, shift = 0) {
  const px = state.px;
  let h = '';
  for (const c of casts.filter((c) => c.kind === 'gcd' || c.kind === 'other')) {
    if (c.castStart != null && !c.cancelled && c.t > c.castStart) {
      h += `<div class="cast-bar" style="left:${X(c.castStart)}px;width:${(c.t - c.castStart) * px}px"></div>`;
    }
    const half = px < 9 ? 1 : 12;
    h += `<div class="ev${c.cancelled ? ' cancelled' : ''}" data-t="${c.t + shift}" style="left:${X(c.t) - half}px;top:4px" title="${esc(tip(c, KIND_LABEL[c.kind]))}">${iconHtml(c)}${posMark(c)}</div>`;
  }
  return `<div class="lane gcd">${h}</div>`;
}
// GCD 間隔：每兩個 GCD 之間一段，空轉標紅色、停手（轉場等）灰色、死亡中暗色
function gapLane(ga, X, shift = 0) {
  let h = '';
  for (const g of ga.gaps) {
    const w = (g.to - g.from) * state.px;
    const label =
      g.kind === 'idle' ? `+${g.idle.toFixed(1)}` : g.kind === 'stop' ? `停手 ${g.actual.toFixed(0)}s` : g.kind === 'down' ? '打不到' : g.kind === 'dead' ? '死亡' : '';
    const why =
      g.kind === 'idle'
        ? `空轉 ${g.idle.toFixed(2)} 秒${g.downSec ? `（已扣掉 ${g.downSec.toFixed(1)} 秒打不到敵人的時間）` : ''}`
        : g.kind === 'stop' ? '停手（可能是轉場或 Boss 無法攻擊）'
        : g.kind === 'down' ? '不算空轉：這段時間 Boss 無法選取（或整個隊伍都打不到敵人）'
        : g.kind === 'dead' ? '死亡中' : g.kind === 'pre' ? '開打前' : '正常';
    const title = `${fmtDur(g.from, true)}～${fmtDur(g.to, true)}  ${g.prev} → ${g.next}\n間隔 ${g.actual.toFixed(2)} 秒，最快 ${g.expected.toFixed(2)} 秒 → ${why}`;
    h += `<div class="ev gap ${g.kind}" data-t="${g.from + shift}" style="left:${X(g.from)}px;width:${Math.max(1, w - 1)}px" title="${esc(title)}">${label && w > 24 ? `<span>${esc(label)}</span>` : ''}</div>`;
  }
  return `<div class="lane gap">${h}</div>`;
}
// oGCD、寵物技能和爆發藥（太擠時分兩列）
function ogcdLane(casts, X, shift = 0) {
  const px = state.px;
  const list = casts.filter((c) => c.kind === 'ogcd' || c.kind === 'pet' || c.kind === 'item');
  const size = px < 9 ? 4 : 22;
  const rows = assignRows(list, (c) => X(c.t) - size / 2, (c) => X(c.t) + size / 2 + 1, 2);
  let h = '';
  list.forEach((c, i) => {
    h += `<div class="ev${c.cancelled ? ' cancelled' : ''}" data-t="${c.t + shift}" style="left:${X(c.t) - (px < 9 ? 1 : 10)}px;top:${2 + rows[i] * 23}px" title="${esc(tip(c, KIND_LABEL[c.kind]))}">${iconHtml(c)}</div>`;
  });
  return `<div class="lane ogcd">${h}</div>`;
}

function renderTimeline() {
  const d = state.data;
  const px = state.px;
  const tracks = state.compare;
  const t0 = Math.floor(Math.min(0, d.preStart, ...tracks.map((k) => k.data.preStart + k.shift)) - 1); // 開打前的起手也要畫出來
  const tEnd = Math.max(d.duration, ...tracks.map((k) => k.data.duration + k.shift));
  state.t0 = t0;
  state.tEnd = tEnd;
  const X = (t) => (t - t0) * px;
  const W = Math.max(400, Math.ceil(X(tEnd)) + 60);
  const canvas = $('tlCanvas');
  canvas.style.width = W + 'px';
  const parts = [];

  // 時間刻度
  const step = [5, 10, 15, 30, 60, 120].find((s) => s * px >= 64) || 120;
  const minor = step >= 30 ? step / 3 : step / 5;
  let ruler = '';
  for (let t = Math.ceil(t0 / minor) * minor; t <= tEnd + 0.01; t += minor) {
    const major = Math.abs(t / step - Math.round(t / step)) < 1e-6;
    ruler += `<div class="tick${major ? '' : ' minor'}" style="left:${X(t)}px">${major ? fmtDur(t) : ''}</div>`;
  }
  parts.push(`<div class="lane ruler" id="laneRuler">${ruler}</div>`);

  // 目標區段（依主要敵人推測）
  let ph = '';
  d.phases.forEach((p, i) => {
    const end = d.phases[i + 1]?.t ?? d.duration;
    ph += `<div class="phase-block" style="left:${X(p.t)}px;width:${(end - p.t) * px}px" title="${esc(p.name)}：${fmtDur(p.t, true)} 起">${esc(p.name)}</div>`;
  });
  parts.push(`<div class="lane phase">${ph}</div>`);

  // 我的 Boss 招式、GCD、間隔、oGCD
  const ga = analyzeGcd(d.casts, d.deaths, state.playerId, manualGcd(), d.down);
  const boss = d.boss;
  parts.push(bossLane(boss, X), gcdLane(d.casts, X), gapLane(ga, X), ogcdLane(d.casts, X));
  state.gcdStats = ga;
  renderGcdSummary(ga);

  // 死亡（全隊）
  let dh = '';
  let lines = '';
  for (const x of d.deaths) {
    const a = state.fight.players.find((p) => p.id === x.target);
    const who = a ? `${jobName(a.job)} ${a.name}` : x.name;
    const why = x.ability ? `（${x.ability}）` : '';
    const mine = x.target === state.playerId ? ' style="font-weight:800"' : '';
    dh += `<div class="ev death-mark" data-t="${x.t}" style="left:${X(x.t) - 4}px" title="${esc(`${fmtDur(x.t, true)}  ${who} 死亡${why}`)}"><span${mine}>✝ ${esc(x.target === state.playerId ? '我' : a ? jobName(a.job) : x.name)}</span></div>`;
    lines += `<div class="death-line" style="left:${X(x.t)}px"></div>`;
  }
  parts.push(`<div class="lane death">${dh}</div>`);
  tracks.forEach((k, i) => parts.push(trackLanes(k, i, X)));

  const pre = t0 < 0 ? `<div class="prepull" style="left:0;width:${X(0)}px" title="開打前"></div>` : '';
  canvas.innerHTML = pre + parts.join('') + lines + '<div class="playhead" id="playhead" hidden></div><div class="browse-line" id="browseLine" hidden><button type="button" title="從這裡播放（按 Esc 取消）"></button></div>';
  state.events = [...boss.map((c) => c.castStart ?? c.t), ...d.casts.map((c) => c.t), ...d.deaths.map((x) => x.t)].sort((a, b) => a - b);
  if (!d.casts.length) {
    const msg = state.playerId ? '這一把沒有你的施放紀錄。' : `這一把隊伍裡沒有${jobName(state.job)}，請在上方「我的職業」選擇影片裡你玩的職業。`;
    canvas.insertAdjacentHTML('beforeend', `<div class="tl-empty" style="position:absolute;top:118px;left:8px">${esc(msg)}</div>`);
  }
  renderCompareLabels();
  renderCompareTable();
  renderPlayhead(true);
  renderBrowse();
}

$('tlCanvas').addEventListener('click', (e) => {
  if (!state.data || e.target.closest('.cmp-head')) return;
  const ev = e.target.closest('.ev');
  if (ev) { seekFightT(Number(ev.dataset.t) - state.lead); return; }
  if (e.target.closest('#laneRuler')) {
    const rect = $('tlCanvas').getBoundingClientRect();
    seekFightT((e.clientX - rect.left) / state.px + state.t0);
  }
});

function renderPlayhead(forceScroll = false) {
  const ph = $('playhead');
  if (!ph || !state.data) return;
  const t = videoToFightT(curVideo());
  if (t == null || !isFinite(t) || t < state.t0 - 5 || t > state.data.duration + 5) { ph.hidden = true; return; }
  ph.hidden = false;
  const x = (Math.max(state.t0, t) - state.t0) * state.px;
  ph.style.left = x + 'px';
  const sc = $('tlScroll');
  if (state.follow && !browse && !jumping(curVideo()) && (isPlaying() || forceScroll)) {
    if (x < sc.scrollLeft + 40 || x > sc.scrollLeft + sc.clientWidth * 0.8) sc.scrollLeft = x - sc.clientWidth * 0.3;
  }
}

// ---------- 按住左鍵拉時間軸，播放時從那裡開始 ----------
// browse：正在看的位置。t 是時間軸上的秒數，at 是最後一次拉動的時間。
// 標線固定在畫面左邊三成；只有拉到最前面、軸不能再動時，標線才往左走
let browse = null;
let jump = null; // 剛跳過去、播放器還沒回報新位置：{ v, until }
let wasStopped = true; // 上次播放後停過；緩衝完的「播放中」不算重新播放
let lastV = NaN;
let lastVAt = 0;
const browseAnchor = () => $('tlScroll').clientWidth * 0.3;
const browseX = () => (browse.t - state.t0) * state.px;
function jumping(v) {
  if (jump && (Math.abs(v - jump.v) < 2 || performance.now() > jump.until)) jump = null;
  return Boolean(jump);
}
function clearBrowse() {
  browse = null;
  renderBrowse();
}
function renderBrowse() {
  const el = $('browseLine');
  if (!el) return;
  el.hidden = !browse || !state.cal || !playerReady();
  if (el.hidden) return;
  el.style.left = browseX() + 'px';
  el.firstChild.textContent = `▶︎ ${fmtDur(browse.t)}`;
}
function startBrowse() {
  const sc = $('tlScroll');
  if (!browse) {
    browse = { t: 0, at: 0 };
    browseTo(sc.scrollLeft + browseAnchor());
  }
  browse.at = performance.now();
}
function browseTo(x) {
  browse.t = Math.max(0, Math.min((state.tEnd - state.t0) * state.px, x)) / state.px + state.t0;
  renderBrowse();
}
function browseBy(px) {
  startBrowse();
  browseTo(browseX() + px);
  $('tlScroll').scrollLeft = browseX() - browseAnchor();
}
// 跳到標線的位置。影片沒有錄到那一段就不跳
function browseJump() {
  const v = wallToVideo(fightWall(state.fight, browse.t));
  if (v < 0 || (state.videoLen > 0 && v > state.videoLen)) {
    clearBrowse();
    banner('影片沒有錄到時間軸的這個位置，所以沒有跳過去。', 'info');
    return;
  }
  seekVideo(v);
  jump = { v, until: performance.now() + 4000 };
}
function browseOnState(s) {
  const P = YT.PlayerState;
  if (s === P.PLAYING) {
    noteVideoTime(curVideo());
    if (wasStopped && browse && state.cal && state.data) browseJump();
    wasStopped = false;
  } else if (s !== P.BUFFERING) wasStopped = true;
}
// 使用者自己在 YouTube 的進度條上跳了位置：以影片為準，取消標線
function noteVideoTime(v) {
  const now = performance.now();
  if (browse && Math.abs(v - lastV) > ((now - lastVAt) / 1000) * 2.5 + 1.5) clearBrowse();
  lastV = v;
  lastVAt = now;
}
function browseTick(v) {
  noteVideoTime(v);
  // 播放中只是拉去看一眼：停手 5 秒後回到跟著影片走
  if (browse && isPlaying() && performance.now() - browse.at > 5000) clearBrowse();
}
// 按住左鍵拖動。移動超過 5px 才算拖動，不然就是點一下；觸控用瀏覽器本來的滑動
let drag = null; // { x, moved }
$('tlScroll').addEventListener('pointerdown', (e) => {
  drag = null;
  if (!state.data || e.button !== 0 || e.pointerType !== 'mouse' || e.target === $('tlScroll') || e.target.closest('button, input')) return;
  drag = { x: e.clientX, moved: false };
});
$('tlScroll').addEventListener('pointermove', (e) => {
  if (!drag) return;
  if (!(e.buttons & 1)) { drag = null; $('tlScroll').classList.remove('dragging'); return; }
  const dx = e.clientX - drag.x;
  if (!drag.moved) {
    if (Math.abs(dx) < 5) return;
    drag.moved = true;
    $('tlScroll').setPointerCapture(e.pointerId); // 拖到軸外面也繼續
    $('tlScroll').classList.add('dragging');
  }
  drag.x = e.clientX;
  browseBy(-dx);
});
for (const type of ['pointerup', 'pointercancel']) {
  $('tlScroll').addEventListener(type, () => {
    $('tlScroll').classList.remove('dragging');
    setTimeout(() => { drag = null; }); // 等放開時的 click 過了再清掉
  });
}
$('tlScroll').addEventListener('click', (e) => { if (drag?.moved) e.stopPropagation(); }, true); // 拖動後放開不算點擊
$('tlScroll').addEventListener('dragstart', (e) => e.preventDefault()); // 不要變成拖曳圖示圖片
// 直接拖下面的捲軸也算
$('tlScroll').addEventListener('pointerdown', (e) => {
  if (state.data && e.target === $('tlScroll')) { startBrowse(); renderBrowse(); }
});
$('tlScroll').addEventListener('scroll', () => {
  if (!browse) return;
  const sc = $('tlScroll');
  const want = Math.max(0, Math.min(sc.scrollWidth - sc.clientWidth, browseX() - browseAnchor()));
  if (Math.abs(sc.scrollLeft - want) > 2) { browse.at = performance.now(); browseTo(sc.scrollLeft + browseAnchor()); }
});
$('tlCanvas').addEventListener('click', (e) => {
  if (!browse || !e.target.closest('.browse-line')) return;
  browseJump();
  player.playVideo();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && browse) clearBrowse(); });

// ---------- 播放中的更新 ----------
function fightAtWall(ms) {
  return zoneFights().find((f) => ms >= state.report.startTime + f.startTime - 3000 && ms <= state.report.startTime + f.endTime + 2000);
}
let lastTick = 0;
function tick(now) {
  requestAnimationFrame(tick);
  if (now - lastTick < 80) return;
  lastTick = now;
  const v = curVideo();
  browseTick(v);
  $('videoTime').textContent = fmtVideo(v);
  if (!state.cal || !state.report || !isFinite(v)) {
    $('wallTime').textContent = '--:--:--';
    $('fightPos').textContent = '';
    return;
  }
  const wall = videoToWall(v);
  $('wallTime').textContent = fmtClock(wall, true);
  const f = fightAtWall(wall);
  document.querySelectorAll('.pull').forEach((b) => b.classList.toggle('playing', Boolean(f) && Number(b.dataset.fight) === f.id));
  if (f) {
    const t = (wall - state.report.startTime - f.startTime) / 1000;
    const idx = zoneFights().indexOf(f) + 1;
    const seg = f.phases ? [...f.phases].reverse().find((p) => p.t <= t) : null;
    $('fightPos').textContent = `第 ${idx} 把${seg ? ' · ' + seg.name : ''} · ${fmtDur(t, true)}`;
    if (state.autoSwitch && isPlaying() && !jumping(v) && f.id !== state.fightId) selectFight(f.id, { seek: false });
  } else {
    $('fightPos').textContent = '把與把之間';
  }
  renderPlayhead();
}
requestAnimationFrame(tick);

// ---------- 筆記 ----------
let noteTimer = null;
function loadNote() {
  const ta = $('noteInput');
  ta.disabled = false;
  ta.value = state.notes[noteKey(state.fight)] || '';
  $('noteSaved').textContent = '';
}
$('noteInput').addEventListener('input', () => {
  clearTimeout(noteTimer);
  const key = noteKey(state.fight);
  const text = $('noteInput').value;
  $('noteSaved').textContent = '儲存中…';
  noteTimer = setTimeout(async () => {
    if (text.trim()) state.notes[key] = text;
    else delete state.notes[key];
    if (saveStore(key, text.trim() ? text : null)) $('noteSaved').textContent = '已儲存';
    renderPulls();
  }, 600);
});

// 匯出／匯入筆記：存成 JSON 檔，換電腦或備份用
function allNotes() {
  return Object.entries(storePrefix('note:'))
    .filter(([, text]) => typeof text === 'string' && text.trim())
    .map(([key, text]) => ({ start: Number(key.slice(5)), text }))
    .filter((n) => Number.isFinite(n.start))
    .sort((a, b) => a.start - b.start);
}
function exportNotes() {
  const notes = allNotes();
  if (!notes.length) { banner('目前沒有任何筆記可以匯出。'); return; }
  const pad = (n) => String(n).padStart(2, '0');
  const local = (ms) => { const d = new Date(ms); return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
  const data = {
    app: 'FF14副本復盤記錄',
    type: 'notes',
    version: 1,
    exported: new Date().toISOString(),
    // start：那一把的開打時間（毫秒），用來對應場次；time 是方便人看的本機時間
    notes: notes.map((n) => ({ start: n.start, time: local(n.start), text: n.text })),
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const d = new Date();
  a.href = url;
  a.download = `FF14復盤筆記_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  banner(`已匯出 ${notes.length} 則筆記。`, 'info');
}
async function importNotes(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch { banner('這不是筆記檔（讀不出內容）。'); return; }
  const list = Array.isArray(data?.notes) ? data.notes : null;
  if (!list) { banner('這不是本工具匯出的筆記檔。'); return; }
  let added = 0, merged = 0, same = 0;
  for (const n of list) {
    const start = Number(n?.start);
    const text = typeof n?.text === 'string' ? n.text : '';
    if (!Number.isFinite(start) || !text.trim()) continue;
    const key = 'note:' + start;
    const cur = storeGet(key);
    let next;
    if (!cur || !String(cur).trim()) { next = text; added++; }
    else if (cur === text || String(cur).includes(text)) { same++; continue; }
    else { next = `${cur}
---
${text}`; merged++; } // 兩邊都有、內容不同：保留兩份
    if (!saveStore(key, next)) return;
  }
  state.notes = storePrefix('note:');
  if (state.report) renderPulls();
  if (state.fight) loadNote();
  banner(`匯入完成：新增 ${added} 則${merged ? `、合併 ${merged} 則（兩邊內容不同，兩份都保留）` : ''}${same ? `、${same} 則已經有了` : ''}。`, 'info');
}
$('noteExport').addEventListener('click', exportNotes);
$('noteImportBtn').addEventListener('click', () => $('noteImport').click());
$('noteImport').addEventListener('change', async () => {
  const f = $('noteImport').files[0];
  $('noteImport').value = '';
  if (f) await importNotes(f);
});

// ---------- 事件繫結 ----------
$('loadForm').addEventListener('submit', (e) => { e.preventDefault(); loadAll(); });
// ---------- LOG比對 ----------
// 比對軸接在主時間軸下面，共用時間刻度、縮放、捲動和播放位置。資料加入時就存一份，換場次或換 log 都還在
const CMP_MAX = 4;
const cmpReports = new Map(); // FFLogs 報告代碼 -> 開過的報告
function trackLanes(k, i, X) {
  const x = (t) => X(t + k.shift);
  const who = `${jobName(k.job)} ${k.name}`;
  const deaths = k.data.deaths.filter((v) => v.target === k.playerId)
    .map((v) => `<div class="ev death-mark" data-t="${v.t + k.shift}" style="left:${x(v.t) - 4}px" title="${esc(`${fmtDur(v.t, true)}  死亡${v.ability ? `（${v.ability}）` : ''}`)}"><span>✝</span></div>`).join('');
  return `<div class="cmp-track c${i % CMP_MAX}">
    <div class="lane cmp-head"><div class="cmp-info" data-i="${i}">
      <button type="button" data-cmp="del" title="移除這條軸">✕</button>
      <b>${esc(who)}</b><span class="muted small">${esc(k.label)}</span>
      <span class="small">移動 <input type="number" step="0.5" value="${k.shift.toFixed(1)}" class="cmp-shift" title="把這條軸往後（正）或往前（負）移幾秒"> 秒</span>
      <button type="button" data-cmp="align" title="找出畫面中間的 Boss 招式，把這條軸的同一招移到同一個位置（轉階段時間不同時使用）">對齊畫面中的 Boss 招式</button>
      <button type="button" data-cmp="reset" title="回到從開打起算">歸零</button>
    </div></div>
    ${bossLane(k.data.boss, x, k.shift)}${gcdLane(k.data.casts, x, k.shift)}${gapLane(k.ga, x, k.shift)}${ogcdLane(k.data.casts, x, k.shift)}
    ${deaths}<div class="cmp-end" style="left:${x(k.data.duration)}px" title="這條軸到這裡結束"></div>
  </div>`;
}
function renderCompareLabels() {
  $('cmpLabels').innerHTML = state.compare.map((k, i) => `<div class="cmp-track c${i % CMP_MAX}"><div class="lane-label cmp-head">比對 ${i + 1}</div><div class="lane-label boss">Boss</div><div class="lane-label gcd">GCD</div><div class="lane-label gap">間隔</div><div class="lane-label ogcd">oGCD</div></div>`).join('');
  $('cmpAdd').disabled = state.compare.length >= CMP_MAX;
  $('cmpClear').hidden = !state.compare.length;
}
// 數字對照：整體數據，加上同職業的技能次數（只算到最短的那一把結束，長短不同才比得公平）
function renderCompareTable() {
  const box = $('cmpTable');
  const d = state.data;
  if (!state.compare.length || !d) { box.hidden = true; return; }
  box.hidden = false;
  const me = state.fight.players.find((p) => p.id === state.playerId);
  const cols = [{ title: '主時間軸', name: me ? `${jobName(me.job)} ${me.name}` : '（沒有玩家）', job: me?.job, data: d, ga: state.gcdStats },
    ...state.compare.map((k, i) => ({ title: `比對 ${i + 1}`, name: `${jobName(k.job)} ${k.name}`, job: k.job, data: k.data, ga: k.ga }))];
  const pos = (c) => { const p = c.data.casts.filter((x) => x.positional); return p.length ? `${p.filter((x) => x.positional.ok).length}/${p.length}` : '—'; };
  const stat = [
    ['戰鬥長度', (c) => fmtDur(c.data.duration)],
    ['GCD 秒數', (c) => (c.ga.gcd ? c.ga.gcd.toFixed(2) : '—')],
    ['GCD 次數', (c) => c.ga.count ?? 0],
    ['空轉', (c) => `${c.ga.idleCount} 次 ${c.ga.idleTotal.toFixed(1)} 秒`],
    ['身位', pos],
  ];
  const same = cols.map((c) => Boolean(me) && c.job === me.job);
  const n = same.filter(Boolean).length;
  let skills = '';
  let note = '沒有同職業的比對軸，所以只列整體數據。加入同職業的軸就會列出每個技能的次數。';
  if (n > 1) {
    const cut = Math.min(...cols.filter((c, i) => same[i]).map((c) => c.data.duration));
    const rows = new Map();
    cols.forEach((c, i) => {
      if (!same[i]) return;
      for (const x of c.data.casts) {
        if (x.cancelled || x.kind === 'pet' || x.t > cut) continue;
        const key = x.kind === 'item' ? 'item' : x.id;
        if (!rows.has(key)) rows.set(key, { c: x, n: cols.map(() => 0) });
        rows.get(key).n[i]++;
      }
    });
    const order = { gcd: 0, other: 1, ogcd: 2, item: 3 };
    skills = [...rows.values()]
      .sort((a, b) => (order[a.c.kind] ?? 9) - (order[b.c.kind] ?? 9) || Math.max(...b.n) - Math.max(...a.n))
      .map((r) => `<tr><th>${r.c.icon ? `<img src="${esc(r.c.icon)}" alt="" loading="lazy">` : ''}${esc(r.c.name)}</th>${r.n.map((v, i) => {
        if (!same[i]) return '<td class="muted">—</td>';
        const diff = i ? v - r.n[0] : 0;
        return `<td>${v}${diff ? ` <span class="${diff > 0 ? 'more' : 'less'}">${diff > 0 ? '+' : '−'}${Math.abs(diff)}</span>` : ''}</td>`;
      }).join('')}</tr>`).join('');
    note = `技能次數只算開打後 ${fmtDur(cut)} 內（最短的那一把的長度）。小字是和主時間軸的差距。`;
  }
  $('cmpBody').innerHTML = `<table><thead><tr><th></th>${cols.map((c) => `<th>${esc(c.title)}<br><span class="muted">${esc(c.name)}</span></th>`).join('')}</tr></thead>
    <tbody>${stat.map(([t, f]) => `<tr><th>${t}</th>${cols.map((c) => `<td>${esc(f(c))}</td>`).join('')}</tr>`).join('')}${skills}</tbody></table><p class="muted small">${note}</p>`;
}
// 重畫但停在原本看的位置
function redrawCompare() {
  if (!state.data) return;
  const sc = $('tlScroll');
  const at = sc.scrollLeft / state.px + state.t0;
  renderTimeline();
  sc.scrollLeft = (at - state.t0) * state.px;
}
// 畫面中間附近的 Boss 招式（同名的第幾次）→ 比對軸的同一招移到同一個位置
function alignTrack(k) {
  const sc = $('tlScroll');
  const mid = (sc.scrollLeft + sc.clientWidth / 2) / state.px + state.t0;
  const at = (c) => c.castStart ?? c.t;
  const near = [...state.data.boss].sort((a, b) => Math.abs(at(a) - mid) - Math.abs(at(b) - mid));
  for (const c of near.slice(0, 12)) {
    const nth = state.data.boss.filter((x) => x.id === c.id && at(x) < at(c)).length;
    const hit = k.data.boss.filter((x) => x.id === c.id).sort((a, b) => at(a) - at(b))[nth];
    if (!hit) continue;
    k.shift = Math.round((at(c) - at(hit)) * 10) / 10;
    redrawCompare();
    banner(`已用「${c.name}」（第 ${nth + 1} 次）對齊，這條軸移動 ${k.shift.toFixed(1)} 秒。`, 'info');
    return;
  }
  banner('畫面附近的 Boss 招式在這條軸裡都找不到，請先捲到兩邊都有的招式，或手動輸入秒數。', 'info');
}
$('tlCanvas').addEventListener('click', (e) => {
  const b = e.target.closest('[data-cmp]');
  if (!b) return;
  const i = Number(b.closest('.cmp-info').dataset.i);
  if (b.dataset.cmp === 'align') { alignTrack(state.compare[i]); return; }
  if (b.dataset.cmp === 'del') state.compare.splice(i, 1);
  else state.compare[i].shift = 0;
  redrawCompare();
});
$('tlCanvas').addEventListener('change', (e) => {
  if (!e.target.matches('.cmp-shift')) return;
  state.compare[Number(e.target.closest('.cmp-info').dataset.i)].shift = Number(e.target.value) || 0;
  redrawCompare();
});
$('cmpClear').addEventListener('click', () => { state.compare = []; redrawCompare(); });

// 加入比對軸的視窗：選來源 → 場次 → 玩家
let cmpSrc = null; // { report, fights, online, label(f, i) }
function cmpError(msg) { $('cmpErr').textContent = msg || ''; $('cmpErr').hidden = !msg; }
function fillCmpFights(src, want = null) {
  cmpSrc = src;
  $('cmpFight').innerHTML = src ? src.fights.map((f, i) => `<option value="${f.id}">${esc(`${src.no(f, i)} ${f.kill || !f.boss ? `${f.name}　${fightLabel(f).text}` : fightLabel(f).text}　${fmtDur((f.endTime - f.startTime) / 1000)}`)}</option>`).join('') : '';
  if (src) {
    const pick = want === 'last' ? src.fights.at(-1) : src.fights.find((f) => f.id === want) || src.fights.find((f) => f.kill) || src.fights[0];
    if (pick) $('cmpFight').value = String(pick.id);
  }
  fillCmpPlayers();
}
function fillCmpPlayers() {
  const f = cmpSrc?.fights.find((x) => x.id === Number($('cmpFight').value));
  const mine = (p) => !cmpSrc.url && f.id === state.fightId && p.id === state.playerId; // 主時間軸已經是這個人
  const list = f ? f.players.filter((p) => p.job && !mine(p)) : [];
  $('cmpPlayer').innerHTML = list.map((p) => `<option value="${p.id}">${esc(`${jobName(p.job)}　${p.name}`)}</option>`).join('');
  const same = list.find((p) => p.job === state.job);
  if (same) $('cmpPlayer').value = String(same.id);
  $('cmpFight').disabled = !cmpSrc;
  $('cmpPlayer').disabled = $('cmpOk').disabled = !list.length;
}
function cmpSourceChanged() {
  const online = $('cmpFrom').value === 'ffl';
  $('cmpUrlRow').hidden = !online;
  cmpError('');
  if (online) {
    $('cmpLoad').textContent = ffl.loggedIn() ? '讀取' : '登入 FFLogs';
    if (!ffl.loggedIn()) cmpError('要先登入 FFLogs。登入會離開這一頁，回來後 log 檔要再載入一次。');
    fillCmpFights(null);
  } else fillCmpFights({ fights: zoneFights(), online: state.online, no: (f, i) => `#${i + 1}` }, state.fightId);
}
$('cmpAdd').addEventListener('click', () => {
  if (!state.report || !state.data) { banner('請先載入 log 或 FFLogs 報告並選一把，再加入比對。', 'info'); return; }
  $('cmpFrom').value = 'ffl';
  $('cmpUrl').value = lsGet('cmpUrl', '');
  cmpSourceChanged();
  $('cmpDlg').showModal();
  $('cmpUrl').select();
});
$('cmpFrom').addEventListener('change', cmpSourceChanged);
$('cmpFight').addEventListener('change', fillCmpPlayers);
$('cmpClose').addEventListener('click', () => $('cmpDlg').close());
let cmpToken = 0;
async function loadCmpReport() {
  const r = ffl.parseReportUrl($('cmpUrl').value);
  if (!r) { cmpError('這不是 FFLogs 報告網址，應該像 https://www.fflogs.com/reports/7cXjhkaYGm3QRHTd?fight=11'); return; }
  lsSet('cmpUrl', $('cmpUrl').value.trim());
  if (!ffl.loggedIn()) {
    lsSet('video', $('videoInput').value.trim());
    const cur = state.logs[Number($('logSel').value)];
    await ffl.login(cur?.ffl ? `https://www.fflogs.com/reports/${cur.ffl}?fight=${state.fightId}` : '');
    return;
  }
  const token = ++cmpToken;
  cmpError('');
  fillCmpFights(null);
  $('cmpLoad').disabled = true;
  try {
    const report = cmpReports.get(r.code) || (await ffl.openReport(r.code));
    cmpReports.set(r.code, report);
    if (token !== cmpToken || $('cmpFrom').value !== 'ffl') return;
    if (!report.fights.length) throw new Error('這份報告沒有可以比對的場次。');
    fillCmpFights({ fights: report.fights, online: report, url: true, no: (f) => `#${f.id}` }, r.fight);
  } catch (e) {
    if (token === cmpToken) cmpError(e.message);
  } finally {
    $('cmpLoad').disabled = false;
  }
}
$('cmpLoad').addEventListener('click', loadCmpReport);
$('cmpUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); loadCmpReport(); } });
$('cmpForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const src = cmpSrc;
  const f = src?.fights.find((x) => x.id === Number($('cmpFight').value));
  const p = f?.players.find((x) => String(x.id) === $('cmpPlayer').value);
  if (!p || state.compare.length >= CMP_MAX) return;
  $('cmpOk').disabled = true;
  $('cmpOk').textContent = '讀取中…';
  try {
    const data = await fightData(f.id, p.id, src.online);
    if (!data.casts.length) throw new Error('這個玩家在這一把沒有施放紀錄。');
    const label = `${$('cmpFight').selectedOptions[0].textContent}${src.url ? '（FFLogs）' : ''}`;
    state.compare.push({ label, job: p.job, name: p.name, playerId: p.id, data, ga: analyzeGcd(data.casts, data.deaths, p.id, null, data.down), shift: 0 });
    $('cmpDlg').close();
    redrawCompare();
  } catch (err) {
    cmpError('加入失敗：' + err.message);
  } finally {
    $('cmpOk').disabled = false;
    $('cmpOk').textContent = '加入比對';
  }
});

// ---------- FFLogs 報告 ----------
async function startFflLogin(entry) {
  lsSet('video', $('videoInput').value.trim()); // 登入會離開這一頁，回來後要還原
  banner('前往 FFLogs 登入中…', 'info');
  await ffl.login(`https://www.fflogs.com/reports/${entry.ffl}` + (entry.fight ? `?fight=${entry.fight}` : ''));
}
const fflEntry = (r) => ({ name: `FFLogs 報告 ${r.code}`, ffl: r.code, fight: r.fight });
function openFflogs(url) {
  const r = ffl.parseReportUrl(url);
  if (!r) return false;
  const entry = fflEntry(r);
  lsSet('fflUrl', url.trim());
  if (!ffl.loggedIn()) { startFflLogin(entry); return true; }
  state.logs = [entry, ...state.logs.filter((l) => !l.ffl)];
  renderLogList();
  $('logSel').value = '0';
  loadAll();
  return true;
}
$('fflBtn').addEventListener('click', () => {
  $('fflInput').value = lsGet('fflUrl', '');
  $('fflErr').hidden = true;
  $('fflOpen').textContent = ffl.loggedIn() ? '讀取' : '登入 FFLogs 並讀取';
  $('fflLogout').hidden = !ffl.loggedIn();
  $('fflDlg').showModal();
  $('fflInput').select();
});
$('fflForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (openFflogs($('fflInput').value)) { $('fflDlg').close(); return; }
  $('fflErr').textContent = '這不是 FFLogs 報告網址，應該像 https://www.fflogs.com/reports/7cXjhkaYGm3QRHTd?fight=11';
  $('fflErr').hidden = false;
});
$('fflClose').addEventListener('click', () => $('fflDlg').close());
$('fflLogout').addEventListener('click', () => { ffl.logout(); $('fflDlg').close(); banner('已登出 FFLogs。', 'info'); });

$('refreshBtn').addEventListener('click', async () => {
  // 用「選擇檔案…」開的 log 更新後讀不到，直接請使用者重選，選完自動載入
  const cur = state.logs[Number($('logSel').value)];
  if (cur?.file && !cur.sample && (await fileStale(cur.file))) {
    reloadAfterPick = true;
    banner('log 有新內容：請在跳出的視窗再選一次同一個 Network_*.log，選完會自動重新載入。', 'info');
    $('fileInput').click();
    return;
  }
  await refreshLogList({ ask: true });
  if (state.report) loadAll();
});
let reloadAfterPick = false;
$('pickDirBtn').hidden = !canPickDir;
$('pickDirBtn').addEventListener('click', pickDir);
// 網頁沒辦法指定選檔視窗的起始資料夾（瀏覽器不開放，AppData 也被擋），
// 所以先把 ACT 的預設路徑複製到剪貼簿，在選檔視窗上方的路徑列貼上就能直接跳過去
const ACT_LOG_DIR = '%APPDATA%\\Advanced Combat Tracker\\FFXIVLogs';
function openFilePicker() {
  const tip = '在選檔視窗上方的路徑列（或下方「檔案名稱」欄）按 Ctrl+V 貼上、按 Enter，就會跳到那個資料夾。選過一次之後，瀏覽器會記住這個位置。';
  const manual = () => banner(`ACT 的 log 預設路徑：${ACT_LOG_DIR}　請複製這段路徑，${tip}`, 'info');
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(ACT_LOG_DIR).then(() => banner(`已複製 ACT 的 log 預設路徑：${ACT_LOG_DIR}　${tip}`, 'info'), manual);
  } else manual();
  $('fileInput').click();
}
$('pickFileBtn').addEventListener('click', openFilePicker);
$('fileInput').addEventListener('change', () => {
  const f = $('fileInput').files[0];
  if (!f) return;
  state.logs = [{ name: f.name, size: f.size, mtime: f.lastModified, file: f }, ...state.logs.filter((l) => !l.file)];
  renderLogList();
  $('fileInput').value = '';
  banner(null);
  if (reloadAfterPick) { reloadAfterPick = false; loadAll(); }
});
// 把 log 檔或 log 資料夾拖進網頁。瀏覽器允許時會拿到 handle，可以隨時重新取得最新內容（ACT 開著也能讀）；
// 拿不到就退回一般檔案（快照）
document.addEventListener('dragover', (e) => {
  if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
  document.body.classList.add('dropping');
});
document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dropping'); });
document.addEventListener('drop', async (e) => {
  document.body.classList.remove('dropping');
  const item = [...(e.dataTransfer?.items || [])].find((i) => i.kind === 'file');
  if (!item) return;
  e.preventDefault();
  // 兩個都要在事件當下同步取得，await 之後 dataTransfer 就清空了
  const handleP = item.getAsFileSystemHandle?.().catch(() => null);
  const plain = item.getAsFile();
  const handle = handleP ? await handleP : null;
  try {
    if (handle?.kind === 'directory') {
      state.dir = handle;
      await saveHandle('logDir', handle);
      await refreshLogList();
      if (!state.logs.some((l) => l.handle && !l.own)) banner(`「${handle.name}」裡沒有 Network_*.log。`, 'info');
      else banner(null);
      return;
    }
    let entry;
    if (handle?.kind === 'file') {
      const f = await handle.getFile();
      entry = { name: f.name, size: f.size, mtime: f.lastModified, handle, own: true };
    } else if (plain) {
      entry = { name: plain.name, size: plain.size, mtime: plain.lastModified, file: plain };
    } else return;
    if (!/\.log$/i.test(entry.name)) { banner(`「${entry.name}」不是 .log 檔，請拖 ACT／IINACT 的 Network_*.log。`); return; }
    state.logs = [entry, ...state.logs.filter((l) => !l.file && !l.own)];
    renderLogList();
    banner(null);
    loadAll();
  } catch (err) {
    banner('無法讀取拖進來的檔案：' + err.message);
  }
});
$('sampleBtn').addEventListener('click', async () => {
  try {
    const blob = await (await fetch('sample/Network_sample.log')).blob();
    const f = new File([blob], 'Network_sample.log', { lastModified: Date.now() });
    state.logs = [{ name: f.name, size: f.size, mtime: f.lastModified, file: f, sample: true }, ...state.logs.filter((l) => !l.file)];
    renderLogList();
    $('videoInput').value = '';
    loadAll();
  } catch (e) {
    banner('讀取範例失敗：' + e.message);
  }
});
$('daySel').addEventListener('change', () => {
  state.day = $('daySel').value;
  state.fight = null;
  refreshFilters();
});
$('helpBtn').addEventListener('click', () => $('helpDlg').showModal());
$('pullList').addEventListener('click', (e) => {
  const b = e.target.closest('.pull');
  if (b) selectFight(Number(b.dataset.fight));
});
$('zoneSel').addEventListener('change', () => {
  state.zone = $('zoneSel').value;
  renderPulls();
  const first = zoneFights()[0];
  if (first && !zoneFights().includes(state.fight)) selectFight(first.id, { seek: false });
});
$('rangeOnly').addEventListener('change', () => {
  state.rangeOnly = $('rangeOnly').checked;
  if (state.report) refreshFilters();
});
$('gcdInput').addEventListener('change', () => {
  const raw = $('gcdInput').value.trim();
  const v = Number(raw);
  if (!raw) lsSet('gcd:' + state.job, '');
  else if (v >= 1 && v <= 3.5) lsSet('gcd:' + state.job, String(v));
  else { banner('GCD 秒數請填 1～3.5 之間的數字，例如 2.42；清空就是自動推算。'); fillGcdInput(); return; }
  fillGcdInput();
  if (state.data) renderTimeline();
});
$('jobSel').addEventListener('change', () => {
  state.job = $('jobSel').value;
  fillGcdInput();
  if (!$('funPanel').hidden) renderFun();
  lsSet('job', state.job);
  if (state.videoId) lsSet('job:' + state.videoId, state.job);
  if (state.fight) loadFightData();
});
$('zoom').value = state.px;
$('zoom').addEventListener('input', () => {
  const sc = $('tlScroll');
  const centerT = (sc.scrollLeft + sc.clientWidth / 2) / state.px;
  state.px = Number($('zoom').value);
  lsSet('zoom', state.px);
  if (state.data) { renderTimeline(); sc.scrollLeft = browse ? browseX() - browseAnchor() : centerT * state.px - sc.clientWidth / 2; }
});
$('leadSel').value = String(state.lead);
$('leadSel').addEventListener('change', () => { state.lead = Number($('leadSel').value); lsSet('lead', state.lead); });
$('pullJump').value = state.pullJump === 'start' ? 'start' : 'wipe';
$('pullJump').addEventListener('change', () => { state.pullJump = $('pullJump').value; lsSet('pullJump', state.pullJump); });
$('follow').addEventListener('change', () => { state.follow = $('follow').checked; });
$('autoSwitch').addEventListener('change', () => { state.autoSwitch = $('autoSwitch').checked; });
$('rateSel').addEventListener('change', () => { if (playerReady()) player.setPlaybackRate(Number($('rateSel').value)); });

function togglePlay() {
  if (!playerReady()) return;
  if (isPlaying()) player.pauseVideo();
  else player.playVideo();
}
function stepVideo(d) {
  if (!playerReady()) return;
  if (Math.abs(d) < 0.5) player.pauseVideo();
  seekVideo(curVideo() + d);
}
$('playBtn').addEventListener('click', togglePlay);
document.querySelectorAll('[data-step]').forEach((b) => b.addEventListener('click', () => stepVideo(Number(b.dataset.step))));

$('calClockBtn').addEventListener('click', () => {
  if (!state.report) { banner('請先載入 log。'); return; }
  if (!playerReady()) { banner('請先載入影片。'); return; }
  const ms = resolveClock($('clockInput').value, curVideo());
  if (ms == null) { banner('時間格式看不懂，請輸入像 21:47 或 21:47:00 的時間。'); return; }
  setCal(curVideo(), ms);
});
$('calPullBtn').addEventListener('click', () => {
  if (!state.fight) { banner('請先載入 log 並選一把。'); return; }
  if (!playerReady()) { banner('請先載入影片。'); return; }
  setCal(curVideo(), fightWall(state.fight, 0));
});
document.querySelectorAll('[data-nudge]').forEach((b) =>
  b.addEventListener('click', () => {
    if (!state.cal) { needCal(); return; }
    setOffset(calOffset() + Number(b.dataset.nudge));
  })
);
$('offsetInput').addEventListener('change', (e) => {
  const v = Number(e.target.value);
  if (!Number.isFinite(v)) { updateOffsetUI(); return; }
  setOffset(v);
});
$('offsetReset').addEventListener('click', () => setOffset(0));
$('calDateSel').addEventListener('change', () => shiftCalDays(Number($('calDateSel').value)));
$('rangeHint').addEventListener('click', (e) => {
  if (e.target.id !== 'fixDateLink') return;
  e.preventDefault();
  $('calPanel').open = true;
  $('calDateRow').classList.add('flash');
  setTimeout(() => $('calDateRow').classList.remove('flash'), 1600);
  $('calDateRow').scrollIntoView({ block: 'center', behavior: 'smooth' });
  $('calDateSel').focus();
});

function jumpEvent(dir) {
  if (!state.events.length) return;
  const t = videoToFightT(curVideo());
  if (t == null) { needCal(); return; }
  const target = dir > 0 ? state.events.find((x) => x > t + 0.15) : [...state.events].reverse().find((x) => x < t - 0.15);
  if (target != null) seekFightT(target);
}
function nextDeath() {
  const t = videoToFightT(curVideo());
  if (t == null || !state.data) return;
  const x = state.data.deaths.find((dd) => dd.t - state.lead > t + 0.2);
  if (x) seekFightT(x.t - state.lead);
}
function shiftPull(dir) {
  if (!state.report) return;
  const fs = zoneFights();
  const n = fs[fs.indexOf(state.fight) + dir];
  if (n) selectFight(n.id);
}
document.addEventListener('keydown', (e) => {
  if (e.target instanceof Element && e.target.matches('input, textarea, select')) return;
  if (e.ctrlKey || e.metaKey || e.altKey || $('helpDlg').open) return;
  const map = {
    ' ': togglePlay,
    arrowleft: () => jumpEvent(-1),
    arrowright: () => jumpEvent(1),
    j: () => stepVideo(-5),
    l: () => stepVideo(5),
    ',': () => stepVideo(-FRAME),
    '.': () => stepVideo(FRAME),
    d: nextDeath,
    n: () => shiftPull(1),
    p: () => shiftPull(-1),
    '[': () => setOffset(calOffset() - 0.1),
    ']': () => setOffset(calOffset() + 0.1),
    '{': () => setOffset(calOffset() - 1),
    '}': () => setOffset(calOffset() + 1),
  };
  const fn = map[e.key.toLowerCase()];
  if (fn) { e.preventDefault(); fn(); }
});

// ---------- 讀取畫面時鐘自動校正 ----------
let ocrCancel = false;
function loadBox() {
  try { return JSON.parse(lsGet('clockBox', 'null')); } catch { return null; }
}
function showOcrBox(box) {
  const el = $('ocrBoxShow');
  if (!box) { el.style.display = 'none'; return; }
  Object.assign(el.style, { display: 'block', left: box.x * 100 + '%', top: box.y * 100 + '%', width: box.w * 100 + '%', height: box.h * 100 + '%' });
}
function setOcrStatus(msg) { $('ocrStatus').textContent = msg; }

// 讓播放器真的顯示某個時間點的畫面（還沒播放過的影片只 seek 會是黑畫面）
async function showFrameAt(t) {
  player.seekTo(t, true);
  player.playVideo();
  for (let i = 0; i < 40 && player.getPlayerState() !== YT.PlayerState.PLAYING; i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  await new Promise((r) => setTimeout(r, 300));
  player.pauseVideo();
  player.seekTo(t, true);
  await new Promise((r) => setTimeout(r, 300));
}

// 挑一個「確定是某一分鐘中間（約 :30）」的影片秒數當參考點。
// 參考點前 12 秒到後 72 秒都要在影片裡：跳到影片外的位置時 YouTube 會從頭播放，取到的畫面全是錯的
function pickReference(at) {
  const len = player.getDuration?.() || state.videoLen || 0;
  if (len && len < 200) throw new Error('影片太短，至少要 3 分 20 秒才能用畫面時鐘校正。');
  let base = at > 5 ? at : null;
  let trusted = Boolean(state.cal);
  if (base == null && state.fight && state.cal) {
    const from = wallToVideo(fightWall(state.fight, 0));
    const to = from + (state.fight.endTime - state.fight.startTime) / 1000;
    // 選的這一把不在影片裡：可能選錯場次，也可能原本的校正就是錯的，所以改成重新讀時鐘數字
    if (to < 0 || (len && from > len)) trusted = false;
    else if (from > 5) base = from;
  }
  if (base == null) base = trusted || !len ? 60 : len / 2;
  if (trusted) {
    const minuteStart = Math.floor(videoToWall(base) / 60000) * 60000;
    let v = wallToVideo(minuteStart + 30000);
    while (v < 15) v += 60;
    while (len && v + 75 > len) v -= 60;
    return { vRef: v, flipWall: Math.floor(videoToWall(v) / 60000) * 60000 + 60000 };
  }
  return { vRef: Math.max(base, 30), flipWall: null };
}

async function runClockCalibration({ repick = false } = {}) {
  if (!state.report) { banner('請先載入 log。'); return; }
  if (!playerReady()) { banner('請先載入影片。'); return; }
  banner(null);
  ocrCancel = false;
  const wasMuted = player.isMuted();
  const resumeAt = curVideo();
  let ref = null; // 播放器載入、知道影片長度之後才挑
  const wrap = $('player').parentElement;
  const cap = new ClockCal.TabCapture(wrap);
  let box = repick ? null : loadBox();
  // 換成沒有按鈕的播放器（YouTube 暫停時右上角的按鈕會蓋住時鐘）
  const useCleanPlayer = async () => {
    await createPlayer(state.videoId, { clean: true });
    ref = pickReference(resumeAt);
    player.mute();
    await showFrameAt(ref.vRef);
  };
  const askShare = async () => {
    $('ocrShield').hidden = false;
    showOcrBox(box);
    setOcrStatus('請在瀏覽器的分享視窗選擇「這個分頁」…');
    await cap.start();
    showOcrBox(null); // 框線會被一起擷取進畫面，開始讀取前要拿掉
  };

  document.body.classList.add('ocr-mode');
  try {
    // 瀏覽器只允許在使用者按下按鈕（或放開滑鼠）後幾秒內要求分享畫面，所以順序要注意
    if (box) {
      await askShare();
      setOcrStatus('準備播放器…');
      await useCleanPlayer();
    } else {
      await useCleanPlayer();
      box = await ClockCal.pickBox(wrap, loadBox());
      if (!box) throw Object.assign(new Error('已取消。'), { silent: true });
      lsSet('clockBox', JSON.stringify(box));
      await askShare();
    }

    // YouTube 嵌入播放器回報的時間是一段一段更新的，播放中用經過的時間補上，讓取樣的時間點更準
    let lastT = { v: null, at: 0 };
    const io0 = () => ({
      seek: (t) => { if (ocrCancel) throw new Error('已取消。'); lastT = { v: null, at: 0 }; player.seekTo(t, true); },
      play: () => player.playVideo(),
      pause: () => player.pauseVideo(),
      setRate: (r) => player.setPlaybackRate(r),
      time: () => {
        const v = player.getCurrentTime();
        const now = performance.now();
        if (v !== lastT.v) { lastT = { v, at: now }; return v; }
        if (player.getPlayerState() !== YT.PlayerState.PLAYING) return v;
        return v + Math.min(0.3, ((now - lastT.at) / 1000) * player.getPlaybackRate());
      },
      grab: () => { if (ocrCancel) throw new Error('已取消。'); return cap.grab(box); },
      log: setOcrStatus,
    });

    // 決定搜尋範圍：哪些時間確定是「舊分鐘」、哪些確定是「新分鐘」、跳分在哪個區間
    cap.now = io0().time;
    let plan;
    let flipWall = ref.flipWall;
    const span = (a, b, n = 7) => Array.from({ length: n }, (_, i) => a + ((b - a) * i) / (n - 1));
    if (flipWall != null) {
      // 已有校正（誤差在十幾秒內）：vRef 預估在 :30，跳分在 vRef+13～vRef+47 之間
      const v = ref.vRef;
      plan = { oldTimes: span(v - 12, v + 12), newTimes: span(v + 48, v + 72), lo: v + 13, hi: v + 47 };
    } else {
      // 沒有任何校正：
      // 1. 讀出影片 a 秒時畫面上是幾點幾分（OCR，讀不出來就請使用者輸入一次）
      // 2. a 秒一定是這一分鐘、a+60 秒一定是下一分鐘；用畫面比對找出跳分在哪 5 秒內
      // 3. 再用一般的方式精確定位
      const len0 = state.videoLen || player.getDuration?.() || 0;
      const a = Math.max(60, Math.min(ref.vRef, len0 ? len0 - 130 : ref.vRef));
      setOcrStatus('讀取時鐘數字中（第一次需要下載 OCR 元件）…');
      await showFrameAt(a);
      await new Promise((r) => setTimeout(r, 300));
      const g = cap.grab(box);
      const r = await ClockOCR.readCanvas(g.src, ...g.rect).catch((e) => ({ clock: null, text: e.message }));
      let text = r.clock ? `${r.clock.h}:${pad(r.clock.m)}` : '';
      if (!r.clock) {
        console.warn('[OCR] 讀不出時間：', r.text);
        text = prompt('OCR 讀不出時鐘，請輸入畫面上顯示的時間（例如 21:47）：', '') || '';
        if (!text) throw Object.assign(new Error('已取消。'), { silent: true });
      }
      const ms = resolveClock(text, a);
      if (ms == null) throw new Error(`時間「${text}」看不懂。`);
      const minute = Math.round(ms / 60000);
      const win = await ClockCal.coarseWindow({ ...io0(), log: setOcrStatus }, a);
      plan = { oldTimes: span(win.hi - 58, win.lo - 2), newTimes: span(win.hi + 2, win.lo + 58), lo: win.lo - 0.5, hi: win.hi + 0.5 };
      flipWall = (minute + 1) * 60000;
    }

    const io = io0();
    // 找兩次相鄰的跳分（相隔 60 秒）互相驗證；不一致就不套用，避免錯的校正
    const len = state.videoLen || player.getDuration?.() || 0;
    setOcrStatus('第 1 次跳分搜尋…');
    const logStep = (n) => (msg) => setOcrStatus(`第 ${n}/2 次：${msg}`);
    const r1 = await ClockCal.findFlip({ ...io, log: logStep(1) }, plan);
    const dir = len && r1.flip + 112 > len ? -1 : 1; // 影片快結束就改找前一次跳分
    const f = r1.flip + dir * 60;
    // 第 2 次跳分和第 1 次相鄰：中間那一分鐘的參考畫面直接沿用，不用重取
    const plan2 = dir > 0
      ? { oldPatches: r1.newRefs, newTimes: span(f + 8, f + 50), lo: f - 3, hi: f + 3 }
      : { oldTimes: span(f - 50, f - 8), newPatches: r1.oldRefs, lo: f - 3, hi: f + 3 };
    const r2 = await ClockCal.findFlip({ ...io, log: logStep(2) }, plan2);
    // 每次結果換算回「第 1 次跳分」的位置來比較
    const found = [r1.flip, r2.flip - dir * 60];
    let pair = Math.abs(found[1] - found[0]) <= 0.35 ? [found[0], found[1]] : null;
    if (!pair) {
      // 不一致：再找第 3 次，取互相吻合的兩次
      const f3 = r1.flip + dir * 120;
      const inRange = f3 > 60 && (!len || f3 + 52 < len);
      if (inRange) {
        const plan3 = { oldTimes: span(f3 - 50, f3 - 8), newTimes: span(f3 + 8, f3 + 50), lo: f3 - 3, hi: f3 + 3 };
        const r3 = await ClockCal.findFlip({ ...io, log: (m) => setOcrStatus(`第 3 次（驗證）：${m}`) }, plan3);
        const third = r3.flip - dir * 120;
        if (Math.abs(third - found[1]) <= 0.35) pair = [found[1], third];
        else if (Math.abs(third - found[0]) <= 0.35) pair = [found[0], third];
      }
    }
    if (!pair) {
      throw new Error('幾次跳分的結果對不起來，畫面可能不夠清楚（建議把畫質調到 1080p、時鐘框緊一點）。原本的校正沒有變更。');
    }
    const gap = Math.abs(pair[1] - pair[0]);
    const flip = (pair[0] + pair[1]) / 2;
    const precision = Math.max(gap / 2, 0.05);
    const before = state.cal ? videoToWall(0) : null;
    await setCal(flip, flipWall);
    const shift = before != null ? (videoToWall(0) - before) / 1000 : null;
    banner(
      `已用畫面時鐘校正：影片 ${fmtVideo(flip)} 是 ${fmtClock(flipWall)}（誤差約 ±${precision.toFixed(2)} 秒）` +
        (shift != null ? `，比原本的校正${shift >= 0 ? '晚' : '早'} ${Math.abs(shift).toFixed(1)} 秒。` : '。'),
      'info'
    );
  } catch (e) {
    if (!e.silent) {
      banner('畫面時鐘校正失敗：' + e.message);
      showOcrDebug(cap, box, e.message);
    }
  } finally {
    cap.stop();
    $('ocrShield').hidden = true;
    document.body.classList.remove('ocr-mode');
    await restorePlayer(resumeAt, wasMuted);
  }
}
// 失敗時顯示程式實際截到的畫面
function showOcrDebug(cap, box, message) {
  const d = cap.debug;
  if (!d?.full) return;
  const body = $('ocrDebugBody');
  body.innerHTML = '';
  body.appendChild(Object.assign(d.full, { className: 'full' }));
  const shots = document.createElement('div');
  shots.className = 'shots';
  d.shots.forEach((s, i) => {
    const fig = document.createElement('figure');
    fig.appendChild(s.canvas);
    fig.appendChild(document.createTextNode(`${i + 1}（影片 ${fmtVideo(s.t)}${s.ok ? '' : '・太暗'}）`));
    shots.appendChild(fig);
  });
  body.appendChild(shots);
  const info = document.createElement('pre');
  const st = d.settings || {};
  info.textContent = [
    `錯誤：${message}`,
    `裁切到播放器：${d.cropped ? '是' : '否'}　分享類型：${st.displaySurface || '?'}`,
    `截到的畫面大小：${d.size?.join('×')}　時鐘位置：${d.rect?.join(', ')}`,
    `框選（比例）：${box ? [box.x, box.y, box.w, box.h].map((v) => v.toFixed(3)).join(', ') : '?'}`,
    `視窗：${innerWidth}×${innerHeight}　縮放：${devicePixelRatio}　收到的畫面數：${cap.frames ?? '?'}　影片長度：${fmtVideo(state.videoLen)}`,
    `瀏覽器：${navigator.userAgent}`,
  ].join('\n');
  body.appendChild(info);
  $('ocrDebugDlg').showModal();
}
// 換回一般播放器，停在原本的位置。
// 要先播出畫面再暫停：影片還沒載入就暫停會一直是黑畫面（靜音播放，避免突然出聲）
async function restorePlayer(at, wasMuted) {
  await createPlayer(state.videoId, { start: at || 0 });
  try {
    if (at > 0) {
      player.mute();
      await showFrameAt(at);
      // 瀏覽器不讓它自動播放：改成顯示封面，按播放會從原本的位置開始
      if (player.getPlayerState() === YT.PlayerState.UNSTARTED) player.cueVideoById({ videoId: state.videoId, startSeconds: at });
    }
    if (wasMuted) player.mute();
    else player.unMute();
  } catch { /* 播放器尚未就緒 */ }
}
$('ocrCalBtn').addEventListener('click', () => runClockCalibration());
$('ocrBoxBtn').addEventListener('click', () => runClockCalibration({ repick: true }));
$('ocrCancelBtn').addEventListener('click', () => { ocrCancel = true; setOcrStatus('取消中…'); });

// ---------- 啟動 ----------
(async () => {
  let resume = null;
  try { resume = await ffl.finishLogin(); } catch (e) { banner(e.message); }
  $('videoInput').value = lsGet('video', '');
  if (canPickDir) state.dir = await loadHandle('logDir');
  // 上次開的是 FFLogs 報告：放回清單，按「載入」就能再開
  const lastFfl = ffl.parseReportUrl(lsGet('fflUrl', ''));
  if (lastFfl) state.logs = [fflEntry(lastFfl)];
  await refreshLogList();
  if (resume && openFflogs(resume)) return;
  if (!state.logs.length) {
    banner(
      canPickDir
        ? '第一次使用：按「選擇檔案…」選當天的 Network_*.log（會自動複製 ACT 的預設路徑，在選檔視窗貼上就能跳過去）。如果已經把 ACT 的 log 位置改到 AppData 以外，可以按「選擇資料夾…」，之後會自動列出每天的 log。'
        : '請按「選擇檔案…」選擇當天的 Network_*.log（ACT 的 log 通常在 %APPDATA%\\Advanced Combat Tracker\\FFXIVLogs）。',
      'info'
    );
  }
})();
