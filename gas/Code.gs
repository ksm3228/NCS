// 콘티 모아보기 - Apps Script (v1.9)
// 배포: 웹 앱 / 실행: 나 / 액세스: 모든 사용자

const MAX_HISTORY = 60;
const PDF_CACHE_SEC = 21600;   // 악보 PDF 저장 시간 (6시간, 최대값)
const DATA_CACHE_SEC = 300;    // 콘티 내용 저장 시간 (5분)
const CHUNK = 90000;           // 캐시 한 칸 크기 (100KB 제한)

function doGet(e) { return handle_((e && e.parameter) || {}); }

function doPost(e) {
  e = e || {};
  let p = Object.assign({}, e.parameter || {});
  try { if (e.postData && e.postData.contents) Object.assign(p, JSON.parse(e.postData.contents)); } catch (_) {}
  return handle_(p);
}

function handle_(p) {
  let out;
  try {
    if (p.action === 'add') out = addLink_(p.url || p.text || '');
    else if (p.action === 'pdf') out = getPdf_(p.id, p.file);
    else if (p.action === 'setyt') out = setYt_(p.id, p.idx, p.url);
    else if (p.action === 'list') out = { ok: true, list: getList_() };
    else out = getConti_(p.id);
  } catch (err) {
    out = { ok: false, error: String(err && err.message || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

// ---------- 저장소 ----------
function getList_() {
  const raw = PropertiesService.getScriptProperties().getProperty('LIST');
  return raw ? JSON.parse(raw) : [];
}
function saveList_(list) {
  PropertiesService.getScriptProperties().setProperty('LIST', JSON.stringify(list.slice(0, MAX_HISTORY)));
}

// ---------- 캐시 (큰 데이터는 나눠서 저장) ----------
function cacheGetBig_(key) {
  const c = CacheService.getScriptCache();
  const n = +c.get(key + '_n');
  if (!n) return null;
  const keys = [];
  for (let i = 0; i < n; i++) keys.push(key + '_' + i);
  const m = c.getAll(keys);
  let s = '';
  for (const k of keys) { if (m[k] == null) return null; s += m[k]; }
  return s;
}
function cachePutBig_(key, s, sec) {
  if (s.length > CHUNK * 300) return;   // 약 27MB 넘으면 저장 안 함
  const o = {};
  let n = 0;
  for (let i = 0; i < s.length; i += CHUNK) o[key + '_' + (n++)] = s.slice(i, i + CHUNK);
  o[key + '_n'] = String(n);
  try { CacheService.getScriptCache().putAll(o, sec); } catch (_) {}
}

// ---------- 유튜브 링크 스냅샷 (원본 삭제 대비, 영구 저장) ----------
function snapSave_(id, data) {
  try {
    const s = {
      title: data.title || '', date: data.date || '', playlist: data.playlist || '',
      songs: (data.songs || []).map(x => ({ title: x.title || '', url: x.url || '' }))
    };
    const j = JSON.stringify(s);
    if (j.length < 8500) PropertiesService.getScriptProperties().setProperty('s_' + id, j);
  } catch (_) {}
}
function snapGet_(id) {
  try {
    const r = PropertiesService.getScriptProperties().getProperty('s_' + id);
    return r ? JSON.parse(r) : null;
  } catch (_) { return null; }
}

// ---------- 직접 추가한 유튜브 링크 (곡 번호별) ----------
function ytGet_(id) {
  try {
    const r = PropertiesService.getScriptProperties().getProperty('y_' + id);
    return r ? JSON.parse(r) : {};
  } catch (_) { return {}; }
}
function ytMerge_(id, data) {
  const o = ytGet_(id);
  (data.songs || []).forEach((s, i) => {
    if (!s.url && o[i]) { s.url = o[i]; s.urlAdded = true; }
  });
  return data;
}
function setYt_(id, idx, url) {
  const f = findEntry_(id);
  const i = parseInt(idx, 10);
  if (!(i >= 0 && i < 100)) throw new Error('곡 번호 오류');
  url = String(url || '').trim();
  if (url && !/^https:\/\/([a-z]+\.)?(youtube\.com|youtu\.be)\//i.test(url)) throw new Error('유튜브 링크만 넣을 수 있습니다.');
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const props = PropertiesService.getScriptProperties();
    const o = ytGet_(f.entry.id);
    if (url) o[i] = url; else delete o[i];
    props.setProperty('y_' + f.entry.id, JSON.stringify(o));
    const snap = snapGet_(f.entry.id);
    if (snap && snap.songs && snap.songs[i]) {
      snap.songs[i].url = url;
      props.setProperty('s_' + f.entry.id, JSON.stringify(snap));
    }
  } finally { lock.releaseLock(); }
  return { ok: true };
}

// ---------- 링크 파싱 ----------
function parseLink_(text) {
  const m = String(text).match(/https:\/\/([a-z0-9\-\.]+\.chatgpt\.site)\/s\/([A-Za-z0-9_-]{10,})/i);
  if (!m) throw new Error('콘티 링크를 찾지 못했습니다.');
  return { origin: 'https://' + m[1], id: m[2] };
}

function fetchJson_(url) {
  const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
  if (res.getResponseCode() === 404) throw new Error('원본 콘티 링크가 삭제되었거나 바뀌었습니다.');
  if (res.getResponseCode() !== 200) throw new Error('원본 사이트 응답 오류 (' + res.getResponseCode() + ')');
  return JSON.parse(res.getContentText('UTF-8'));
}

// ---------- 등록 ----------
function addLink_(text) {
  const link = parseLink_(text);
  const data = fetchJson_(link.origin + '/api/team/' + link.id);
  const entry = {
    id: link.id,
    origin: link.origin,
    title: data.title || '',
    date: data.date || '',
    added: new Date().toISOString()
  };
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const list = getList_().filter(x => x.id !== link.id);
    list.unshift(entry);
    list.sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.added || '').localeCompare(a.added || ''));
    saveList_(list);
  } finally { lock.releaseLock(); }
  // 콘티 내용과 악보 미리 받아두기
  snapSave_(link.id, data);
  try {
    cachePutBig_('c_' + link.id, JSON.stringify(data), DATA_CACHE_SEC);
    if (data.combined && data.combined.id) getPdf_(link.id, data.combined.id);
  } catch (_) {}
  return { ok: true, entry: entry };
}

// ---------- 조회 ----------
function findEntry_(id) {
  const list = getList_();
  if (!list.length) throw new Error('아직 등록된 콘티가 없습니다.');
  const entry = id ? list.find(x => x.id === id) : list[0];
  if (!entry) throw new Error('해당 콘티를 찾지 못했습니다.');
  return { entry: entry, list: list };
}

function getConti_(id) {
  const f = findEntry_(id);
  const key = 'c_' + f.entry.id;
  const cached = cacheGetBig_(key);
  let data;
  if (cached) data = ytMerge_(f.entry.id, JSON.parse(cached));
  else {
    try {
      data = fetchJson_(f.entry.origin + '/api/team/' + f.entry.id);
    } catch (err) {
      const isLatest = f.list[0] && f.list[0].id === f.entry.id;
      let snap = snapGet_(f.entry.id), snapOwn = !!snap;
      if (!snap && isLatest) for (const x of f.list) { if (x.id !== f.entry.id && (snap = snapGet_(x.id))) break; }
      const msg = String(err && err.message || err);
      const notFound = /삭제/.test(msg);
      // 원본 삭제 + 저장된 영상 없음 + 최신 아님 → 목록에서 자동 제거
      if (notFound && !snapOwn && !isLatest) {
        const lock = LockService.getScriptLock();
        lock.waitLock(10000);
        try { saveList_(getList_().filter(x => x.id !== f.entry.id)); } finally { lock.releaseLock(); }
        return { ok: false, error: msg, removed: true };
      }
      return { ok: false, error: msg, notFound: notFound, isLatest: isLatest, snapOwn: snapOwn, entry: f.entry, list: f.list, snap: snap };
    }
    cachePutBig_(key, JSON.stringify(data), DATA_CACHE_SEC);
    ytMerge_(f.entry.id, data);
    snapSave_(f.entry.id, data);
  }
  return { ok: true, entry: f.entry, data: data, list: f.list };
}

function getPdf_(id, file) {
  if (!/^[a-f0-9\-]{36}$/i.test(file || '')) throw new Error('파일 ID 오류');
  const f = findEntry_(id);
  const key = 'p_' + f.entry.id + '_' + file;
  const cached = cacheGetBig_(key);
  if (cached) return { ok: true, b64: cached };
  const res = UrlFetchApp.fetch(f.entry.origin + '/api/team/' + f.entry.id + '/' + file, { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error('PDF를 가져오지 못했습니다 (' + res.getResponseCode() + ')');
  const b64 = Utilities.base64Encode(res.getBlob().getBytes());
  cachePutBig_(key, b64, PDF_CACHE_SEC);
  return { ok: true, b64: b64 };
}
