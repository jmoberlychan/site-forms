/* Site Defects — offline inspection notes + photos.
   All data lives on the device in IndexedDB. Nothing is sent anywhere. */
'use strict';

const APP_VERSION = '1.19.0';
const RESULTS = ['1', '0', 'NA', 'NR'];
const GENERAL = '_general';
const isGeneral = id => String(id).startsWith(GENERAL);
const generalId = comp => GENERAL + '::' + comp;

/* ================= IndexedDB ================= */
let dbp = null;
// 1.14.0: test mode. A test phone keeps all its data in its own storage, completely separate from the real one.
// 1.18.1: the built-in camera is only offered on test phones (Test mode); real projects always use the iPhone camera
const CAM_OK = () => !!TEST_PHONE;
const TEST_PHONE = (() => { try { const v = localStorage.getItem('sd-test-phone') || ''; return /^[A-F]$/.test(v) ? v : ''; } catch (_) { return ''; } })();
const DB_NAME = TEST_PHONE ? 'site-defects-test-' + TEST_PHONE : 'site-defects';
function db() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('meta', { keyPath: 'k' });
      d.createObjectStore('projects', { keyPath: 'id' });
      const o = d.createObjectStore('obs', { keyPath: 'key' });
      o.createIndex('projectId', 'projectId');
      const p = d.createObjectStore('photos', { keyPath: 'id' });
      p.createIndex('projectId', 'projectId');
      d.createObjectStore('blobs');   // id -> full-size Blob
      d.createObjectStore('thumbs');  // id -> thumbnail Blob
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
function reqP(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
function txDone(t) { return new Promise((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error('Transaction aborted')); }); }
async function get(store, key) { const d = await db(); return reqP(d.transaction(store).objectStore(store).get(key)); }
async function put(store, val, key) { const d = await db(); const t = d.transaction(store, 'readwrite'); t.objectStore(store).put(val, key); return txDone(t); }
async function del(store, key) { const d = await db(); const t = d.transaction(store, 'readwrite'); t.objectStore(store).delete(key); return txDone(t); }
async function getAll(store) { const d = await db(); return reqP(d.transaction(store).objectStore(store).getAll()); }
async function byProject(store, pid) { const d = await db(); return reqP(d.transaction(store).objectStore(store).index('projectId').getAll(pid)); }

/* ================= State ================= */
const S = {
  settings: { initials: '', activeProjectId: null, photoMax: 0, partMB: 2048, keepDays: 3, batch: 1, camera: 'native', vidQ: '1080', lockZoom: true },
  projects: [],
  project: null,
  obs: new Map(),        // key -> obs
  photos: [],            // metadata for active project
  selecting: new Set(),  // tray selection
  openNotes: new Set(),
};
const thumbURL = new Map();

function obsKey(unit, defectId) { return S.project.id + '|' + unit + '|' + defectId; }
function getObs(unit, defectId) { return S.obs.get(obsKey(unit, defectId)); }
function ctx() { const p = S.project; return { unit: p.state.unit, component: p.state.component, item: curItem() }; }

async function saveSettings() { await put('meta', { k: 'settings', ...S.settings }); }
async function saveProject() { S.project.updatedAt = Date.now(); await put('projects', S.project); }

async function loadAll() {
  const s = await get('meta', 'settings');
  if (s) { delete s.k; Object.assign(S.settings, s); }
  if (TEST_PHONE && !S.settings.initials) { S.settings.initials = 'T' + TEST_PHONE; await saveSettings(); }   // test phone A = inspector TA
  // 1.7.1: ZIPs are no longer built in memory, so parts can be much bigger
  if ((S.settings.partV || 0) < 2) { if (!(S.settings.partMB >= 2048)) S.settings.partMB = 2048; if (S.settings.keepDays == null) S.settings.keepDays = 3; S.settings.partV = 2; }
  S.projects = (await getAll('projects')).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const p = S.projects.find(x => x.id === S.settings.activeProjectId) || S.projects[0] || null;
  await activate(p);
}
async function activate(p) {
  await flushNotes();
  S.project = p || null;
  S.obs.clear(); S.photos = []; S.selecting.clear(); S.openNotes.clear();
  thumbURL.forEach(u => URL.revokeObjectURL(u)); thumbURL.clear();
  await dtLoad(p ? p.id : null);   // 1.19.0: destructive testing data (kept apart from the VI results)
  if (!p) return;
  S.settings.activeProjectId = p.id; await saveSettings();
  for (const o of await byProject('obs', p.id)) S.obs.set(o.key, o);
  S.photos = (await byProject('photos', p.id)).sort((a, b) => a.takenAt - b.takenAt);
  for (const ph of S.photos) { // migrate v1.0 photos
    if (!ph.exp) ph.exp = { r: ph.exportedAt || null, o: null };
  }
  // 1.9.2: remember where photos exported before 1.9.2 went (their component folder). Unlinked ones now belong loose in
  // the unit folder, so their sorted copy is exported again there (the PC Combine page then removes the old copy).
  for (const ph of S.photos) {
    if (ph.exp.r && !ph.expPath) { ph.expPath = componentPath(ph, p); syncExport(ph); savePhotoMeta(ph); }
  }
  // 1.17.1: put right photos left in the wrong component's folder by 1.17.0 and earlier (see fitComponent).
  // They're exported again into the right folder with the next export, and the Combine page removes the old copy.
  const refiled = S.photos.filter(ph => fitComponent(ph));
  for (const ph of refiled) savePhotoMeta(ph);
  if (refiled.length) setTimeout(() => alertSheet('Photos moved to the right folder', `${refiled.length} photo${refiled.length > 1 ? 's were' : ' was'} filed under a component other than the condition${refiled.length > 1 ? 's they prove' : ' it proves'} (for example, a Fiber Cement photo in the Stucco folder). ${refiled.length > 1 ? 'They’ve' : 'It’s'} been moved into the right component's folder:\n\n${refiled.slice(0, 12).map(ph => `${ph.name}: ${ph.unit}, ${ph.takenDuring} → ${ph.component}`).join('\n')}${refiled.length > 12 ? `\n…and ${refiled.length - 12} more` : ''}\n\nNothing else changed: results, notes and links are the same. ${refiled.length > 1 ? 'They’ll' : 'It’ll'} be exported again with the next export, and the Combine page removes the old ${refiled.length > 1 ? 'copies' : 'copy'} on the PC.`), 1200);
  p.state = p.state || {};
  p.addedComps = p.addedComps || [];
  if (!p.units.some(u => u.label === p.state.unit)) p.state.unit = null;
  if (!p.components.includes(p.state.component)) p.state.component = null;
  if (p.state.unit && p.state.component && !compsFor(p.state.unit).includes(p.state.component)) p.state.component = null;
  if (!hasBldgs()) p.state.view = 'unit';
}

/* ================= Helpers ================= */
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Short stable hash (FNV-1a) so names with no Latin letters or digits still get distinct ids
const shortHash = s => { let h = 0x811c9dc5; for (const ch of String(s).normalize('NFC')) { h ^= ch.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(36); };
const slug = s => String(s).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'u' + shortHash(s);
const safeName = s => String(s).replace(/[\\/:*?"<>|#%]+/g, '-').replace(/\s+/g, ' ').trim().replace(/^\.+/, '') || 'Unnamed';
const pad = (n, w) => String(n).padStart(w, '0');
function isoDay(t) { const d = new Date(t); return d.getFullYear() + '-' + pad(d.getMonth() + 1, 2) + '-' + pad(d.getDate(), 2); }
function dateKey(t) { const d = new Date(t); return d.getFullYear() + pad(d.getMonth() + 1, 2) + pad(d.getDate(), 2); }
function stamp(t) { const d = new Date(t); return dateKey(t) + '-' + pad(d.getHours(), 2) + pad(d.getMinutes(), 2) + pad(d.getSeconds(), 2); }   // yyyymmdd-hhmmss: two exports never share a name
function fmtTime(t) { return new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); }
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
function defectsFor(component) { return S.project.defects.filter(d => d.component === component); }
/* ---------- Items: one form per window / door (1.10.0) ----------
   A "Multiple" component (Window, Entry Door…) has numbered items at each unit: Window 1, Window 2…
   Each item's results use the condition id plus the item number: "<conditionId>~3". Items are matched
   across inspectors by unit and number, so everyone numbering in the same order lines up. */
// ITEM_SEP and splitCid() are in sheets.js (shared with the Combine page)
const itemCid = (base, n) => n ? base + ITEM_SEP + n : base;
const isMulti = c => !!S.project && (S.project.multiComps || []).includes(c);
const itemsKey = (unit, comp) => unit + '|' + comp;
function itemsOf(unit, comp) { const p = S.project; return ((p.inst || {})[itemsKey(unit, comp)] || []); }
function itemLabel(unit, comp, n) { const it = itemsOf(unit, comp).find(x => x.n === n); return it ? it.label : `${comp} ${n}`; }
function curItem() { const p = S.project, st = p.state; if (!st.unit || !st.component || !isMulti(st.component)) return null; const n = (st.item || {})[itemsKey(st.unit, st.component)]; return itemsOf(st.unit, st.component).some(x => x.n === n) ? n : null; }
function baseDefect(id) { return S.project.defects.find(d => d.id === id); }
// A condition by id; for an item ("…~3") a copy of the condition carrying the item's id, number and name.
function defectById(id) {
  const { base, n } = splitCid(id); const d = baseDefect(n ? base : id);
  if (!d || !n) return d;
  return { ...d, id: itemCid(d.id, n), baseId: d.id, item: n };
}
// The conditions on screen: for a Multiple component, the current item's copies.
function defectsHere(component) { const n = isMulti(component) ? curItem() : null; return defectsFor(component).map(d => n ? defectById(itemCid(d.id, n)) : d); }
/* ---------- Typed answers (1.10.0) ---------- */
const answerOf = d => (d && d.answer) || 'result';
const isTyped = d => answerOf(d) !== 'result';
const TYPED_RESULTS = ['NA', 'NR'];
const recorded = o => !!(o && (o.value || (o.ans != null && String(o.ans).trim() !== '')));
// parseMeasure() is in sheets.js (shared with the Combine page)
// A condition, or (1.9.1) a component's General notes & photos entry, which photos can be linked to
// without proving any one defect. Its id is generalId(component).
function condById(id) {
  if (isGeneral(id)) { const { base, n } = splitCid(id); const component = String(base).split('::')[1] || ''; return { id, component, label: 'General photo · ' + component + (n ? ' · ' + itemLabel(ctx().unit || '', component, n) : ''), code: '', general: true, item: n }; }
  return defectById(id);
}
// Folder names in the sorted export. Names that are already fine on Windows come out unchanged.
function folderName(s) {
  let n = safeName(s).replace(/[\u0000-\u001f\u007f]/g, '');
  if (n.length > 40) n = n.slice(0, 40);
  n = n.replace(/[. ]+$/, '');
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(n)) n = '_' + n;
  return n || 'Unnamed';
}
// Where a photo's sorted copy goes:
// - linked photos: Photos/<unit>/<component>/   (buildings: Photos/Buildings/<building>/<component>/, 1.9.0)
// - unlinked photos: loose in Photos/<unit>/ (1.9.2), until they're linked
// A photo already exported and removed from the phone stays where it was exported (its file can't be exported again).
function unitDir(p, proj) { const e = proj && proj.units.find(u => u.label === p.unit); return 'Photos/' + (e && e.kind === 'building' ? BLDG_DIR + '/' : '') + folderName(p.unit) + '/'; }
function componentPath(p, proj = S.project) { if (p.other || p.dt) return pathNow(p, proj); return unitDir(p, proj) + folderName(p.component) + '/' + p.name; }   // before 1.9.2, every photo went here
// An item's photos (1.10.0) go one level deeper: Photos/<unit>/<component>/<Window 3>/
function itemDir(p, proj) {
  const n = p.defectIds && p.defectIds.length ? splitCid(p.defectIds[0]).n : null; if (!n || !proj) return '';
  const it = ((proj.inst || {})[p.unit + '|' + p.component] || []).find(x => x.n === n);
  return folderName(it ? it.label : `${p.component} ${n}`) + '/';
}
// 1.17.0: "other photos" (a weather screenshot, a lunch receipt) belong to the project, not to a unit: they're numbered
// with everything else but only ever exported in Unsorted (Original names + Renamed), and never in the spreadsheet.
const OTHER_PICK = '\u0001other';
// 1.19.0: destructive testing photos: Photos/DT/<Unit>/<Opening>/<Step>/ (dt.js keeps the folder names on the photo)
function dtPathOf(p) { const t = p.dt || {}; return 'Photos/DT/' + folderName(p.unit || 'Unit') + '/' + folderName(t.f || 'Test') + '/' + (t.sf ? folderName(t.sf) + '/' : '') + p.name; }
function pathNow(p, proj = S.project) { if (p.other) return 'Unsorted/Renamed/' + p.name; if (p.dt) return dtPathOf(p); return (p.defectIds && p.defectIds.length) ? unitDir(p, proj) + folderName(p.component) + '/' + itemDir(p, proj) + p.name : unitDir(p, proj) + p.name; }
function photoPath(p, proj = S.project) { return p.removed ? (p.expPath || componentPath(p, proj)) : pathNow(p, proj); }
// When a photo's folder changes (linked, unlinked, moved), its sorted copy has to be exported again.
function syncExport(p) { if (!p.removed && p.exp && p.exp.r && p.expPath && p.expPath !== pathNow(p)) p.exp.r = null; }
function genericOrigName(t, ext = 'jpg') { const d = new Date(t); return `${ext === 'jpg' ? 'IMG' : 'VID'}_${dateKey(t)}_${pad(d.getHours(), 2)}${pad(d.getMinutes(), 2)}${pad(d.getSeconds(), 2)}.${ext}`; }
// 1.16.0: the day in a photo's name. Library photos can be named by the day they were taken (or a day typed in),
// which can differ from the day they were added (takenAt).
function nameDayOf(p) { return p.nameDay || dateKey(p.takenAt); }
function origNameOf(p) { return p.origName || genericOrigName(p.takenAt, p.ext || 'jpg'); }
const isVideo = p => p && p.kind === 'video';
function isVideoFile(f) { return /^video\//.test(f.type || '') || /\.(mov|mp4|m4v|3gp|webm)$/i.test(f.name || ''); }
function videoExt(f) {
  const m = String(f.name || '').match(/\.(mov|mp4|m4v|3gp|webm)$/i); if (m) return m[1].toLowerCase();
  return /quicktime/.test(f.type) ? 'mov' : /webm/.test(f.type) ? 'webm' : 'mp4';
}
// Grab a still frame from a video for its thumbnail. Falls back to a plain play-icon tile.
function videoThumb(f) {
  return new Promise(res => {
    const u = URL.createObjectURL(f); const v = document.createElement('video');
    let done = false;
    const finish = blob => { if (done) return; done = true; v.removeAttribute('src'); v.load(); URL.revokeObjectURL(u); res(blob); };
    const fallback = () => {
      const c = document.createElement('canvas'); c.width = 320; c.height = 240; const g = c.getContext('2d');
      g.fillStyle = '#15201C'; g.fillRect(0, 0, 320, 240); g.fillStyle = '#FFD60A';
      g.beginPath(); g.moveTo(135, 85); g.lineTo(195, 120); g.lineTo(135, 155); g.closePath(); g.fill();
      c.toBlob(b => finish(b), 'image/jpeg', 0.7);
    };
    const t = setTimeout(fallback, 5000);
    v.muted = true; v.playsInline = true; v.preload = 'auto'; v.setAttribute('playsinline', '');
    v.onloadeddata = () => { try { v.currentTime = Math.min(0.5, (v.duration || 1) / 2); } catch (_) { clearTimeout(t); fallback(); } };
    v.onseeked = () => {
      clearTimeout(t);
      try {
        const w = v.videoWidth, h = v.videoHeight; if (!w || !h) { fallback(); return; }
        const sc = Math.min(1, 320 / Math.max(w, h)); const c = document.createElement('canvas');
        c.width = Math.round(w * sc); c.height = Math.round(h * sc); c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
        c.toBlob(b => b ? finish(b) : fallback(), 'image/jpeg', 0.7);
      } catch (_) { fallback(); }
    };
    v.onerror = () => { clearTimeout(t); fallback(); };
    v.src = u;
  });
}
function hasBlob(p) { return !p.removed; }
/* ---------- Buildings (1.9.0) ----------
   When the setup file says roofs are recorded by building, buildings are kept in the same list as units
   (results and photos are keyed by name either way) but marked kind: 'building'. They are shown, stepped
   through and exported separately, and only the building components (the roof) are offered at a building;
   those components are not offered at units. */
const BLDG_DIR = 'Buildings';                                    // photos: Photos/Buildings/<building>/<component>/
const isBldg = u => !!u && u.kind === 'building';
const entryOf = label => S.project && S.project.units.find(u => u.label === label);
const isBldgLabel = label => isBldg(entryOf(label));
const kindOf = label => isBldgLabel(label) ? 'building' : 'unit';
const hasBldgs = () => !!S.project && S.project.units.some(isBldg);
const isBldgComp = c => !!S.project && (S.project.bldgComps || []).includes(c);
const bldgMode = () => !!S.project && S.project.roofBy === 'building';
// The components offered at a unit or building.
function compsOfKind(kind) {
  const p = S.project; if (!p) return [];
  if (kind === 'building') return p.components.filter(isBldgComp);
  return bldgMode() ? p.components.filter(c => !isBldgComp(c)) : p.components;
}
const compsFor = label => compsOfKind(label ? kindOf(label) : 'unit');
const KIND_WORD = { unit: 'Unit', building: 'Building' };
const kindWord = label => KIND_WORD[kindOf(label)];
// Which list is showing: the current entry's kind, or the list last switched to.
function curView() { const p = S.project; if (!p) return 'unit'; if (p.state.unit) return kindOf(p.state.unit); return hasBldgs() && p.state.view === 'building' ? 'building' : 'unit'; }
// Go to a unit or building. The component carries over if it's offered there; otherwise the last one used
// for that kind (or the only one, e.g. Roof at buildings) is picked.
function setEntry(label) {
  const p = S.project, st = p.state;
  if (st.unit && st.component) { st.lastComp = st.lastComp || {}; st.lastComp[kindOf(st.unit)] = st.component; }
  st.unit = label; const kind = kindOf(label); st.view = kind;
  st.last = st.last || {}; st.last[kind] = label;
  const cs = compsFor(label);
  if (!cs.includes(st.component)) {
    const lc = st.lastComp && st.lastComp[kind];
    st.component = cs.includes(lc) ? lc : cs.length === 1 ? cs[0] : null;
  }
}
// The Units | Buildings switch in the header.
async function switchView(kind) {
  const p = S.project, st = p.state;
  if (curView() === kind) return;
  if (st.unit && st.component) { st.lastComp = st.lastComp || {}; st.lastComp[kindOf(st.unit)] = st.component; }
  const back = st.last && st.last[kind];
  if (back && entryOf(back) && kindOf(back) === kind) setEntry(back);
  else { st.unit = null; st.view = kind; const cs = compsOfKind(kind); st.component = cs.includes(st.lastComp && st.lastComp[kind]) ? st.lastComp[kind] : cs.length === 1 ? cs[0] : null; }
  await saveProject(); render(); window.scrollTo(0, 0);
  if (!st.unit) pickUnit(kind);
}
// Schedule cell -> sortable number, or null if it isn't a date (1.10.8 adds the optional day name and time).
// Same scale as before (ms / 1e8), so files that use plain dates sort exactly as they did.
function schedDateTime(t, now = new Date()) {
  let s = String(t || '').trim().replace(/^(mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)[a-z]*\.?,?\s+/i, '');
  let y, mo, d, m;
  if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s]+|$)/))) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else if ((m = s.match(/^(\d{1,2})[\/.\-](\d{1,2})(?:[\/.\-](\d{2}|\d{4}))?(?:,?\s+|$)/))) {
    mo = +m[1]; d = +m[2];
    if (m[3]) { y = +m[3]; if (y < 100) y += 2000; }
    else {   // no year: this year, unless that date is more than 6 months ago (then next year)
      y = now.getFullYear();
      if (Date.UTC(y, mo - 1, d) < Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) - 182 * 864e5) y++;
    }
  } else return null;
  if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return null;
  const rest = s.slice(m[0].length).trim();
  let h = 0, mi = 0;
  if (rest) {
    const tm = rest.match(/^(?:at\s+)?(\d{1,2})(?::(\d{2}))?(?::\d{2})?\s*([ap])?\.?\s*m?\.?$/i);
    if (!tm) return null;
    h = +tm[1]; mi = +(tm[2] || 0);
    if (tm[3]) { if (h === 12) h = 0; if (/p/i.test(tm[3])) h += 12; }
    if (h > 23 || mi > 59) return null;
  }
  return Date.UTC(y, mo - 1, d, h, mi) / 1e8;
}
// Units in working order: scheduled units first (by schedule), then everything else in list order.
// kind: 'unit' or 'building' (default: units).
function unitsInOrder(kind = 'unit') {
  const us = S.project.units.filter(u => (kind === 'building') === isBldg(u)).map((u, i) => ({ u, i }));
  const sch = us.filter(x => x.u.sched != null).sort((a, b) => a.u.sched - b.u.sched || a.i - b.i);
  const rest = us.filter(x => x.u.sched == null);
  return [...sch, ...rest].map(x => x.u);
}
const isAddedComp = c => (S.project.addedComps || []).includes(c);
const isOrphanComp = c => (S.project.orphanComps || []).includes(c);
function mb(n) { return n >= 1073741824 ? (n / 1073741824).toFixed(1) + ' GB' : (n / 1048576).toFixed(n > 1048576 * 100 ? 0 : 1) + ' MB'; }
const PHOTO_EST = 7 * 1048576;   // planning size of one full-resolution photo (iPhone 17 Pro: about 5 MB)

let toastT;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 2200);
}
function busy(msg) {
  let b = $('.busy');
  if (msg == null) { b && b.remove(); return; }
  if (!b) { b = document.createElement('div'); b.className = 'busy'; document.body.appendChild(b); }
  b.textContent = msg;
}

/* ================= Excel import ================= */
const norm = v => String(v ?? '').trim().toLowerCase().replace(/[\s_]+/g, ' ');
function findHeader(rows, tests) {
  for (let r = 0; r < Math.min(rows.length, 8); r++) {
    const row = rows[r] || [];
    const hit = {};
    // a test can be a list of patterns in priority order: the column matching the earliest pattern wins
    for (const k in tests) {
      const list = [].concat(tests[k]); let best = Infinity;
      row.forEach((c, i) => { const n = norm(c); const r = list.findIndex(re => re.test(n)); if (r >= 0 && r < best) { best = r; hit[k] = i; } });
    }
    if (Object.keys(tests).every(k => k.startsWith('opt') || hit[k] != null)) return { row: r, cols: hit };
  }
  return null;
}
// Project numbers are ######.## (or ######.##-XXXX). Excel often stores ######.00 as the number ######: put the .00 back.
const PROJ_RE = /^\d{6}\.\d{2}(-[A-Za-z0-9]{4})?$/;
function fixProjNum(t) { return /^\d{6}(\.\d{1,2})?$/.test(t) ? Number(t).toFixed(2) : t; }
function parseWorkbook(wb, fileName) {
  // 1.19.0: sheets whose names start with "DT" are for destructive testing only (dt.js reads them)
  const sheets = wb.SheetNames.filter(n => !isDtSheetName(n)).map(n => ({ name: n, rows: XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, defval: '', raw: false, blankrows: false }) }));
  let number = '', name = '', roofSetting = '';
  for (const s of sheets) for (const r of s.rows) {
    const k = norm(r[0]);
    if (/^(project|job) ?(number|no\.?|#|num)$/.test(k) && String(r[1]).trim()) number = fixProjNum(String(r[1]).trim());
    if (/^(project|job) ?name$/.test(k) && String(r[1]).trim()) name = String(r[1]).trim();
    // "Roofs: By unit" or "Roofs: By building" (1.9.0)
    // first one found wins, and only a short value counts, so an instructions sheet that mentions roofs can't override it
    if (!roofSetting && /^roof(s|ing)?( (are )?(recorded|inspected|observed))?( (by|at|per))?:?$/.test(k) && /^(by |at |per )?(unit|units|building|buildings|bldg|bldgs)$/.test(norm(r[1]).replace(/\.$/, ''))) roofSetting = norm(r[1]);
  }
  const isBldgSheet = s => /building|bldg/i.test(s.name);
  // Defects: long format (Component | Defect [| Code])
  let defects = [];
  const order = s => /defect|condition/i.test(s.name) ? 0 : 1;
  for (const s of [...sheets].sort((a, b) => order(a) - order(b))) {
    if (isBldgSheet(s)) continue;
    const h = findHeader(s.rows, { comp: /^(component|category|system|area)s?$/, def: /^(defect|defects|condition|conditions|defect description|description|item)$/, optCode: /^(code|id|ref|no\.?|#|defect code|defect no\.?)$/, optAt: /^(recorded at|record at|recorded by|applies to|level)$/,
      // 1.10.0: typed answers and repeatable components
      optAns: /^(answer|answer type|answer as|input|input type|record as)$/, optChoices: /^(choices|choice list|options|list)$/, optUnits: /^(units|unit of measure|measure units|uom)$/, optMulti: /^(multiple|multiple items|repeat|repeatable|one per item|per item)$/ });
    if (!h) continue;
    let last = '';
    for (const r of s.rows.slice(h.row + 1)) {
      const c = String(r[h.cols.comp] ?? '').trim() || last; // allow merged/blank component cells
      const d = String(r[h.cols.def] ?? '').trim();
      if (!d || !c) continue;
      last = c;
      const cell = k => h.cols[k] != null ? String(r[h.cols[k]] ?? '').trim() : '';
      defects.push({ component: c, label: d, code: cell('optCode'), at: norm(cell('optAt')), ...answerSpec(cell('optAns'), cell('optChoices'), cell('optUnits')), multi: /^(y|yes|true|x|1|multiple)$/i.test(cell('optMulti')) });
    }
    if (defects.length) break;
  }
  // Defects: wide format (each column header is a component)
  if (!defects.length) {
    const s = sheets.find(x => /defect|condition/i.test(x.name));
    if (s && s.rows.length > 1) {
      const head = s.rows[0];
      head.forEach((c, i) => {
        const comp = String(c).trim(); if (!comp) return;
        for (const r of s.rows.slice(1)) { const d = String(r[i] ?? '').trim(); if (d) defects.push({ component: comp, label: d, code: '' }); }
      });
    }
  }
  // Units (+ optional Schedule column)
  const UNIT_ONLY = [/^(unit|units|unit #|unit no\.?|unit number|unit address|unit id)$/, /^unit/];
  const ADDR_RE = /^(address|addresses)$/;
  const UNIT_RE = [...UNIT_ONLY, ADDR_RE];           // a "Unit…" column always wins over "Address"
  const SCHED_RE = /^(schedule|scheduled|schedule order|schedule #|visit|visit order|visit #|visit no\.?|order|priority|sequence|seq)$/;
  const isSchedSheet = s => /schedule/i.test(s.name);
  const schedValue = (raw, rowIdx) => {
    const t = String(raw ?? '').trim(); if (!t) return null;
    const n = Number(t.replace(/[^0-9.\-]/g, ''));
    if (/^[#\s]*-?\d+(\.\d+)?$/.test(t)) return n;
    // a visit date, with or without a day name and a time (1.10.8): "Mon 11/16 8:00 AM", "11/16/2026 1:30PM",
    // "2026-11-16 13:30", "11/16/26". Parsed by hand so every phone reads it the same: earliest first.
    const dt = schedDateTime(t);
    if (dt != null) return dt;
    return 1e6 + rowIdx;  // anything else ("x", "yes", "9:30 AM"…): scheduled, in sheet order, showing the text
  };
  let units = [];
  // first look for a "Unit" column on any sheet; use an "Address" column only if no sheet has one
  for (const unitTest of [UNIT_ONLY, ADDR_RE]) {
  if (units.length) break;
  for (const s of [...sheets].filter(x => !isSchedSheet(x) && !isBldgSheet(x)).sort((a, b) => (/unit|address/i.test(b.name) ? 1 : 0) - (/unit|address/i.test(a.name) ? 1 : 0))) {
    const h = findHeader(s.rows, { unit: unitTest, optDesc: /^(address|description|location|notes|building|bldg|street address)$/, optSched: SCHED_RE });
    if (!h) continue;
    s.rows.slice(h.row + 1).forEach((r, ri) => {
      const u = String(r[h.cols.unit] ?? '').trim(); if (!u) return;
      const desc = h.cols.optDesc != null && h.cols.optDesc !== h.cols.unit ? String(r[h.cols.optDesc] ?? '').trim() : '';
      const schedRaw = h.cols.optSched != null ? String(r[h.cols.optSched] ?? '').trim() : '';
      const sched = h.cols.optSched != null ? schedValue(schedRaw, ri) : null;
      if (!units.some(x => x.label === u)) units.push({ label: u, desc, sched, schedLabel: sched != null ? schedRaw : '' });
    });
    if (units.length) break;
  }
  }
  // Separate "Schedule" sheet: units listed in visit order (overrides any Schedule column)
  const ss = sheets.find(isSchedSheet);
  if (ss) {
    const h = findHeader(ss.rows, { unit: UNIT_RE, optWhen: /^(date|visit date|day|time|when|notes|note)$/ });
    if (h) {
      let k = 0; units.forEach(u => { u.sched = null; u.schedLabel = ''; });
      for (const r of ss.rows.slice(h.row + 1)) {
        const lbl = String(r[h.cols.unit] ?? '').trim(); if (!lbl) continue;
        const when = h.cols.optWhen != null ? String(r[h.cols.optWhen] ?? '').trim() : '';
        let u = units.find(x => x.label === lbl);
        if (!u) { u = { label: lbl, desc: '', sched: null, schedLabel: '' }; units.push(u); }
        if (u.sched == null) { u.sched = ++k; u.schedLabel = when || String(k); }
      }
    }
  }
  // Buildings (1.9.0): a sheet named "Buildings" (or "Bldgs") with a "Building" column, in the order to list them.
  // Used only when roofs are recorded by building.
  const buildings = [];
  for (const s of sheets.filter(isBldgSheet)) {
    const h = findHeader(s.rows, { unit: [/^(building|buildings|building #|building no\.?|building number|building name|bldg|bldg #|bldg no\.?)$/, /^(building|bldg)/], optDesc: /^(address|description|location|notes|street address)$/, optSched: SCHED_RE });
    if (!h) continue;
    s.rows.slice(h.row + 1).forEach((r, ri) => {
      const b = String(r[h.cols.unit] ?? '').trim(); if (!b) return;
      const desc = h.cols.optDesc != null ? String(r[h.cols.optDesc] ?? '').trim() : '';
      const schedRaw = h.cols.optSched != null ? String(r[h.cols.optSched] ?? '').trim() : '';
      const sched = h.cols.optSched != null ? schedValue(schedRaw, ri) : null;
      if (!buildings.some(x => x.label === b)) buildings.push({ label: b, desc, sched, schedLabel: sched != null ? schedRaw : '', kind: 'building' });
    });
    if (buildings.length) break;
  }
  // Roofs by unit or by building: the Project sheet's "Roofs" row decides; with no row, a Buildings list means by building.
  const roofBy = /build|bldg/.test(roofSetting) ? 'building' : /unit/.test(roofSetting) ? 'unit' : (buildings.length ? 'building' : 'unit');
  // Stable defect ids
  const seen = new Map();
  defects = defects.map(d => {
    let id = slug(d.component) + '__' + slug(d.code ? d.code + ' ' + d.label : d.label);
    const n = (seen.get(id) || 0) + 1; seen.set(id, n); if (n > 1) id += '-' + n;
    return { ...d, id };
  });
  const components = [...new Set(defects.map(d => d.component))];
  // Building components: the Defects sheet's "Recorded at" column if it says Building, otherwise the roof components.
  let bldgComps = [];
  if (roofBy === 'building') {
    const marked = components.filter(c => defects.some(d => d.component === c && /build|bldg/.test(d.at)));
    bldgComps = marked.length ? marked : components.filter(c => /^roof/i.test(c));
  }
  defects.forEach(d => delete d.at);
  // components with "Multiple: Yes" on any of their rows: one form per item (each window, each door)
  const multiComps = components.filter(c => defects.some(d => d.component === c && d.multi));
  defects.forEach(d => delete d.multi);
  if (!number) { const m = String(fileName || '').match(/^([A-Za-z0-9][A-Za-z0-9.\-]{1,20})[ _]/); if (m) number = m[1]; }
  return { number, name, units, components, defects, roofBy, roofSetting, buildings: roofBy === 'building' ? buildings : [], ignoredBuildings: roofBy === 'building' ? 0 : buildings.length, bldgComps, multiComps };
}
// Answer type from the Defects sheet (1.10.0): Result (1/0/NA/NR, the default), Number, Text or Choice.
// A Choice list may end with "Other", which lets the inspector type an answer that isn't on the list.
function answerSpec(ans, choices, units) {
  const a = norm(ans);
  const type = /^(num|number|numeric|measure|measurement|count|value)/.test(a) ? 'number' : /^(text|note|free text|type in|written)/.test(a) ? 'text'
    : /^(choice|choose|list|pick|select|option)/.test(a) || (!a && choices) ? 'choice' : 'result';
  if (type === 'result') return {};
  const out = { answer: type };
  if (type === 'choice') {
    let list = String(choices || '').split(/[,;\n|]/).map(x => x.trim()).filter(Boolean);
    if (list.some(x => /^other\b/i.test(x))) { out.other = true; list = list.filter(x => !/^other\b/i.test(x)); }
    if (!list.length) return { answer: 'text' };
    out.choices = list;
  }
  if (type === 'number' && units) out.units = String(units).trim();
  return out;
}

async function importProjectFile(file) {
  busy('Reading ' + file.name + '…');
  try {
    const buf = await file.arrayBuffer();
    // CSV: read as UTF-8 text (drop the byte-order mark) so accented and non-Latin names survive
    const wb = /\.csv$/i.test(file.name) || /csv/i.test(file.type || '')
      ? XLSX.read(new TextDecoder('utf-8').decode(buf).replace(/^\uFEFF/, ''), { type: 'string' })
      : XLSX.read(buf, { type: 'array' });
    const parsed = parseWorkbook(wb, file.name);
    parsed.dt = dtParse(wb);   // 1.19.0: destructive testing sheets, if any
    busy(null);
    const problems = [];
    if (!parsed.units.length) problems.push('No unit list found. Add a sheet with a column headed "Unit".');
    if (!parsed.defects.length) problems.push('No defect list found. Add a sheet with columns headed "Component" and "Defect".');
    if (parsed.roofBy === 'building') {
      if (!parsed.buildings.length) problems.push('Roofs are set to “By building”, but there’s no building list. Add a sheet named “Buildings” with a column headed “Building”.');
      if (parsed.defects.length && !parsed.bldgComps.length) problems.push('Roofs are set to “By building”, but no component is named Roof (or Roofs). Name the roof component “Roof”, or mark its rows “Building” in a “Recorded at” column on the Defects sheet.');
      if (parsed.bldgComps.length && parsed.bldgComps.length === parsed.components.length) problems.push('Every component is set to be recorded by building, so there would be nothing to record at units.');
      const ul = new Set(parsed.units.map(u => u.label.toLowerCase()));
      const both = parsed.buildings.filter(b => ul.has(b.label.toLowerCase())).map(b => b.label);
      if (both.length) problems.push(`These names are used for both a unit and a building: ${both.slice(0, 5).join(', ')}${both.length > 5 ? ` and ${both.length - 5} more` : ''}. Every unit and building needs its own name (for example “Bldg 62”).`);
      if (parsed.units.some(u => u.label.toLowerCase() === BLDG_DIR.toLowerCase())) problems.push(`A unit can’t be named “${BLDG_DIR}”: that’s the photo folder for buildings.`);
    }
    if (problems.length) { alertSheet('Couldn’t import that file', problems.join('\n\n') + '\n\nThe template in the menu shows the expected layout.'); return; }
    confirmImport(parsed);
  } catch (e) {
    busy(null); alertSheet('Couldn’t read that file', String(e.message || e));
  }
}

// Combine a fresh import with what's already on the phone.
// - Conditions are matched old -> new by id, then by code within the same component, then by name within the
//   same component. A match keeps the OLD id, so results, notes and photos follow a corrected name or code.
// - Items added on site are kept. Anything else no longer in the file is kept only if it has data, marked
//   orphan ("No longer in the import file"); orphans can be deleted in Edit lists.
async function mergeLists(old, parsed) {
  const units = parsed.units.map(u => ({ ...u, added: false, orphan: false }));
  const defects = parsed.defects.map(d => ({ ...d, added: false, orphan: false }));
  const components = [...parsed.components];
  let kept = 0, carried = 0;
  const orphanComps = [];
  if (old) {
    const obs = await byProject('obs', old.id);
    const photos = await byProject('photos', old.id);
    const live = obs.filter(o => o.value || o.notes || (o.ans != null && String(o.ans).trim()) || (o.photoIds || []).length);
    const usedUnits = new Set([...live.map(o => o.unit), ...photos.map(p => p.unit)]);
    const usedDefs = new Set([...live.map(o => splitCid(o.defectId).base), ...photos.flatMap(p => (p.defectIds || []).map(x => splitCid(x).base))]);   // an item's results count for its condition
    const lc = v => String(v || '').trim().toLowerCase();
    const taken = new Set(), match = new Map();
    const pass = test => { for (const od of old.defects) { if (match.has(od)) continue; const nd = defects.find(x => !taken.has(x) && test(od, x)); if (nd) { taken.add(nd); match.set(od, nd); } } };
    pass((od, x) => x.id === od.id);
    pass((od, x) => od.code && x.component === od.component && lc(x.code) === lc(od.code));
    pass((od, x) => x.component === od.component && lc(x.label) === lc(od.label));
    for (const od of old.defects) {
      const nd = match.get(od);
      if (nd) {
        if (nd.id !== od.id && !defects.some(x => x !== nd && x.id === od.id)) { nd.id = od.id; carried++; }
        continue;
      }
      if (od.added) defects.push({ ...od, orphan: false });
      else if (usedDefs.has(od.id)) { defects.push({ ...od, orphan: true }); kept++; }
      else continue;
      if (!components.includes(od.component)) components.push(od.component);
    }
    for (const u of old.units) {
      if (units.some(x => x.label === u.label)) continue;
      if (u.added) units.push({ ...u, orphan: false });
      else if (usedUnits.has(u.label)) { units.push({ ...u, orphan: true }); kept++; }
    }
    for (const c of old.addedComps || []) if (!components.includes(c)) components.push(c);
    for (const c of components) if (!parsed.components.includes(c) && !(old.addedComps || []).includes(c) && !defects.some(d => d.component === c && d.added)) orphanComps.push(c);
  }
  const addedComps = components.filter(c => !parsed.components.includes(c) && (old && ((old.addedComps || []).includes(c) || defects.some(d => d.component === c && d.added))));
  return { units, defects, components, addedComps, orphanComps, kept, carried };
}

function confirmImport(parsed) {
  const existing = parsed.number && S.projects.find(p => p.number.toLowerCase() === parsed.number.toLowerCase());
  const nSched = parsed.units.filter(u => u.sched != null).length;
  const byB = parsed.roofBy === 'building';
  const unitComps = byB ? parsed.components.filter(c => !parsed.bldgComps.includes(c)) : parsed.components;
  const wasB = existing && existing.roofBy === 'building';
  const modeNote = existing && wasB !== byB
    ? `<p class="note warn">This file changes roofs from <b>${wasB ? 'by building' : 'by unit'}</b> to <b>${byB ? 'by building' : 'by unit'}</b>. ${byB ? 'Roof results already recorded at units are kept on the phone and stay in the Observations sheet, but Roof is no longer offered at units.' : 'Buildings that already have results or photos are kept, marked “No longer in the import file”.'}</p>` : '';
  openSheet({
    title: existing ? 'Update project lists' : 'New project',
    body: `
      <div class="field"><label for="pnum">Project number</label>
        <input id="pnum" value="${esc(parsed.number)}" autocomplete="off" autocapitalize="characters" placeholder="e.g. ######.00">
        <span class="hint">Used at the start of every photo name. Format: ######.00, or ######.00-XXXX.</span>
        <span class="hint warn" id="pnum-warn" hidden>This doesn’t look like ######.## or ######.##-XXXX. You can still use it.</span></div>
      <div class="field"><label for="pname">Project name (optional)</label><input id="pname" value="${esc(parsed.name || (existing && existing.name) || '')}"></div>
      <div class="kv"><span>Units</span><span>${parsed.units.length}</span><span>On the schedule</span><span>${nSched || 'None'}</span>${byB ? `<span>Buildings</span><span>${parsed.buildings.length}</span>` : ''}<span>Roofs recorded</span><span>${byB ? 'By building' : 'By unit'}</span><span>Components</span><span>${parsed.components.length}</span><span>Defect conditions</span><span>${parsed.defects.length}</span></div>
      ${byB ? `<p class="note"><b>At units:</b> ${esc(unitComps.join(', '))}<br><b>At buildings:</b> ${esc(parsed.bldgComps.join(', '))}</p>` : `<p class="note">${esc(parsed.components.join(', '))}</p>`}
      ${parsed.ignoredBuildings ? `<p class="note">The file has a list of ${parsed.ignoredBuildings} buildings, but roofs are set to “By unit”, so the buildings aren’t used. To record roofs by building, set <b>Roofs</b> to <b>By building</b> on the Project sheet.</p>` : ''}
      ${modeNote}
      ${dtImportNote(parsed)}
      ${existing ? '<p class="note">A project with this number is already on this phone. Its lists will be updated from this file. Units, components and defects you added on site are kept, and so is anything that already has results or photos.</p>' : ''}
      ${existing && existing.schedEdited ? `<label class="check"><input type="checkbox" id="keep-sched" checked> Keep the schedule as changed on this phone (${esc(fmtTime(existing.schedEdited))})<span class="hint">Untick to use this file’s schedule instead.</span></label>` : ''}`,
    foot: `<button class="btn ghost" data-close>Cancel</button><button class="btn" id="do-import">${existing ? 'Update lists' : 'Create project'}</button>`,
    mount(el, close) {
      const go = $('#do-import', el);
      const pw = () => { const v = $('#pnum', el).value.trim(); $('#pnum-warn', el).hidden = !v || PROJ_RE.test(v); };
      $('#pnum', el).addEventListener('input', pw); pw();
      go.onclick = async () => {
        if (go.disabled) return;
        const number = $('#pnum', el).value.trim();
        if (!number) { $('#pnum', el).focus(); toast('Enter a project number'); return; }
        go.disabled = true;                                    // a second tap can't create a second project
        try {
        // check what's actually saved right now (not just what's in memory)
        const target = (await getAll('projects')).find(p => projNumKey(p.number) === projNumKey(number));
        const p = target || { id: uid(), createdAt: Date.now(), state: {} };
        const m = await mergeLists(target, { ...parsed, units: [...parsed.units, ...parsed.buildings] });
        // 1.16.0: keep the schedule changed on site, if asked. Units new in the file that the file schedules go after it.
        const ks = $('#keep-sched', el), keepSched = !!(target && target.schedEdited && ks && ks.checked);
        if (keepSched) {
          for (const B of [false, true]) {
            const olds = new Map(target.units.filter(u => isBldg(u) === B).map(u => [u.label, u]));
            const mine = m.units.filter(u => isBldg(u) === B);
            let hi = Math.max(0, ...mine.map(u => olds.get(u.label)).filter(o => o && o.sched != null).map(o => o.sched));
            const fresh = mine.filter(u => !olds.has(u.label) && u.sched != null).sort((a, b) => a.sched - b.sched);
            for (const u of mine) { const o = olds.get(u.label); if (o) { u.sched = o.sched; u.schedLabel = o.schedLabel; } }
            for (const u of fresh) { u.sched = ++hi; if (/^\d+$/.test(u.schedLabel || '')) u.schedLabel = String(hi); }
          }
        }
        // building components: from the file, plus components added on site at a building
        const oldB = (target && target.bldgComps) || [];
        const keepB = m.units.some(isBldg);
        const bldgComps = byB ? [...new Set([...parsed.bldgComps, ...oldB.filter(c => m.addedComps.includes(c))])].filter(c => m.components.includes(c))
          : keepB ? oldB.filter(c => m.components.includes(c)) : [];
        if (!keepSched) delete p.schedEdited;
        Object.assign(p, { number, name: $('#pname', el).value.trim(), units: m.units, components: m.components, defects: m.defects, addedComps: m.addedComps, orphanComps: m.orphanComps, roofBy: parsed.roofBy, bldgComps,
          multiComps: [...new Set([...(parsed.multiComps || []), ...((target && target.multiComps) || []).filter(c => m.addedComps.includes(c))])].filter(c => m.components.includes(c)),
          inst: (target && target.inst) || p.inst || {} });
        await put('projects', { ...p, updatedAt: Date.now() });
        if (parsed.dt) await dtImport(p.id, parsed.dt);   // 1.19.0: the destructive testing plan, kept apart from the VI lists
        if (parsed.dtDemo) await dtSeedDemo(p.id, parsed.dtDemo.open);
        S.projects = (await getAll('projects')).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        await activate(S.projects.find(x => x.id === p.id));
        close(); render();
        toast(target ? ['Lists updated', m.carried ? `${m.carried} renamed condition${m.carried > 1 ? 's' : ''} kept ${m.carried > 1 ? 'their' : 'its'} results` : '', m.kept ? `${m.kept} item${m.kept > 1 ? 's' : ''} no longer in the file kept (they have data)` : ''].filter(Boolean).join(' · ') : 'Project created');
        if (!S.project.state.unit && !dtIsOn()) pickUnit();   // (not over the destructive testing screens)
        } catch (err) { go.disabled = false; alertSheet('Couldn’t save the project', String(err && err.message || err)); }
      };
    }
  });
}

/* ================= Location + photo metadata (1.13.0) =================
   Every photo gets its details written into the JPEG file itself (EXIF), so they travel with the photo wherever it's
   copied: where it was taken (GPS latitude, longitude, altitude, accuracy), when (date, time, time zone), the device,
   and what it shows (project, unit or building, component, inspector, photo name).
   - Location comes from the iPhone's Location Services while the app is taking photos. iOS removes location from
     photos handed to web apps, so the app adds its own reading, taken at the moment of the shot.
   - A photo that already has its own details (the iPhone camera, or ＋ Library) keeps them; the app only adds what's
     missing, plus its own description. A photo that had to be re-saved (Settings → Photo size) keeps its original details.
   - Videos can't carry these details here; their location is in the Photo Log. */
const GEO = { watch: null, fix: null, err: '', stopT: null, waiters: [], told: false };
const GEO_FRESH_MS = 120000;   // a reading counts for a photo taken within 2 minutes of it
function geoStart() {
  if (!navigator.geolocation) { GEO.err = 'unsupported'; return; }
  clearTimeout(GEO.stopT);
  if (GEO.watch != null) return;
  try {
    GEO.watch = navigator.geolocation.watchPosition(onGeo, onGeoErr, { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 });
  } catch (e) { GEO.err = 'unavailable'; }
}
function geoStopSoon(ms = 120000) {
  clearTimeout(GEO.stopT);
  GEO.stopT = setTimeout(() => { if (GEO.watch != null) { try { navigator.geolocation.clearWatch(GEO.watch); } catch (_) {} GEO.watch = null; } }, ms);
}
function onGeo(pos) {
  const c = pos.coords;
  GEO.fix = { lat: c.latitude, lon: c.longitude, alt: c.altitude, acc: c.accuracy, altAcc: c.altitudeAccuracy, t: pos.timestamp || Date.now() };
  GEO.err = '';
  GEO.waiters.splice(0).forEach(f => f());
  if (CAM.el) camUpdate();
}
function onGeoErr(e) {
  GEO.err = e && e.code === 1 ? 'denied' : 'unavailable';
  if (GEO.err === 'denied') {
    GEO.waiters.splice(0).forEach(f => f());
    if (GEO.watch != null) { try { navigator.geolocation.clearWatch(GEO.watch); } catch (_) {} GEO.watch = null; }
    if (!GEO.told) { GEO.told = true; toast('Location is off — photos won’t record where they were taken (see Settings)'); }
  }
  if (CAM.el) camUpdate();
}
const geoFreshFor = t => GEO.fix && Math.abs(GEO.fix.t - t) < GEO_FRESH_MS ? GEO.fix : null;
// The location for a photo taken at time t: the latest reading if it's recent, otherwise wait up to waitMs for one.
async function geoFor(t, waitMs) {
  const f = geoFreshFor(t); if (f) return f;
  if (GEO.err === 'denied' || GEO.err === 'unsupported' || !waitMs) return null;
  if (Date.now() - (GEO.missAt || 0) < 60000) return null;   // no reading came last time (indoors?): don't hold up photos again for a minute
  geoStart();
  await Promise.race([new Promise(r => GEO.waiters.push(r)), sleep(waitMs)]);
  const got = geoFreshFor(t); if (!got) GEO.missAt = Date.now();
  return got;
}
function geoStatusHTML() {
  if (GEO.err === 'denied') return '<span class="geo off">Location off</span>';
  const f = GEO.fix && Date.now() - GEO.fix.t < 30000 ? GEO.fix : null;
  return f ? `<span class="geo on">GPS ±${Math.max(1, Math.round(f.acc))} m</span>` : '<span class="geo wait">Finding location…</span>';
}
const iosVersion = () => { const m = /OS (\d+)[_.](\d+)(?:[_.](\d+))? like Mac OS X/.exec(navigator.userAgent || ''); return m ? m.slice(1).filter(Boolean).join('.') : ''; };
const asciiOnly = t => String(t || '').normalize('NFKD').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/×/g, 'x').replace(/[^\x20-\x7E]/g, '');

/* ---------- a small EXIF (TIFF) reader and writer: keeps every existing entry exactly as it was ---------- */
const TSIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };
const PTR = { exif: 34665, gps: 34853, interop: 40965 };
function exifRead(u8) {
  if (u8.length < 8) return null;
  const le = u8[0] === 0x49, dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const g16 = o => dv.getUint16(o, le), g32 = o => dv.getUint32(o, le);
  const readIFD = off => {
    const m = new Map(); if (!off || off + 2 > u8.length) return m;
    const n = g16(off);
    for (let i = 0; i < n; i++) {
      const e = off + 2 + i * 12; if (e + 12 > u8.length) break;
      const tag = g16(e), type = g16(e + 2), count = g32(e + 4), sz = TSIZE[type] * count;
      if (!TSIZE[type] || sz > 1e6) continue;
      const vo = sz <= 4 ? e + 8 : g32(e + 8); if (vo + sz > u8.length) continue;
      m.set(tag, { type, count, bytes: u8.slice(vo, vo + sz) });
    }
    return m;
  };
  const ptr = (m, tag) => { const x = m.get(tag); if (!x) return 0; m.delete(tag); return new DataView(x.bytes.buffer).getUint32(0, le); };
  const ifd0 = readIFD(g32(4));
  const exif = readIFD(ptr(ifd0, PTR.exif)), gps = readIFD(ptr(ifd0, PTR.gps)), interop = readIFD(ptr(exif, PTR.interop));
  return { le, ifd0, exif, gps, interop };
}
function exifWrite(x) {
  const { le } = x, order = ['ifd0', 'exif', 'gps', 'interop'];
  const enc32 = v => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v, le); return b; };
  for (const k of order) x[k].delete(PTR[k] || -1);
  const used = order.filter(k => k === 'ifd0' || x[k].size);
  const has = k => used.includes(k);
  // pointer entries first get a placeholder, so every block's size is known before the offsets are worked out
  if (has('exif')) x.ifd0.set(PTR.exif, { type: 4, count: 1, bytes: enc32(0) });
  if (has('gps')) x.ifd0.set(PTR.gps, { type: 4, count: 1, bytes: enc32(0) });
  if (has('interop')) x.exif.set(PTR.interop, { type: 4, count: 1, bytes: enc32(0) });
  const sizeOf = m => { let d = 0; for (const e of m.values()) if (e.bytes.length > 4) d += e.bytes.length + (e.bytes.length & 1); return 2 + m.size * 12 + 4 + d; };
  const off = {}; let at = 8;
  for (const k of used) { off[k] = at; at += sizeOf(x[k]); }
  if (has('exif')) x.ifd0.get(PTR.exif).bytes = enc32(off.exif);
  if (has('gps')) x.ifd0.get(PTR.gps).bytes = enc32(off.gps);
  if (has('interop')) x.exif.get(PTR.interop).bytes = enc32(off.interop);
  const out = new Uint8Array(at), dv = new DataView(out.buffer);
  out[0] = out[1] = le ? 0x49 : 0x4D; dv.setUint16(2, 42, le); dv.setUint32(4, 8, le);
  for (const k of used) {
    const m = x[k], base = off[k], tags = [...m.keys()].sort((a, b) => a - b);
    let data = base + 2 + tags.length * 12 + 4;
    dv.setUint16(base, tags.length, le);
    tags.forEach((tag, i) => {
      const e = m.get(tag), p = base + 2 + i * 12;
      dv.setUint16(p, tag, le); dv.setUint16(p + 2, e.type, le); dv.setUint32(p + 4, e.count, le);
      if (e.bytes.length <= 4) out.set(e.bytes, p + 8);
      else { dv.setUint32(p + 8, data, le); out.set(e.bytes, data); data += e.bytes.length + (e.bytes.length & 1); }
    });
    dv.setUint32(base + 2 + tags.length * 12, 0, le);   // no further IFDs (the embedded thumbnail, if any, is dropped)
  }
  return out;
}
// value encoders, in the file's byte order
function exifVal(le) {
  const num = (type, size, set) => arr => { const b = new Uint8Array(arr.length * size), dv = new DataView(b.buffer); arr.forEach((v, i) => set(dv, i * size, v)); return { type, count: arr.length, bytes: b }; };
  return {
    ascii: t => { const a = asciiOnly(t), b = new Uint8Array(a.length + 1); for (let i = 0; i < a.length; i++) b[i] = a.charCodeAt(i); return { type: 2, count: b.length, bytes: b }; },
    byte: num(1, 1, (dv, o, v) => dv.setUint8(o, v)),
    short: num(3, 2, (dv, o, v) => dv.setUint16(o, v, le)),
    long: num(4, 4, (dv, o, v) => dv.setUint32(o, v, le)),
    rat: num(5, 8, (dv, o, v) => { dv.setUint32(o, v[0], le); dv.setUint32(o + 4, v[1], le); }),
    undef: bytes => ({ type: 7, count: bytes.length, bytes: Uint8Array.from(bytes) }),
  };
}
const exifStr = e => e ? new TextDecoder().decode(e.bytes).replace(/\0+$/, '').trim() : '';
const exifTime = t => { const d = new Date(t); return `${d.getFullYear()}:${pad(d.getMonth() + 1, 2)}:${pad(d.getDate(), 2)} ${pad(d.getHours(), 2)}:${pad(d.getMinutes(), 2)}:${pad(d.getSeconds(), 2)}`; };
const exifOffset = t => { const m = -new Date(t).getTimezoneOffset(), a = Math.abs(m); return (m < 0 ? '-' : '+') + pad(Math.floor(a / 60), 2) + ':' + pad(a % 60, 2); };
// "2026:11:10 14:03:22" (+ "-08:00") → ms
function exifWhen(dt, offs) {
  const m = /^(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)/.exec(dt || ''); if (!m) return null;
  if (/^[+-]\d\d:\d\d$/.test(offs || '')) { const t = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${offs}`); return isNaN(t) ? null : t; }
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
}
const dms = v => { v = Math.abs(v); const d = Math.floor(v), mf = (v - d) * 60, m = Math.floor(mf), sec = Math.round((mf - m) * 60 * 10000); return [[d, 1], [m, 1], [sec, 10000]]; };
const ratOf = v => [Math.round(v * 1000), 1000];
// Find the JPEG's EXIF block and picture size. Reads only the start of the file.
async function jpegHead(blob) {
  const u8 = new Uint8Array(await blob.slice(0, 256 * 1024).arrayBuffer());
  if (u8[0] !== 0xFF || u8[1] !== 0xD8) return null;
  const r = { exif: null, cut: [2, 2], w: 0, h: 0 };
  for (let pos = 2; pos + 4 < u8.length;) {
    if (u8[pos] !== 0xFF) break;
    const mk = u8[pos + 1]; if (mk === 0xFF) { pos++; continue; }
    if (mk === 0xD8 || (mk >= 0xD0 && mk <= 0xD7) || mk === 0x01) { pos += 2; continue; }
    const len = (u8[pos + 2] << 8) | u8[pos + 3];
    if (mk === 0xE1 && !r.exif && u8[pos + 4] === 0x45 && u8[pos + 5] === 0x78 && u8[pos + 6] === 0x69 && u8[pos + 7] === 0x66 && u8[pos + 8] === 0 && u8[pos + 9] === 0) {
      r.exif = exifRead(u8.slice(pos + 10, pos + 2 + len)); r.cut = [pos, pos + 2 + len];
    }
    if ((mk >= 0xC0 && mk <= 0xC3) || (mk >= 0xC5 && mk <= 0xC7) || (mk >= 0xC9 && mk <= 0xCB) || (mk >= 0xCD && mk <= 0xCF)) {
      r.h = (u8[pos + 5] << 8) | u8[pos + 6]; r.w = (u8[pos + 7] << 8) | u8[pos + 8]; break;
    }
    if (mk === 0xDA) break;
    pos += 2 + len;
  }
  return r;
}
// 1.16.1: the EXIF details of a HEIC/HEIF photo (iPhone "High Efficiency"), so a photo that has to be converted to JPEG
// keeps everything the iPhone recorded. HEIC keeps them as an "Exif" item, found through the meta box's item list.
async function heicExif(blob) {
  const head = new Uint8Array(await blob.slice(0, Math.min(blob.size, 512 * 1024)).arrayBuffer());
  const dv = new DataView(head.buffer), type = o => String.fromCharCode(head[o], head[o + 1], head[o + 2], head[o + 3]);
  if (head.length < 16 || type(4) !== 'ftyp') return null;
  const boxes = (from, to, cb) => { for (let o = from; o + 8 <= to;) { let len = dv.getUint32(o), hl = 8; if (len === 1) { len = Number(dv.getBigUint64(o + 8)); hl = 16; } else if (len === 0) len = to - o; if (len < hl || o + len > head.length) break; cb(type(o + 4), o + hl, o + len); o += len; } };
  let meta = null; boxes(0, head.length, (t, a, b) => { if (t === 'meta' && !meta) meta = [a + 4, b]; });   // meta is a full box: skip version + flags
  if (!meta) return null;
  let exifId = null, loc = null;
  boxes(meta[0], meta[1], (t, a, b) => {
    if (t === 'iinf') {
      const v = head[a], start = a + 4 + (v === 0 ? 2 : 4);
      boxes(start, b, (t2, c) => { if (t2 !== 'infe') return; const iv = head[c]; if (iv < 2) return; const id = iv === 3 ? dv.getUint32(c + 4) : dv.getUint16(c + 4), at = c + 4 + (iv === 3 ? 4 : 2) + 2; if (type(at) === 'Exif') exifId = id; });
    }
    if (t === 'iloc') loc = [a, b];
  });
  if (exifId == null || !loc) return null;
  let o = loc[0]; const v = head[o]; o += 4;
  const offS = head[o] >> 4, lenS = head[o] & 15, baseS = head[o + 1] >> 4, idxS = v >= 1 ? head[o + 1] & 15 : 0; o += 2;
  const rd = n => { let x = 0; for (let k = 0; k < n; k++) x = x * 256 + head[o + k]; o += n; return x; };
  const count = v < 2 ? rd(2) : rd(4);
  for (let i = 0; i < count; i++) {
    const id = v < 2 ? rd(2) : rd(4); if (v >= 1) rd(2); rd(2);
    const base = rd(baseS), n = rd(2); let off = null, len = 0;
    for (let e = 0; e < n; e++) { rd(idxS); const eo = rd(offS), el = rd(lenS); if (e === 0) { off = base + eo; len = el; } }
    if (id !== exifId || off == null) continue;
    const item = new Uint8Array(await blob.slice(off, off + (len || 65536)).arrayBuffer());
    const skip = new DataView(item.buffer).getUint32(0);   // where the TIFF header starts, after "Exif\0\0"
    return exifRead(item.slice(4 + skip));
  }
  return null;
}
// A picture's own EXIF details: JPEG, or HEIC. Null when it has none.
async function srcExif(blob) {
  try { const h = await jpegHead(blob); if (h) return h.exif; } catch (_) {}
  try { return await heicExif(blob); } catch (_) { return null; }
}
// A rational GPS value (degrees, minutes, seconds) → decimal
function exifRats(e, le) { if (!e || e.type !== 5) return null; const dv = new DataView(e.bytes.buffer, e.bytes.byteOffset), out = []; for (let i = 0; i < e.count; i++) { const d = dv.getUint32(i * 8 + 4, le); out.push(d ? dv.getUint32(i * 8, le) / d : 0); } return out; }
function exifGeo(x) {
  const g = x && x.gps; if (!g || !g.has(2) || !g.has(4)) return null;
  const lat = exifRats(g.get(2), x.le), lon = exifRats(g.get(4), x.le); if (!lat || !lon) return null;
  const dec = a => a[0] + (a[1] || 0) / 60 + (a[2] || 0) / 3600;
  const geo = { lat: dec(lat) * (/S/i.test(exifStr(g.get(1))) ? -1 : 1), lon: dec(lon) * (/W/i.test(exifStr(g.get(3))) ? -1 : 1), alt: null, acc: null, t: null, own: true };
  const al = exifRats(g.get(6), x.le); if (al) geo.alt = al[0] * (g.get(5) && g.get(5).bytes[0] === 1 ? -1 : 1);
  const ac = exifRats(g.get(31), x.le); if (ac) geo.acc = ac[0];
  return isFinite(geo.lat) && isFinite(geo.lon) && (geo.lat || geo.lon) ? geo : null;
}
// Read a picture's own details (for ＋ Library photos): when it was really taken, where (1.16.1: the photo's own
// location, used for the Photo Log), and the device.
async function photoFacts(f) {
  try {
    const x = await srcExif(f); if (!x) return {};
    const geo = exifGeo(x);
    return { shotAt: exifWhen(exifStr(x.exif.get(36867)), exifStr(x.exif.get(36881))), hasGPS: !!geo, geo, model: exifStr(x.ifd0.get(272)) || undefined };
  } catch (_) { return {}; }
}
/* Write the details into the JPEG `out`. `src` is the file the photo came from (the same blob when it wasn't re-saved);
   its details are kept, and the app's are added. info: { takenAt, geo, upright, lens, zoom, desc, artist } */
async function stampPhoto(out, src, info) {
  const ho = await jpegHead(out); if (!ho) return { blob: out };
  const hs = src && src !== out ? await jpegHead(src).catch(() => null) : ho;
  let sx = hs && hs.exif;
  if (!sx && src && src !== out && !hs) sx = await heicExif(src).catch(() => null);   // 1.16.1: a HEIC photo converted to JPEG keeps its details
  const x = sx || { le: false, ifd0: new Map(), exif: new Map(), gps: new Map(), interop: new Map() };
  const V = exifVal(x.le), set = (m, tag, v) => m.set(tag, v), miss = (m, tag, v) => { if (!m.has(tag)) m.set(tag, v); };
  const t = info.takenAt;
  // device
  miss(x.ifd0, 271, V.ascii('Apple'));
  miss(x.ifd0, 272, V.ascii(S.settings.deviceModel || 'iPhone'));
  // 1.16.1: a library photo keeps every detail it already has; the app only fills in what's missing
  const put = info.keep ? miss : set;
  put(x.ifd0, 305, V.ascii(`Site Defects ${APP_VERSION}${iosVersion() ? ' (iOS ' + iosVersion() + ')' : ''}`));
  // what it shows and who took it
  if (info.desc) put(x.ifd0, 270, V.ascii(info.desc));
  if (info.artist) put(x.ifd0, 315, V.ascii(info.artist));
  // when
  miss(x.ifd0, 306, V.ascii(exifTime(t)));
  if (!x.exif.has(36867)) {   // the photo has no time of its own: the app's (with its time zone and milliseconds)
    set(x.exif, 36867, V.ascii(exifTime(t))); miss(x.exif, 36868, V.ascii(exifTime(t)));
    set(x.exif, 36880, V.ascii(exifOffset(t))); set(x.exif, 36881, V.ascii(exifOffset(t))); set(x.exif, 36882, V.ascii(exifOffset(t)));
    set(x.exif, 37521, V.ascii(pad(new Date(t).getMilliseconds(), 3))); set(x.exif, 37522, V.ascii(pad(new Date(t).getMilliseconds(), 3)));
  }
  miss(x.exif, 36864, V.undef([0x30, 0x32, 0x33, 0x32]));   // EXIF 2.32
  miss(x.exif, 40961, V.short([1]));                          // sRGB
  // the picture as it is now
  if (info.upright) set(x.ifd0, 274, V.short([1]));          // re-saved photos are already turned the right way up
  if (ho.w && ho.h) { set(x.exif, 40962, V.long([ho.w])); set(x.exif, 40963, V.long([ho.h])); }
  if (info.lens) { miss(x.exif, 42035, V.ascii('Apple')); miss(x.exif, 42036, V.ascii(info.lens + (info.zoom ? ' at ' + fmtZoom(info.zoom).replace('×', 'x') + ' zoom' : ''))); }
  // where
  const g = info.geo;
  if (g && !(x.gps.has(2) && x.gps.has(4))) {
    const d = new Date(g.t);
    x.gps = new Map();
    set(x.gps, 0, V.byte([2, 3, 0, 0]));
    set(x.gps, 1, V.ascii(g.lat < 0 ? 'S' : 'N')); set(x.gps, 2, V.rat(dms(g.lat)));
    set(x.gps, 3, V.ascii(g.lon < 0 ? 'W' : 'E')); set(x.gps, 4, V.rat(dms(g.lon)));
    if (g.alt != null && isFinite(g.alt)) { set(x.gps, 5, V.byte([g.alt < 0 ? 1 : 0])); set(x.gps, 6, V.rat([ratOf(Math.abs(g.alt))])); }
    set(x.gps, 7, V.rat([[d.getUTCHours(), 1], [d.getUTCMinutes(), 1], [d.getUTCSeconds() * 1000 + d.getUTCMilliseconds(), 1000]]));
    set(x.gps, 18, V.ascii('WGS-84'));
    set(x.gps, 29, V.ascii(`${d.getUTCFullYear()}:${pad(d.getUTCMonth() + 1, 2)}:${pad(d.getUTCDate(), 2)}`));
    if (g.acc != null && isFinite(g.acc)) set(x.gps, 31, V.rat([ratOf(g.acc)]));
  }
  let tiff = exifWrite(x);
  if (tiff.length > 65000) { x.exif.delete(37500); tiff = exifWrite(x); }   // too big for one block: drop the camera's private notes
  if (tiff.length > 65000) return { blob: out };
  const app1 = new Uint8Array(10 + tiff.length);
  app1.set([0xFF, 0xE1, ((tiff.length + 8) >> 8) & 255, (tiff.length + 8) & 255, 0x45, 0x78, 0x69, 0x66, 0, 0]); app1.set(tiff, 10);
  const [c0, c1] = ho.cut;
  const blob = new Blob([out.slice(0, 2), app1, out.slice(2, c0), out.slice(c1)], { type: 'image/jpeg' });
  return { blob, model: exifStr(x.ifd0.get(272)), shotAt: exifWhen(exifStr(x.exif.get(36867)), exifStr(x.exif.get(36881))) };
}
function photoDesc(unit, component, initials) {
  const p = S.project, it = curItem();
  return [p.number + (p.name ? ' ' + p.name : ''), kindWord(unit) + ' ' + unit, component + (it && component === ctx().component ? ' - ' + itemLabel(unit, component, it) : ''), 'Inspector ' + initials].join(' | ');
}

/* ================= Photos ================= */
function loadImg(blob) {
  return new Promise((res, rej) => {
    const u = URL.createObjectURL(blob); const i = new Image();
    i.onload = () => { res(i); setTimeout(() => URL.revokeObjectURL(u), 0); };
    i.onerror = () => { URL.revokeObjectURL(u); rej(new Error('Image could not be read')); };
    i.src = u;
  });
}
// 1.10.7: iPhone Safari limits one canvas to about 16.7 million pixels and all canvases together to a few hundred MB,
// and doesn't free a canvas until it's garbage-collected. A 24 MP iPhone 17 Pro photo was over the first limit, and a
// few hundred photos in a row ran out of the second, so drawing silently produced nothing. Now: the canvas is kept
// under 16 MP, released straight after use, and a photo that still can't be drawn is reported, never stored empty.
const CANVAS_MAX_PX = 16e6;
function canvasBlob(img, maxSide, q) {
  const w = img.naturalWidth, h = img.naturalHeight;
  if (!w || !h) return Promise.reject(new Error('Image could not be read'));
  const s = Math.min(1, maxSide / Math.max(w, h), Math.sqrt(CANVAS_MAX_PX / (w * h)));
  const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w * s)); c.height = Math.max(1, Math.round(h * s));
  const g = c.getContext('2d');
  if (!g) { c.width = c.height = 0; return Promise.reject(new Error('Out of memory for photos — close other apps and try fewer at once')); }
  g.drawImage(img, 0, 0, c.width, c.height);
  return new Promise((res, rej) => c.toBlob(b => {
    c.width = c.height = 0;   // give the canvas memory back now
    if (b && b.size) res(b); else rej(new Error('Out of memory for photos — close other apps and try fewer at once'));
  }, 'image/jpeg', q));
}
// Daily photo numbers are counted per PROJECT NUMBER + initials + day (not per stored project), so deleting and
// re-creating a project, or two projects with the same number, can never reuse a photo name. Counters are never deleted.
const projNumKey = n => String(n || '').trim().toLowerCase();
async function nextSeq(initials, dk) {
  const k = 'seqn|' + projNumKey(S.project.number) + '|' + initials + '|' + dk;
  let base = null;
  if (!(await get('meta', k))) {
    // first photo of the day under this counter: carry on from anything already used (older counter, existing photos)
    const old = await get('meta', 'seq|' + S.project.id + '|' + initials + '|' + dk);
    let hi = old ? old.n : 0;
    for (const p of S.projects.filter(x => projNumKey(x.number) === projNumKey(S.project.number)))
      for (const ph of await byProject('photos', p.id)) if (ph.initials === initials && nameDayOf(ph) === dk && ph.seq > hi) hi = ph.seq;
    base = hi;
  }
  const d = await db(); const t = d.transaction('meta', 'readwrite'); const st = t.objectStore('meta');
  const cur = await reqP(st.get(k)); const n = (cur ? cur.n : (base || 0)) + 1; st.put({ k, n }); await txDone(t);
  return n;
}
let persistAsked = false;
async function addPhotos(files, linkDefectId, opts = {}) {
  const { unit, component } = opts.other ? { unit: '', component: '' } : opts.dt ? { unit: opts.dt.unit, component: opts.dt.comp } : ctx();
  if (opts.other || opts.dt) linkDefectId = null;
  const initials = S.settings.initials;
  const added = [], failed = [];
  const list = [...files];
  let geoWait = [...files].some(f => f._takenAt) ? 1500 : 4000;   // wait for a location reading at most once per batch (briefly in the built-in camera)
  for (let i = 0; i < list.length; i++) {
    const f = list[i];
    if (list.length > 1 && !opts.quiet) busy(`Saving photo ${i + 1} of ${list.length}…`);
    try {
      const vid = isVideoFile(f);
      const ext = vid ? videoExt(f) : 'jpg';
      let full = f, thumb, reSaved = false;
      if (vid) {
        if (list.length === 1 && !opts.quiet) busy('Saving video…');
        thumb = await videoThumb(f); // videos are kept exactly as recorded
      } else if (f._thumb) {
        thumb = f._thumb;   // 1.12.0: built-in camera — already sized and thumbnailed when it was taken, so no second decode here
      } else {
        const img = await loadImg(f);
        const isJpeg = /^image\/jpe?g$/i.test(f.type || '') || (!f.type && /\.jpe?g$/i.test(f.name || ''));
        if (S.settings.photoMax && Math.max(img.naturalWidth, img.naturalHeight) > S.settings.photoMax) { full = await canvasBlob(img, S.settings.photoMax, 0.88); reSaved = true; }
        else if (!isJpeg) { full = await canvasBlob(img, 1e9, 0.92); reSaved = true; }   // PNG / HEIC etc.: a real JPEG at full size, matching the .jpg name
        thumb = await canvasBlob(img, 480, 0.72);   // 1.10.6: 480 px (was 320) so Large thumbnails stay sharp
        img.removeAttribute('src');   // 1.10.7: drop the decoded picture now rather than whenever Safari gets round to it
      }
      const takenAt = f._takenAt || Date.now();   // 1.13.0: built-in camera photos keep the moment the shutter was pressed
      // 1.13.0: where it was taken. ＋ Library photos only get today's location if they were taken in the last 10 minutes
      // (otherwise they may have been taken somewhere else); a photo that already has its own location keeps it.
      let geo = f._geo || null, facts = {};
      if (opts.library) facts = f._facts || (vid ? await videoFacts(f) : await photoFacts(f));
      if (!geo && facts.geo) geo = facts.geo;   // 1.16.1: the photo's (or video's) own location comes first
      const fresh = !opts.library || (facts.shotAt && Math.abs(Date.now() - facts.shotAt) < 10 * 60000);
      // (a library photo from the last 10 minutes gets the current location: the inspector is still on site)
      if (!geo && fresh && !facts.hasGPS) { geo = await geoFor(opts.library ? Date.now() : takenAt, geoWait); if (!geo) geoWait = 0; }
      if (!vid) {
        try {
          const st = await stampPhoto(full, reSaved ? f : full, { takenAt: facts.shotAt || takenAt, geo, upright: reSaved || !!f._thumb, lens: f._lens, zoom: f._zoom, desc: opts.other ? `${S.project.number}${S.project.name ? ' ' + S.project.name : ''} | Other photo (not for a unit) | Inspector ${initials}` : opts.dt ? opts.dt.desc : photoDesc(unit, component, initials), artist: initials, keep: !!opts.library });
          full = st.blob; if (st.model) facts.model = st.model; if (st.shotAt) facts.shotAt = st.shotAt;
        } catch (e) { /* the photo is kept without the extra details rather than lost */ }
        // 1.13.1: store the photo as one plain block of bytes. A photo pieced together from parts of other files (the
        // camera's file plus the new details) is stored by iPhone Safari as references to those files, which can change.
        full = new Blob([await full.arrayBuffer()], { type: 'image/jpeg' });
      }
      const nameT = f._nameAt || takenAt;   // 1.16.0: a library photo can be named by the day it was taken, or a day typed in
      const dk = dateKey(nameT);
      const seq = await nextSeq(initials, dk);
      const name = `${safeName(S.project.number)} ${isoDay(nameT)} ${safeName(initials)} ${pad(seq, 4)}.${ext}`;   // ######.00 2026-10-29 JJM 0001.jpg
      // Original name: the camera/library file name when there is a real one, otherwise a camera-style IMG_ name.
      let orig = String(f.name || '').trim();
      if (!orig || /^(image|photo|img|capture|video|trim\.[\w-]+)(\s*\(\d+\))?\.\w+$/i.test(orig)) orig = genericOrigName(takenAt, ext);
      orig = vid ? safeName(orig.replace(/\.\w+$/, '') + '.' + ext) : safeName(orig.replace(/\.(heic|heif|png|jpeg)$/i, '.jpg'));
      if (!new RegExp('\\.' + ext + '$', 'i').test(orig)) orig += '.' + ext;
      const taken = new Set(S.photos.map(origNameOf));
      if (taken.has(orig)) { const base = orig.replace(/\.\w+$/, ''); let k = 2; while (taken.has(`${base}_${k}.${ext}`)) k++; orig = `${base}_${k}.${ext}`; }
      const meta = { id: uid(), projectId: S.project.id, kind: vid ? 'video' : 'photo', ext, name, origName: orig, unit, component, takenAt, initials, seq, size: full.size, defectIds: linkDefectId ? [linkDefectId] : [], exp: { r: null, o: null } };
      if (geo) { meta.geo = { lat: geo.lat, lon: geo.lon, alt: geo.alt, acc: geo.acc, t: geo.t }; if (geo.own) meta.geo.own = 1; }
      if (dk !== dateKey(takenAt)) meta.nameDay = dk;
      if (opts.other) meta.other = 1;
      if (opts.dt) meta.dt = { ...opts.dt.tag };   // 1.19.0: a destructive testing photo
      if (facts.shotAt && Math.abs(facts.shotAt - takenAt) > 60000) meta.shotAt = facts.shotAt;   // a library photo taken earlier
      meta.device = facts.model || S.settings.deviceModel || 'iPhone';
      // checksum for the ZIP: 1.13.1 works it out from the stored copy, in the background (crcIdle) or at export.
      const d = await db(); const t = d.transaction(['photos', 'blobs', 'thumbs'], 'readwrite');
      t.objectStore('photos').put(meta); t.objectStore('blobs').put(full, meta.id); t.objectStore('thumbs').put(thumb, meta.id);
      await txDone(t);
      S.photos.push(meta); added.push(meta);
      if (linkDefectId) await linkPhoto(meta, linkDefectId, null, true);
    } catch (e) { failed.push({ file: f, err: e }); }
    if (list.length > 1) await new Promise(r => setTimeout(r, 0));   // 1.10.7: let the phone catch its breath between photos
  }
  if (!opts.quiet) busy(null);
  if (failed.length) rescueFiles(failed);
  if (!persistAsked && navigator.storage && navigator.storage.persist) { persistAsked = true; navigator.storage.persist().catch(() => {}); }
  if (!CAM.el && !opts.quiet) { geoStopSoon(); setTimeout(crcIdle, 3000); }
  if (!opts.quiet) checkStorage();
  return added;
}
// A photo or video that couldn't be stored (usually: storage full) is not thrown away —
// it's kept in memory and offered to the share sheet so it can be saved to Files.
function rescueFiles(failed) {
  const full = failed.some(x => x.err && /quota|space|storage/i.test((x.err.name || '') + ' ' + (x.err.message || '')));
  const files = failed.map(x => x.file);
  const n = files.length, what = n === 1 ? 'this photo' : `these ${n} photos`;
  openSheet({
    title: full ? 'Phone storage is full' : 'Couldn’t save ' + (n === 1 ? 'the photo' : n + ' photos'),
    modal: true,
    body: `<p>${full ? 'There isn’t enough space to keep' : 'The app couldn’t store'} ${what} (${esc(failed[0].err && (failed[0].err.message || failed[0].err.name) || 'unknown error')}).</p>
      <p class="note">Save ${what} to Files now so ${n === 1 ? 'it isn’t' : 'they aren’t'} lost, then free up space: export, then Settings → Free up space.</p>`,
    foot: `<button class="btn ghost" id="r-skip">Discard</button><button class="btn" id="r-save">Save ${n === 1 ? 'photo' : n + ' photos'} to Files</button>`,
    mount(el, close) {
      $('#r-save', el).onclick = async () => {
        try {
          if (navigator.canShare && navigator.canShare({ files })) await navigator.share({ files, title: 'Site Defects photos' });
          else files.forEach(f => { const u = URL.createObjectURL(f); const a = document.createElement('a'); a.href = u; a.download = f.name || 'photo.jpg'; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 60000); });
          close(); toast('Saved outside the app — import it later with Menu → Add photos from library');
        } catch (e) { if (!(e && e.name === 'AbortError')) toast('Couldn’t share: ' + (e.message || e)); }
      };
      $('#r-skip', el).onclick = async () => { if (await confirmSheet('Discard?', `Discard ${what}? ${n === 1 ? 'It isn’t' : 'They aren’t'} saved anywhere else.`, 'Discard', true)) close(); };
    }
  });
}
// Storage almost full: refuse to open a camera (the photo would have nowhere to go).
let storageFrac = 0;
async function refreshStorage() { const s = await storageInfo(); storageFrac = s && s.quota ? s.used / s.quota : 0; return s; }
function storageBlocked() {
  if (storageFrac <= 0.95) return false;
  alertSheet('Storage is full', `This app has used ${Math.round(storageFrac * 100)}% of the space iOS allows it, so new photos can’t be saved.\n\nExport your photos, then use Settings → Free up space. Freeing space elsewhere on the iPhone also helps.`);
  refreshStorage();
  return true;
}
// Warn when the phone's space for this app is getting full.
let lastStorageWarn = 0;
async function storageInfo() {
  try { if (navigator.storage && navigator.storage.estimate) { const e = await navigator.storage.estimate(); return { used: e.usage || 0, quota: e.quota || 0 }; } } catch (_) {}
  return null;
}
async function checkStorage(force) {
  const s = await refreshStorage(); if (!s || !s.quota) return;
  const frac = s.used / s.quota;
  if (frac > 0.8 && (force || Date.now() - lastStorageWarn > 10 * 60 * 1000)) {
    lastStorageWarn = Date.now();
    alertSheet('Storage is getting full', `This app is using ${mb(s.used)} of the ${mb(s.quota)} available (${Math.round(frac * 100)}%).\n\nExport your photos, then use Settings → Free up space to remove exported photos from this phone. Freeing space elsewhere on the iPhone also raises the limit.`);
  }
}
async function savePhotoMeta(p) { await put('photos', p); }
// 1.17.1: a linked photo's folder follows the conditions it proves. If none of them is in the photo's component
// (for example it was linked to a Stucco condition, then to a Fiber Cement one, then unlinked from Stucco),
// it moves into the component of the first condition it proves. A photo linked to conditions in two components
// stays in the folder it's already in. Until 1.17.0 the folder only changed when a photo with no links was linked,
// so it could be left in the wrong component's folder.
// Exceptions: unlinked photos and other photos keep their component (it's where they were taken), and a photo whose
// full-size file was already exported and removed from the phone stays where it was exported (its file can't be
// exported again), so the spreadsheet link keeps pointing at the real file.
function fitComponent(photo) {
  if (photo.removed || photo.other || !photo.defectIds || !photo.defectIds.length) return false;
  const comps = photo.defectIds.map(id => { const d = condById(id); return d ? d.component : null; }).filter(Boolean);
  if (!comps.length || comps.includes(photo.component)) return false;
  photo.takenDuring = photo.takenDuring || photo.component;   // remembered for the Photo Log
  photo.component = comps[0];                                 // exported into the component it proves
  if (photo.exp) photo.exp.r = null;                          // the sorted copy's folder changed: export it again
  return true;
}
async function linkPhoto(photo, defectId, setValue, skipPhotoSave) {
  const unit = photo.unit;
  const o = await ensureObs(unit, defectId);
  if (!o.photoIds.includes(photo.id)) o.photoIds.push(photo.id);
  if (setValue) o.value = setValue;
  o.updatedAt = Date.now(); o.inspector = S.settings.initials;
  await put('obs', o);
  if (!photo.defectIds.includes(defectId)) photo.defectIds.push(defectId);
  fitComponent(photo);
  syncExport(photo);
  await savePhotoMeta(photo);
}
async function unlinkPhoto(photo, defectId) {
  const o = getObs(photo.unit, defectId);
  if (o) { o.photoIds = o.photoIds.filter(x => x !== photo.id); o.updatedAt = Date.now(); await put('obs', o); }
  photo.defectIds = photo.defectIds.filter(x => x !== defectId);
  fitComponent(photo);   // 1.17.1: the conditions it still proves may all be in another component
  syncExport(photo);
  await savePhotoMeta(photo);
}
async function deletePhoto(photo) {
  for (const d of [...photo.defectIds]) await unlinkPhoto(photo, d);
  const dbh = await db(); const t = dbh.transaction(['photos', 'blobs', 'thumbs'], 'readwrite');
  t.objectStore('photos').delete(photo.id); t.objectStore('blobs').delete(photo.id); t.objectStore('thumbs').delete(photo.id);
  await txDone(t);
  S.photos = S.photos.filter(p => p.id !== photo.id); S.selecting.delete(photo.id);
  if (thumbURL.has(photo.id)) { URL.revokeObjectURL(thumbURL.get(photo.id)); thumbURL.delete(photo.id); }
}
/* ---------- Turning a photo (1.16.0) ----------
   The picture itself isn't re-drawn: only its EXIF orientation is changed, which is lossless, instant and keeps the full
   resolution (a re-drawn photo would lose quality and, on the iPhone, be cut down to 16 MP). Photos apps, Windows,
   Word and Excel all show the photo turned. The thumbnail is turned to match.
   A turned photo is exported again. Its file gets 2 bytes bigger each time it's turned, and its EXIF "changed" time is
   set, so a check of an older ZIP can never confirm it, and the PC Combine page replaces the older copy on the PC
   (keeping whichever was changed last) instead of keeping both. Videos can't be turned, and nor can a photo that has
   already been removed from the phone (only its thumbnail is left; turn the copy on the PC). */
const ORIENT = { 1: [0, 0], 2: [1, 0], 3: [0, 180], 4: [1, 180], 5: [1, 270], 6: [0, 90], 7: [1, 90], 8: [0, 270] };   // [mirrored, degrees clockwise]
const orientTurn = (o, deg) => { const [m, r] = ORIENT[o] || [0, 0], nr = ((r + deg) % 360 + 360) % 360; return +Object.keys(ORIENT).find(k => ORIENT[k][0] === m && ORIENT[k][1] === nr); };
const canTurn = p => !!p && !isVideo(p) && !p.removed;
function turnCanvas(img, deg) {
  const w = img.naturalWidth, h = img.naturalHeight, side = deg % 180 !== 0;
  const c = document.createElement('canvas'); c.width = side ? h : w; c.height = side ? w : h;
  const g = c.getContext('2d'); g.translate(c.width / 2, c.height / 2); g.rotate(deg * Math.PI / 180); g.drawImage(img, -w / 2, -h / 2);
  return new Promise((res, rej) => c.toBlob(b => { c.width = c.height = 0; b && b.size ? res(b) : rej(new Error('Out of memory')); }, 'image/jpeg', 0.8));
}
let turnQ = Promise.resolve();
function turnPhoto(p, deg) { const job = turnQ.then(() => turnPhotoNow(p, deg)); turnQ = job.catch(() => {}); return job; }   // taps are done one after another
async function turnPhotoNow(p, deg) {
  if (!canTurn(p) || !photoById(p.id)) return false;
  const full = await get('blobs', p.id); if (!full) return false;
  const h = await jpegHead(full); if (!h) throw new Error('Not a JPEG photo');
  const x = h.exif || { le: false, ifd0: new Map(), exif: new Map(), gps: new Map(), interop: new Map() };
  const V = exifVal(x.le), oe = x.ifd0.get(274);
  const cur = oe ? new DataView(oe.bytes.buffer, oe.bytes.byteOffset).getUint16(0, x.le) : 1;
  const edits = (p.turns || 0) + 1, rot = (((p.rot || 0) + deg) % 360 + 360) % 360;
  x.ifd0.set(274, V.short([orientTurn(cur, deg)]));
  x.ifd0.set(306, V.ascii(exifTime(Date.now())));   // "changed": the PC keeps the copy changed last
  // a marker that grows 2 bytes with every turn, so each turned version has a different file size
  const note = 'ASCII\0\0\0' + `Site Defects: turned ${pad(rot, 3)} deg` + ' '.repeat(2 * edits);
  x.exif.set(37510, V.undef([...note].map(c => c.charCodeAt(0))));
  let tiff = exifWrite(x);
  if (tiff.length > 65000) { x.exif.delete(37500); tiff = exifWrite(x); }
  if (tiff.length > 65000) throw new Error('Photo details too large');
  const app1 = new Uint8Array(10 + tiff.length);
  app1.set([0xFF, 0xE1, ((tiff.length + 8) >> 8) & 255, (tiff.length + 8) & 255, 0x45, 0x78, 0x69, 0x66, 0, 0]); app1.set(tiff, 10);
  const [c0, c1] = h.cut;
  const out = new Blob([await new Blob([full.slice(0, 2), app1, full.slice(2, c0), full.slice(c1)]).arrayBuffer()], { type: 'image/jpeg' });
  let thumb = null;
  const tb = await get('thumbs', p.id);
  if (tb) { const img = await loadImg(tb); thumb = await turnCanvas(img, deg); img.removeAttribute('src'); }
  p.rot = rot; p.turns = edits; p.turnedAt = Date.now(); p.size = out.size;
  p.crc = null; p.crcSize = null; p.crcV = 0; delete p.rcv;
  p.exp = { r: null, o: null };   // export it again (both copies)
  const d = await db(); const t = d.transaction(['photos', 'blobs', 'thumbs'], 'readwrite');
  t.objectStore('photos').put(p); t.objectStore('blobs').put(out, p.id); if (thumb) t.objectStore('thumbs').put(thumb, p.id);
  await txDone(t);
  const u = thumbURL.get(p.id); if (u) { URL.revokeObjectURL(u); thumbURL.delete(p.id); }
  thumbDim.delete(p.id);
  document.querySelectorAll(`img[data-thumb="${CSS.escape(p.id)}"]`).forEach(async im => { im.removeAttribute('width'); im.removeAttribute('height'); const s = await thumbSrc(p.id); if (s) { im.src = s; im.addEventListener('load', () => { thumbDim.set(p.id, [im.naturalWidth, im.naturalHeight]); im.width = im.naturalWidth; im.height = im.naturalHeight; }, { once: true }); } });
  return true;
}
/* ---------- Deleting a photo that was only just taken (1.11.0) ----------
   Photos are numbered the moment they're taken, and numbers must never have gaps or be reused. So a photo can be deleted
   only while it is still part of the batch being taken (in the camera, or on the "photos saved — link them?" page
   straight after): every later photo is then also in that batch and none has been exported, so the later ones are
   renumbered down by one and the day's counter steps back. The numbering ends up exactly as if the photo was never taken.
   freshTail returns the later photos to renumber, or null when the photo can't be deleted. */
function freshTail(p, session) {
  const exported = x => x.removed || (x.exp && (x.exp.r || x.exp.o));
  if (!p || !session || !session.includes(p) || !photoById(p.id) || exported(p)) return null;
  const dk = nameDayOf(p);
  const tail = S.photos.filter(x => x !== p && x.initials === p.initials && nameDayOf(x) === dk && x.seq > p.seq).sort((a, b) => a.seq - b.seq);
  for (let i = 0; i < tail.length; i++) { const x = tail[i]; if (x.seq !== p.seq + 1 + i || !session.includes(x) || exported(x)) return null; }
  return tail;
}
async function deleteFresh(p, session) {
  const tail = freshTail(p, session); if (!tail) return false;
  const k = 'seqn|' + projNumKey(S.project.number) + '|' + p.initials + '|' + nameDayOf(p);
  const cur = await get('meta', k);
  if (!cur || cur.n !== p.seq + tail.length) return false;   // something else has taken a later number: leave everything alone
  await deletePhoto(p);
  const d = await db(); const t = d.transaction(['photos', 'meta'], 'readwrite');
  for (const x of tail) { x.seq -= 1; x.name = x.name.replace(/\d{4,}(\.\w+)$/, pad(x.seq, 4) + '$1'); t.objectStore('photos').put(x); }
  t.objectStore('meta').put({ k, n: cur.n - 1 });
  await txDone(t);
  const i = session.indexOf(p); if (i >= 0) session.splice(i, 1);
  return true;
}
// Used by the camera, the between-photos panel and the link page. Waits for photos still being saved, so numbers can't cross.
async function deleteSessionPhoto(p, session) {
  if (CAM.saving && CAM.saving.size) await Promise.all([...CAM.saving]).catch(() => {});
  const ok = await deleteFresh(p, session);
  if (ok) { render(); camUpdate(); document.dispatchEvent(new Event('sessionchange')); }
  return ok;
}
const sessionOpts = session => ({ canDel: p => !!freshTail(p, session), del: p => deleteSessionPhoto(p, session) });
// 1.12.0: ZIP checksums for built-in camera photos are worked out in quiet moments after the camera closes
// (export still works them out for any photo that doesn't have one yet).
// 1.13.1: every photo's checksum is worked out from the copy actually stored on the phone (crcV), never from the copy in
// memory, so a ZIP can't carry a checksum that doesn't match its file. A photo whose stored copy differs from the
// checksum recorded when it was saved is counted (Settings → Photo check) and exported with the right checksum.
let crcRunning = false;
const CRC_LOG = { checked: 0, differed: 0 };
function noteCrc(p, c, size) {
  if (p.crc != null && p.crcSize === size && p.crc !== c && !p.crcV) { p.crcWas = p.crc; CRC_LOG.differed++; }
  p.crc = c; p.crcSize = size; p.crcV = 1; CRC_LOG.checked++;
}
async function crcIdle() {
  if (crcRunning || CAM.el || !S.project) return; crcRunning = true;
  try {
    for (const p of S.photos.filter(x => !x.removed && !isVideo(x) && !x.crcV)) {
      if (CAM.el || document.hidden) break;
      const b = await get('blobs', p.id); if (!b) continue;
      const crc = await crcOfBlob(b);
      if (photoById(p.id) !== p || p.crcV) continue;   // deleted or changed meanwhile
      noteCrc(p, crc, b.size); await savePhotoMeta(p);
      await sleep(30);
    }
  } catch (_) {} finally { crcRunning = false; }
}
async function ensureObs(unit, defectId) {
  const key = obsKey(unit, defectId);
  let o = S.obs.get(key);
  if (!o) {
    const d = condById(defectId);
    o = { key, projectId: S.project.id, unit, defectId, component: d ? d.component : ctx().component, value: '', notes: '', photoIds: [], updatedAt: Date.now(), inspector: S.settings.initials };
    S.obs.set(key, o);
  }
  return o;
}
async function thumbSrc(id) {
  if (thumbURL.has(id)) return thumbURL.get(id);
  const b = await get('thumbs', id); if (!b) return '';
  const u = URL.createObjectURL(b); thumbURL.set(id, u); return u;
}
// 1.11.1: at Medium and Large a tile takes the photo's own shape (portrait or landscape). Each thumbnail's shape is
// remembered once it has loaded, so the tile is the right shape straight away the next time it's drawn.
const thumbDim = new Map();
function hydrateThumbs(root) {
  root.querySelectorAll('img[data-thumb]').forEach(async img => {
    const id = img.dataset.thumb, d = thumbDim.get(id);
    img.width = d ? d[0] : 1; img.height = d ? d[1] : 1;
    if (!d) img.addEventListener('load', () => { if (img.naturalWidth) { thumbDim.set(id, [img.naturalWidth, img.naturalHeight]); img.width = img.naturalWidth; img.height = img.naturalHeight; } }, { once: true });
    const s = await thumbSrc(id); if (s) img.src = s;
  });
}
function thumbHTML(p, opts = {}) {
  const sel = opts.selectable && S.selecting.has(p.id);
  return `<button class="thumb${sel ? ' sel' : ''}" data-photo="${p.id}" aria-label="Photo ${esc(p.name)}">
    <img data-thumb="${p.id}" alt="" draggable="false">${sel ? '<span class="chk">✓</span>' : ''}${isVideo(p) ? '<span class="play" aria-hidden="true">▶</span>' : ''}${opts.badge ? `<span class="badge">${esc(opts.badge)}</span>` : ''}${opts.zoom ? zoomIcon(p.id) : ''}</button>`;
}
const zoomIcon = id => `<span class="zoom-ic" data-zoom="${id}" role="button" aria-label="View full screen">⤢</span>`;
// Index of photos by id, rebuilt automatically whenever the photo list is replaced or grows/shrinks
let pIdx = null, pIdxArr = null, pIdxLen = -1;
function photoById(id) {
  if (pIdxArr !== S.photos || pIdxLen !== S.photos.length) { pIdx = new Map(S.photos.map(p => [p.id, p])); pIdxArr = S.photos; pIdxLen = S.photos.length; }
  return pIdx.get(id);
}
// Unlinked photos belong to the unit, not the component: any component at the same unit can use them.
function trayPhotos() {
  const { unit, component } = ctx();
  return S.photos.filter(p => p.unit === unit && !p.defectIds.length && !p.dt)   // 1.19.0: DT photos are never in the VI Unlinked tray
    .sort((a, b) => (a.component !== component) - (b.component !== component) || a.takenAt - b.takenAt);
}
// Show photos grouped by the component they were taken under, the current one first.
function trayGroupsHTML(ps, thumb) {
  const cur = ctx().component, groups = new Map();
  for (const p of ps) { if (!groups.has(p.component)) groups.set(p.component, []); groups.get(p.component).push(p); }
  return [...groups].map(([c, list]) => `<div class="tray-h">${c === cur ? 'Taken here' : 'Taken during ' + esc(c)} · ${list.length}</div>
    <div class="thumbs" style="flex-wrap:wrap">${list.map(thumb).join('')}</div>`).join('');
}

let pendingCapture = null;
let batch = null; // photos taken in the current batch, assigned together once it's full
function capture(defectId, continuing) {
  if (!requireContext()) return;
  if (storageBlocked()) return;
  if (!continuing || !batch) batch = { defectId: defectId || null, photos: [] };
  if (CAM_OK() && S.settings.camera === 'builtin' && navigator.mediaDevices && navigator.mediaDevices.getUserMedia) { openCamera(); return; }
  dropWarm(); geoStart();
  pendingCapture = { defectId: batch.defectId };
  const inp = $('#cam-input'); inp.value = ''; watchPicker(inp); inp.click();
}
// The iPhone camera / library picker: notice when it's cancelled, so a stale "picking" state can't block updates.
let lastCapture = null;
function watchPicker(inp) {
  lastCapture = pendingCapture;
  const clear = () => setTimeout(() => { if (!inp.files || !inp.files.length) { pendingCapture = null; if (batch && !batch.photos.length) batch = null; } }, 1500);
  inp.oncancel = () => { pendingCapture = null; if (batch && !batch.photos.length) batch = null; };
  window.addEventListener('focus', clear, { once: true });
  document.addEventListener('visibilitychange', function v() { if (!document.hidden) { document.removeEventListener('visibilitychange', v); clear(); } });
}
function batchSize() { return Math.min(10, Math.max(1, S.settings.batch || 1)); }
async function setBatchSize(n) {
  S.settings.batch = Math.min(10, Math.max(1, n)); await saveSettings();
  document.querySelectorAll('.bs-val').forEach(e => e.textContent = S.settings.batch);
  document.querySelectorAll('[data-bs="-1"]').forEach(b => b.disabled = S.settings.batch <= 1);
  document.querySelectorAll('[data-bs="1"]').forEach(b => b.disabled = S.settings.batch >= 10);
  document.dispatchEvent(new Event('batchchange'));
}
function stepperHTML() {
  const n = batchSize();
  return `<div class="stepper" role="group" aria-label="Photos per batch"><span>Photos before linking</span>
    <button data-bs="-1" aria-label="Fewer" ${n <= 1 ? 'disabled' : ''}>−</button><b class="bs-val">${n}</b><button data-bs="1" aria-label="More" ${n >= 10 ? 'disabled' : ''}>+</button></div>`;
}
document.addEventListener('click', e => { const b = e.target.closest('[data-bs]'); if (b) setBatchSize(batchSize() + Number(b.dataset.bs)); });
function finishBatch() {
  const b = batch; batch = null; if (!b || !b.photos.length) return;
  if (b.defectId) {
    const nv = b.photos.filter(isVideo).length, np = b.photos.length - nv;
    const what = [np ? `${np} photo${np > 1 ? 's' : ''}` : '', nv ? `${nv} video${nv > 1 ? 's' : ''}` : ''].filter(Boolean).join(' + ');
    toast(`${what} linked to ${condById(b.defectId).label}`); renderList(); return;
  }
  linkSheet(b.photos, true);
}
function batchSheet() {
  const b = batch;
  const d = b.defectId ? condById(b.defectId) : null;
  let draw = null, handled = false;
  openSheet({
    title: 'Photo saved', body: '', foot: ' ', modal: true,   // an outside tap can't drop the batch
    mount(el, close) {
      draw = () => {
        const n = b.photos.length, N = batchSize();
        $('h2', el).textContent = n ? `Photo ${n} of ${Math.max(N, n)} saved` : 'No photos in this batch';
        $('.sheet-body', el).innerHTML = `<div class="preview-strip">${b.photos.map(p => thumbHTML(p, { badge: '#' + p.seq, zoom: true })).join('')}</div>
          <p class="note">${d ? `Linking to <b>${esc(d.label)}</b>.` : 'You’ll link the batch when it’s done.'} Tap a photo to look at it full screen; a photo taken by mistake can be deleted there.</p>${stepperHTML()}`;
        $('.sheet-foot', el).innerHTML = n >= N
          ? `<button class="btn" id="b-done">${d ? 'Done' : `Link ${n} photos`}</button>`
          : `<button class="btn ghost" id="b-done">${d ? 'Done' : `Link ${n} now`}</button><button class="btn" id="b-next">Take photo ${n + 1}</button>`;
        hydrateThumbs(el);
      };
      draw();
      document.addEventListener('batchchange', draw); document.addEventListener('sessionchange', draw);
      el.addEventListener('click', e => {
        const pv = e.target.closest('.preview-strip [data-photo]'); if (pv) { previewPhotos(b.photos.map(x => x.id), b.photos.findIndex(x => x.id === pv.dataset.photo), sessionOpts(b.photos)); return; }
        if (e.target.id === 'b-next') { handled = true; close(); capture(b.defectId, true); }
        if (e.target.id === 'b-done') { handled = true; close(); finishBatch(); }
      });
    },
    onClose() { document.removeEventListener('batchchange', draw); document.removeEventListener('sessionchange', draw); if (!handled) finishBatch(); }   // header "Done" also finishes the batch
  });
}
function fromLibrary() {
  if (!requireContext()) return;
  pendingCapture = { defectId: null, library: true }; geoStart();
  const inp = $('#lib-input'); inp.value = ''; watchPicker(inp); inp.click();
}
async function onFilesChosen(e) {
  const files = e.target.files; if (!files || !files.length) return;
  // the picker can report late (after the cancel fallback cleared it): fall back to the last request
  const pc = pendingCapture || lastCapture || { defectId: null }; pendingCapture = null;
  let list = [...files];
  if (pc.library) { list = await libraryPlan(list); if (!list) return; }   // 1.16.0: in the order taken, named by the day chosen
  const added = await addPhotos(list, pc.defectId, { library: !!pc.library, other: !!pc.other, dt: pc.dt || null });
  if (!added.length) return;
  if (pc.dt) { dtAfterPhotos(added, pc); return; }   // 1.19.0: destructive testing
  render();
  if (pc.other) { toast(`${added.length} other photo${added.length > 1 ? 's' : ''} added`); otherSheet(); return; }
  if (pc.library) { toast(added.length + ' photo' + (added.length > 1 ? 's' : '') + ' added to unlinked'); openTray(); return; }
  if (!batch) batch = { defectId: pc.defectId, photos: [] };
  batch.photos.push(...added);
  if (batch.photos.length >= batchSize()) finishBatch();
  else batchSheet();
}
/* 1.16.0: photos and videos added from the library
   - are added (and numbered) in the order they were taken, oldest first, whatever order the picker hands them over in
     (it often gives the newest first). Ones with no record of when they were taken go last, in the picker's order.
   - can be named by the day each was taken, by today, or by a day typed in. Asked only when it makes a difference
     (some were taken before today). The choice is remembered. Each day has its own numbering, as always, so a photo
     named for an earlier day carries on from that day's last number. */
async function libraryPlan(list) {
  const many = list.length > 30;
  for (let i = 0; i < list.length; i++) {
    const f = list[i];
    if (many && i % 20 === 0) busy(`Reading when the photos were taken… ${i + 1} of ${list.length}`);
    try { f._facts = isVideoFile(f) ? await videoFacts(f) : await photoFacts(f); } catch (_) { f._facts = {}; }
  }
  busy(null);
  const when = f => (f._facts && f._facts.shotAt) || null;
  const at = new Map(list.map((f, i) => [f, i]));
  list.sort((a, b) => { const x = when(a), y = when(b); if (x && y) return x - y || at.get(a) - at.get(b); if (x) return -1; if (y) return 1; return at.get(a) - at.get(b); });
  const today = dateKey(Date.now()), dated = list.filter(when), undated = list.length - dated.length;
  const days = new Map(); for (const f of dated) { const k = dateKey(when(f)); days.set(k, (days.get(k) || 0) + 1); }
  const dayTxt = k => new Date(+k.slice(0, 4), +k.slice(4, 6) - 1, +k.slice(6)).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  const apply = (mode, day) => { for (const f of list) f._nameAt = mode === 'taken' ? (when(f) || undefined) : mode === 'day' ? day : undefined; return list; };
  // 1.16.1: iOS strips the location from photos handed to an app unless Location is turned on in the picker's Options
  const noLoc = list.filter(f => !(f._facts && f._facts.geo)).length;
  const locTip = noLoc ? `${noLoc === list.length ? (list.length === 1 ? 'It has' : 'They have') : `${noLoc} of them have`} no location. The iPhone removes it unless you turn it on: in the photo picker, tap <b>Options</b> at the top and turn on <b>Location</b>.` : '';
  if (![...days.keys()].some(k => k !== today)) { if (noLoc) toast(`${noLoc} photo${noLoc > 1 ? 's have' : ' has'} no location: in the photo picker, tap Options and turn on Location`); return apply('today'); }   // all taken today (or no dates at all): nothing to ask
  const n = list.length, pl = n === 1 ? 'photo' : 'photos';
  let mode = ['taken', 'today', 'day'].includes(S.settings.libName) ? S.settings.libName : 'taken';
  const first = [...days.keys()].sort()[0];
  const isoOf = k => `${k.slice(0, 4)}-${k.slice(4, 6)}-${k.slice(6)}`;
  return new Promise(res => {
    let done = false;
    openSheet({
      title: `Name ${n === 1 ? 'this photo' : `these ${n} ${pl}`} with which date?`,
      body: `<div class="radio-list" role="radiogroup">
          <button role="radio" data-ln="taken"><b>The day each was taken</b><span class="sub">${[...days].sort().map(([k, c]) => `${esc(dayTxt(k))} (${c})`).join(', ')}${undated ? ` · ${undated} with no date recorded: named with today’s date` : ''}</span></button>
          <button role="radio" data-ln="today"><b>Today</b><span class="sub">${esc(dayTxt(today))}</span></button>
          <button role="radio" data-ln="day"><b>Another date</b><span class="sub">The same date for every one</span></button>
        </div>
        <div class="field" id="ln-day-f" hidden><label for="ln-day">Date</label><input type="date" id="ln-day" value="${isoOf(first)}" max="${isoOf(today)}"></div>
        <p class="note">They’re added in the order they were taken, oldest first. Each date has its own numbering, so a photo named for an earlier day carries on from that day’s last number. Each photo keeps its own details (location, time taken, device, camera settings).</p>
        ${locTip ? `<p class="note warn">${locTip}</p>` : ''}`,
      foot: `<button class="btn ghost" data-close>Cancel</button><button class="btn" id="ln-go">Add ${n} ${pl}</button>`,
      mount(el, close) {
        const show = () => { el.querySelectorAll('[data-ln]').forEach(b => b.setAttribute('aria-checked', b.dataset.ln === mode)); $('#ln-day-f', el).hidden = mode !== 'day'; };
        el.querySelectorAll('[data-ln]').forEach(b => b.onclick = () => { mode = b.dataset.ln; show(); if (mode === 'day') $('#ln-day', el).focus(); });
        show();
        $('#ln-go', el).onclick = () => {
          let day;
          if (mode === 'day') {
            const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec($('#ln-day', el).value || '');
            if (!m) { toast('Choose the date'); return; }
            day = new Date(+m[1], +m[2] - 1, +m[3], 12).getTime();
          }
          S.settings.libName = mode; saveSettings();
          done = true; close(); res(apply(mode, day));
        };
      },
      onClose() { if (!done) res(null); }
    });
  });
}
// When a video was recorded: the creation time in its movie header (mvhd), seconds since 1904 (UTC).
async function videoFacts(f) {
  const rd = async (o, n) => new DataView(await f.slice(o, o + n).arrayBuffer());
  let pos = 0;
  for (let k = 0; k < 64 && pos + 8 <= f.size; k++) {
    const h = await rd(pos, 16); let len = h.getUint32(0); const type = String.fromCharCode(h.getUint8(4), h.getUint8(5), h.getUint8(6), h.getUint8(7));
    let hl = 8; if (len === 1 && h.byteLength >= 16) { len = Number(h.getBigUint64(8)); hl = 16; } else if (len === 0) len = f.size - pos;
    if (len < hl) break;
    if (type === 'moov') {
      const m = new Uint8Array(await f.slice(pos + hl, pos + Math.min(len, 4 * 1048576)).arrayBuffer());
      for (let i = 0; i + 20 < m.length; i++) {
        if (m[i] !== 0x6D || m[i + 1] !== 0x76 || m[i + 2] !== 0x68 || m[i + 3] !== 0x64) continue;   // "mvhd"
        const dv = new DataView(m.buffer, i + 4), v = dv.getUint8(0);
        const secs = v === 1 ? Number(dv.getBigUint64(4)) : dv.getUint32(4);
        const t = (secs - 2082844800) * 1000;
        const out = t > Date.UTC(2000, 0, 1) && t < Date.now() + 864e5 ? { shotAt: t } : {};
        // 1.16.1: the iPhone's own details in the movie: where (ISO 6709, e.g. +37.8716-122.2727+052.000/),
        // when (with its time zone) and the model
        let txt = ''; for (let k = 0; k < m.length; k++) txt += String.fromCharCode(m[k]);
        const g = /([+-]\d{1,2}\.\d{3,})([+-]\d{1,3}\.\d{3,})([+-]\d+(?:\.\d+)?)?(?:CRS[^/]*)?\//.exec(txt);
        if (g) out.geo = { lat: +g[1], lon: +g[2], alt: g[3] != null ? +g[3] : null, acc: null, t: null, own: true };
        const cd = /(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)([+-]\d\d):?(\d\d)/.exec(txt);
        if (cd) { const ct = Date.parse(`${cd[1]}${cd[2]}:${cd[3]}`); if (!isNaN(ct)) out.shotAt = ct; }
        const md = /data[\s\S]{8}(iPhone[ -~]{0,24}?)(?=[^ -~]|$)/.exec(txt);
        if (md) out.model = md[1].trim();
        return out;
      }
      return {};
    }
    pos += len;
  }
  return {};
}
function requireContext() {
  if (!S.project) { toast('Import a project first'); return false; }
  if (!S.project.state.unit) { pickUnit(curView()); return false; }
  if (!S.project.state.component) { pickComponent(); return false; }
  if (isMulti(S.project.state.component) && !curItem()) { toast(`Add a ${S.project.state.component.toLowerCase()} first`); return false; }
  return true;
}

/* ================= Built-in camera — iOS-style layout, v1.4.1 =================
   Live viewfinder with rapid capture (no "Use Photo" step). Laid out like the iPhone Camera app:
   flash top-left, options chevron top-centre, zoom buttons on the viewfinder, VIDEO / PHOTO above the shutter,
   last capture bottom-left. What iOS lets a web app control: lens switching (0.5× / 1× / telephoto),
   flashlight, and the camera feed. Zoom between lenses is digital (a crop of the feed), like the iPhone's 2×.
   iOS does not let web apps set focus or exposure; press-and-hold focus works only where the browser allows it. */
const CAM = { el: null, stream: null, track: null, mode: 'photo', rec: null, chunks: [], recStart: 0, recTimer: null,
  lenses: [], lensId: null, torch: false, busy: false, starting: false, zoom: 1, native: null, optsOpen: false,
  focusLocked: false, focusTold: false, ro: null };
const REC_MAX_SEC = 300;
const REC_MAX_BYTES = 300 * 1048576;   // stop a recording at about 300 MB so the phone doesn't run out of memory
const VQ = { '1080': { w: 1920, h: 1080, bps: 12e6, label: '1080p' }, '4k': { w: 3840, h: 2160, bps: 25e6, label: '4K' } };
const ICON = {
  flashOff: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13.2 2.5 5 13.6h6.1l-1.3 7.9 8.2-11.1h-6.1z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M4.5 3.5l15 17" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
  flashOn: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13.2 2.5 5 13.6h6.1l-1.3 7.9 8.2-11.1h-6.1z" fill="currentColor"/></svg>',
  moon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 14.6A8.2 8.2 0 0 1 9.4 4a8.2 8.2 0 1 0 10.6 10.6z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>',
  torch: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3h10v4l-3 4v9.5h-4V11L7 7z" fill="currentColor"/><path d="M12 13.2v2.2" stroke="#000" stroke-width="1.6" stroke-linecap="round"/></svg>',
  chevUp: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 15l6-6 6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  chevDown: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};
function pickRecMime() {
  if (typeof MediaRecorder === 'undefined') return '';
  for (const m of ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm']) { try { if (MediaRecorder.isTypeSupported(m)) return m; } catch (_) {} }
  return '';
}
const lensById = id => CAM.lenses.find(l => l.id === id);
// The telephoto's magnification isn't exposed to web apps, so it's a setting (guessed from the screen size, adjustable in the camera options).
function teleFactor() {
  if (S.settings.teleF) return S.settings.teleF;
  const w = Math.min(screen.width, screen.height);
  return w === 402 || w === 440 ? 5 : 3;           // 16 Pro / Pro Max sizes → 5×; most earlier Pros → 3×
}
// iOS's combined back camera ("Back Triple / Dual Wide / Dual Camera") switches lenses by itself as zoom changes,
// with no restart — the same camera the iPhone Camera app uses. Preferred whenever iOS lets the app control zoom.
function onVirtual() { return !!(CAM.virt && CAM.lensId === CAM.virt.id && CAM.native); }
function zMul() { return CAM.virt && CAM.virt.hasUltra && CAM.native && CAM.native.min >= 0.99 ? 2 : 1; } // ultra-wide based: zoom 1 = .5×
function lensFactor(l) { return !l ? 1 : l.kind === 'ultra' ? 0.5 : l.kind === 'tele' ? teleFactor() : 1; }
function lensBase() { return lensFactor(lensById(CAM.lensId)); }
function lensOfKind(k) { return CAM.lenses.find(l => l.kind === k); }
function digitalAllowed() { return CAM.mode === 'photo'; } // a crop can't be applied to a recording, so video zoom moves between lenses only
// Overall zoom range across all lenses (0.5 with an ultra-wide; up to 10× digital in photo mode).
const MAX_ZOOM = 40;
// Highest zoom iOS itself provides (beyond it, photos use digital zoom up to 40×).
function nativeTop() { return !CAM.native ? lensBase() : onVirtual() ? CAM.native.max / zMul() : lensBase() * CAM.native.max; }
function zoomLimits() {
  if (onVirtual()) return { min: CAM.native.min / zMul(), max: digitalAllowed() ? MAX_ZOOM : Math.max(1, Math.min(MAX_ZOOM, nativeTop())) };
  const ultra = lensOfKind('ultra'), tele = lensOfKind('tele');
  const min = ultra ? 0.5 : lensBase();
  let max;
  if (digitalAllowed()) max = MAX_ZOOM;
  else if (CAM.native) max = Math.min(MAX_ZOOM, nativeTop());
  else max = tele ? teleFactor() : (CAM.lenses.length ? 1 : lensBase());
  return { min, max: Math.max(min, max) };
}
// Which lens a zoom level belongs on — the same switch points the iPhone uses.
function lensFor(z) {
  if (onVirtual()) return CAM.lensId;               // iOS handles the lens changes itself
  const ultra = lensOfKind('ultra'), wide = lensOfKind('wide'), tele = lensOfKind('tele');
  if (!wide) return CAM.lensId;
  if (!digitalAllowed() && !CAM.native) {            // video: no digital zoom, so go to the nearest lens
    if (ultra && z < Math.SQRT1_2) return ultra.id;
    if (tele && z >= Math.sqrt(teleFactor())) return tele.id;
    return wide.id;
  }
  if (ultra && z < 0.995) return ultra.id;
  if (tele && z >= teleFactor() - 0.005) return tele.id;
  return wide.id;
}
function fmtZoom(z) { const r = Math.round(z * 10) / 10; return (r < 1 ? String(r).replace(/^0/, '') : String(r).replace(/\.0$/, '')) + '×'; }

function openCamera() {
  if (CAM.el) return;
  if (CAM.mode === 'video' && !pickRecMime()) CAM.mode = 'photo';
  CAM.optsOpen = false; CAM.focusLocked = false; CAM.log = []; CAM.err = '';
  // 1.12.0: open at 1× like the iPhone Camera, unless Settings → "Built-in camera keeps its zoom" is on
  if (S.settings.camZoomKeep) CAM.zoom = S.settings.lastZoom || CAM.zoom || 1;
  else {
    CAM.zoom = 1;
    if (CAM.lensId && !(CAM.virt && CAM.lensId === CAM.virt.id)) { const w = lensOfKind('wide'); if (w) CAM.lensId = w.id; }
  }
  CAM.fixLens = true; CAM.pending = 0; CAM.popOpen = null;
  geoStart();   // 1.13.0: location readings while the camera is open
  const el = document.createElement('div'); el.className = 'cam'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', 'Camera');
  el.innerHTML = `
    <div class="cam-top">
      <div class="cam-top-left"><button class="cam-ico cam-flash-btn" data-cam="torch" aria-label="Flash">${ICON.flashOff}</button><button class="cam-ico cam-night-btn" data-cam="night" aria-label="Night mode">${ICON.moon}<b class="cam-night-s"></b></button></div>
      <div class="cam-top-mid">
        <button class="cam-chev" data-cam="opts" aria-label="Camera options" aria-expanded="false">${ICON.chevDown}</button>
        <div class="cam-timer" hidden>00:00:00</div>
      </div>
      <button class="cam-done" data-cam="done">Done</button>
    </div>
    <div class="cam-opts" hidden>
      ${stepperHTML()}
      <label class="cam-tele" hidden>Telephoto lens <select data-cam-tele>${[2, 2.5, 3, 4, 5].map(f => `<option value="${f}">${f}×</option>`).join('')}</select></label>
      <div class="cam-opts-row"><button class="cam-link" data-cam="restart">Restart camera</button><button class="cam-link" data-cam="native">Use iPhone camera</button></div>
      <div class="cam-diag"></div>
    </div>
    <div class="cam-pop" hidden></div>
    <div class="cam-stage">
      <div class="cam-vf">
        <video class="cam-view" playsinline autoplay muted></video>
        <canvas class="cam-freeze" hidden></canvas>
        <div class="cam-blink"></div>
        <div class="cam-ctx"></div>
        <div class="cam-lock" hidden>AE/AF LOCK</div>
        <div class="cam-focus" hidden></div>
        <div class="cam-dial" hidden aria-hidden="true"><div class="cam-dial-val"></div><svg class="cam-dial-svg"></svg></div>
        <div class="cam-zoomrow" role="group" aria-label="Zoom"></div>
        <div class="cam-msg" hidden></div>
        <div class="cam-nightui" hidden><div class="cam-nightui-t">Hold still</div><div class="cam-nightbar"><span></span></div></div>
      </div>
    </div>
    <div class="cam-bottom">
      <div class="cam-modes" role="radiogroup" aria-label="Mode">
        <div class="cam-modes-track">
          <button role="radio" data-cam="mode" data-v="video">VIDEO</button>
          <button role="radio" data-cam="mode" data-v="photo">PHOTO</button>
        </div>
      </div>
      <div class="cam-row">
        <button class="cam-last" data-cam="last" aria-label="View the photos in this batch"></button>
        <button class="cam-shutter" data-cam="shoot" aria-label="Take photo"><span></span></button>
        <button class="cam-batch" data-cam="opts" aria-label="Batch progress"><span class="n">0</span><span class="of">of 1</span></button>
      </div>
    </div>`;
  const v = el.querySelector('.cam-view'); v.muted = true; v.defaultMuted = true; v.playsInline = true; v.setAttribute('muted', ''); v.setAttribute('playsinline', '');
  document.body.appendChild(el); CAM.el = el;
  document.documentElement.classList.add('cam-open');
  el.addEventListener('click', onCamClick);
  bindViewfinderGestures($('.cam-vf', el));
  bindZoomRowDrag($('.cam-zoomrow', el));
  bindWheelDrag($('.cam-dial', el), { onlyWhenOpen: true });
  $('[data-cam-tele]', el).addEventListener('change', async e => { S.settings.teleF = +e.target.value; await saveSettings(); setZoom(CAM.zoom); camUpdate(); });
  document.addEventListener('batchchange', camUpdate);
  document.addEventListener('visibilitychange', camVisibility);
  document.addEventListener('keydown', camKey);
  if (window.ResizeObserver) { CAM.ro = new ResizeObserver(() => { fitViewfinder(); centerModes(); }); CAM.ro.observe($('.cam-stage', el)); }
  camRotInit();
  camUpdate(); requestAnimationFrame(centerModes); startStream();
}
function showFreeze() {
  const v = $('.cam-view', CAM.el), c = $('.cam-freeze', CAM.el); if (!v.videoWidth) return;
  c.width = v.videoWidth; c.height = v.videoHeight;
  try { c.getContext('2d').drawImage(v, 0, 0); c.style.transform = v.style.transform; c.hidden = false; } catch (_) {}
}
function hideFreeze() { const c = CAM.el && $('.cam-freeze', CAM.el); if (c) c.hidden = true; }
function camLog(s) { CAM.log.push(s); if (CAM.log.length > 12) CAM.log.shift(); if (CAM.el && CAM.optsOpen) renderDiag(); }
function renderDiag() {
  const d = CAM.el && $('.cam-diag', CAM.el); if (!d) return;
  const c = CAM.caps || {};
  d.innerHTML = `<b>Camera details</b><br>${esc(CAM.label || 'not started')}${CAM.res ? ' · ' + esc(CAM.res) : ''}<br>
    Flash: ${c.torch ? 'available' : 'not offered by iOS on this lens'} · Zoom: ${onVirtual() ? 'smooth — iOS multi-camera switches lenses itself' : CAM.native ? 'iOS zoom on one lens + lens switching' : 'lens switching + digital'}${CAM.native ? ` (iOS range ${CAM.native.min}–${CAM.native.max})` : ''}<br>
    Lenses used: ${CAM.lenses.length ? esc(CAM.lenses.map(l => l.kind === 'ultra' ? '.5×' : l.kind === 'tele' ? teleFactor() + '× tele' : '1×').join(', ')) : 'one'}<br>
    iOS cameras: ${esc((CAM.allCams || []).join(', ') || '—')}${CAM.err ? `<br><span class="cam-err">Last error: ${esc(CAM.err)}</span>` : ''}
    <br><span class="cam-log">${esc(CAM.log.join(' › '))}</span>`;
}
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error(what + ' timed out'), { name: 'TimeoutError' })), ms))]);
// Open the camera, trying progressively simpler requests so one picky setting can't stop it starting.
async function startStream() {
  if (!CAM.el) return;
  if (CAM.starting) { CAM.again = true; return; }
  CAM.starting = true; CAM.err = '';
  const v = $('.cam-view', CAM.el);
  if (!CAM.lensId && S.settings.camVirtId && !CAM.virtBad) CAM.lensId = S.settings.camVirtId;
  const warm = CAM.stream ? (dropWarm(), null) : takeWarm();   // 1.12.0: reopened within 45 s: the camera is still running
  const hadStream = !!CAM.stream;
  if (hadStream) showFreeze();
  stopTracks(); v.pause(); v.srcObject = null;
  if (hadStream) await new Promise(r => setTimeout(r, 250));   // let iOS release the previous lens before asking again
  if (!CAM.el) { CAM.starting = false; return; }
  const q = VQ[S.settings.vidQ] || VQ['1080'];
  const size = CAM.mode === 'video' ? { width: { ideal: q.w }, height: { ideal: q.h }, frameRate: { ideal: 30 } } : { width: { ideal: 4032 }, height: { ideal: 3024 } };
  if (!CAM.lensId && S.settings.camVirtId && !CAM.virtBad) CAM.lensId = S.settings.camVirtId;
  const where = CAM.lensId ? { deviceId: { exact: CAM.lensId } } : { facingMode: { ideal: 'environment' } };
  const audio = false;   // the microphone is added separately (ensureAudio) so switching Photo/Video never reopens the camera
  const tries = [
    { video: { ...where, ...size }, audio },
    { video: { ...where }, audio },
    { video: { facingMode: 'environment' }, audio },
    { video: true, audio: false },
  ];
  if (!hadStream && !warm) camMsg('Starting camera…');
  let stream = warm, lastErr = null;
  if (warm) camLog('camera still running');
  for (let i = 0; i < tries.length && !stream; i++) {
    try { camLog('request ' + (i + 1)); stream = await withTimeout(navigator.mediaDevices.getUserMedia(tries[i]), 12000, 'Camera request'); }
    catch (e) {
      lastErr = e; camLog((e.name || 'Error') + (e.message ? ': ' + e.message : ''));
      if (e.name === 'NotAllowedError') break;          // permission refused: retrying won't help
      if (i === 0 && CAM.lensId && /Overconstrained|NotFound/.test(e.name)) CAM.lensId = null;
    }
  }
  if (!CAM.el) { if (stream) stream.getTracks().forEach(t => t.stop()); CAM.starting = false; return; }
  if (!stream) {
    CAM.starting = false; CAM.err = lastErr ? (lastErr.name + (lastErr.message ? ': ' + lastErr.message : '')) : 'unknown';
    camMsg(lastErr && lastErr.name === 'NotAllowedError'
      ? 'Camera access is blocked for this app.<br>On iPhone: Settings → Apps → Safari → Camera → Allow, then reopen the app.'
      : 'The camera couldn’t start.<br><small>' + esc(CAM.err) + '</small>', true);
    renderDiag(); return;
  }
  if (CAM.mode === 'video') ensureAudio();
  CAM.stream = stream; CAM.track = stream.getVideoTracks()[0];
  CAM.label = CAM.track.label || '';
  camLog('got ' + (CAM.label || 'camera'));
  if (!CAM.track._sdEnd) { CAM.track._sdEnd = true; CAM.track.addEventListener('ended', () => { camLog('track ended'); if (CAM.el && CAM.track && !document.hidden && !CAM.starting) startStream(); }); }
  if (!v._fit) { v._fit = true; v.addEventListener('resize', () => { fitViewfinder(); }); }
  v.srcObject = stream;
  const p = v.play(); if (p && p.catch) p.catch(e => camLog('play: ' + e.name));
  // Wait for real frames, but never hang: after 4 s offer a tap-to-start (iOS sometimes wants a tap).
  const ok = await new Promise(res => {
    if (v.videoWidth && !v.paused) return res(true);
    const done = r => { v.removeEventListener('playing', on); v.removeEventListener('loadeddata', on); clearTimeout(t); res(r); };
    const on = () => { if (v.videoWidth) done(true); };
    v.addEventListener('playing', on); v.addEventListener('loadeddata', on);
    const t = setTimeout(() => done(!!v.videoWidth && !v.paused), 4000);
  });
  CAM.starting = false;
  if (!CAM.el) return;
  if (!ok && warm) { camLog('warm camera gave no picture'); stopTracks(); startStream(); return; }
  if (!ok) { camLog('waiting for tap'); camMsg('Tap to start the camera', false, true); }
  else camMsg(null);
  await findLenses();
  readCaps();
  CAM.torch = false; applyFlash();
  const { min, max } = zoomLimits();
  CAM.zoom = Math.min(max, Math.max(min, CAM.zoom || 1));
  if (!digitalAllowed() && !CAM.native) CAM.zoom = lensBase();   // video shows exactly the lens in use
  applyZoom(); fitViewfinder(); camUpdate(); hideFreeze();
  if (CAM.again) { CAM.again = false; startStream(); return; }
  if (CAM.virt && CAM.lensId === CAM.virt.id && !CAM.native) {          // combined camera without zoom control: use separate lenses
    camLog('multi-camera has no zoom control'); CAM.virtBad = true; S.settings.camVirtId = null; saveSettings();
    CAM.lensId = (lensOfKind('wide') || {}).id || null; startStream(); return;
  }
  if (CAM.virt && !CAM.virtBad && CAM.lensId !== CAM.virt.id && !CAM.rec) {
    camLog('switching to multi-camera'); CAM.lensId = CAM.virt.id; S.settings.camVirtId = CAM.virt.id; saveSettings(); startStream(); return;
  }
  // 1.12.0: opened at a kept zoom that belongs on another lens (phones without the combined camera)
  if (CAM.fixLens) { CAM.fixLens = false; const want = lensFor(CAM.zoom); if (want && want !== CAM.lensId && !CAM.rec) { switchLens(want); return; } }
}
/* ---------- 1.12.0: keep the camera running for a short while after it closes ----------
   Opening the camera is the slowest step (iOS takes about a second). After Done or a full batch, the camera keeps running
   for 45 seconds with nothing on screen, so "Take another" or the Photo button opens it instantly. iOS shows its green
   camera dot meanwhile. It's released at once if the app goes to the background or the iPhone camera is used. */
const WARM_MS = 45000;
function keepWarm() {
  dropWarm();
  if (CAM.torch && CAM.track) CAM.track.applyConstraints({ advanced: [{ torch: false }] }).catch(() => {});
  CAM.torch = false;
  CAM.warm = { stream: CAM.stream, mode: CAM.mode, lensId: CAM.lensId };
  CAM.stream = null; CAM.track = null;
  CAM.warmT = setTimeout(dropWarm, WARM_MS);
}
function dropWarm() {
  clearTimeout(CAM.warmT);
  if (CAM.warm) { CAM.warm.stream.getTracks().forEach(t => t.stop()); CAM.warm = null; }
}
function takeWarm() {
  const w = CAM.warm; clearTimeout(CAM.warmT); CAM.warm = null;
  if (!w) return null;
  const t = w.stream.getVideoTracks()[0];
  if (t && t.readyState === 'live' && w.mode === CAM.mode && w.lensId === CAM.lensId) return w.stream;
  w.stream.getTracks().forEach(x => x.stop());
  return null;
}
document.addEventListener('visibilitychange', () => { if (document.hidden) dropWarm(); });
async function findLenses() {
  try {
    if (!CAM.lenses.length) {
      const devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
      camLog(devs.length + ' cameras');
      CAM.allCams = devs.map(d => d.label || '(unnamed)');
      const pick = (re, kind) => { const d = devs.find(x => re.test(x.label)); return d ? { id: d.deviceId, kind, name: d.label } : null; };
      const L = [pick(/back.*ultra ?wide/i, 'ultra'), pick(/^back camera$/i, 'wide'), pick(/back.*telephoto/i, 'tele')].filter(Boolean);
      CAM.lenses = L.some(l => l.kind === 'wide') ? L : [];
      const v = pick(/back triple camera/i, 'virt') || pick(/back dual wide camera/i, 'virt') || pick(/back dual camera/i, 'virt');
      CAM.virt = v ? { ...v, hasUltra: /triple|dual wide/i.test(v.name) } : null;
    }
    if (CAM.virt && (CAM.track.getSettings && CAM.track.getSettings().deviceId === CAM.virt.id || CAM.label === CAM.virt.name)) { CAM.lensId = CAM.virt.id; return; }
    // Work out which lens is actually open (by id, then by name). Never force a restart just to find out.
    const st = CAM.track && CAM.track.getSettings ? CAM.track.getSettings() : {};
    const cur = CAM.lenses.find(l => l.id === st.deviceId) || CAM.lenses.find(l => l.name === CAM.label);
    CAM.lensId = cur ? cur.id : null;
  } catch (e) { camLog('lenses: ' + e.name); CAM.lenses = []; }
}
function readCaps() {
  let caps = {};
  try { caps = CAM.track && CAM.track.getCapabilities ? CAM.track.getCapabilities() : {}; } catch (_) {}
  CAM.caps = caps;
  CAM.native = caps.zoom && caps.zoom.max > caps.zoom.min ? { min: caps.zoom.min, max: Math.min(caps.zoom.max, 100) } : null;
  const st = CAM.track && CAM.track.getSettings ? CAM.track.getSettings() : {};
  CAM.res = st.width && st.height ? `${Math.max(st.width, st.height)}×${Math.min(st.width, st.height)}` : '';
  camLog('ready' + (caps.torch ? ' · flash' : ''));
}
function fitViewfinder() {
  if (!CAM.el) return;
  const v = $('.cam-view', CAM.el), stage = $('.cam-stage', CAM.el), vf = $('.cam-vf', CAM.el);
  let vw = v.videoWidth || 3, vh = v.videoHeight || 4;
  if (CAM.pageAngle) [vw, vh] = [vh, vw];                         // page rotated: the landscape feed is shown turned back
  const W = stage.clientWidth, H = stage.clientHeight; if (!W || !H) return;
  const ar = vw / vh; let w = W, h = W / ar;
  if (h > H) { h = H; w = H * ar; }
  vf.style.width = Math.round(w) + 'px'; vf.style.height = Math.round(h) + 'px';
  // when the picture runs behind the bottom controls (video), lift the zoom buttons above them
  // (layout sizes, so this is right even when the camera screen is turned back after iOS rotates the page)
  const behind = CAM.mode === 'video', ctrlTop = behind ? H - $('.cam-bottom', CAM.el).offsetHeight : H;
  vf.style.setProperty('--lift', Math.max(0, Math.round((H + h) / 2 - ctrlTop)) + 'px');
  // when the page is rotated the <video> itself is turned 90°, so give it the swapped size
  if (CAM.pageAngle) { v.style.width = Math.round(h) + 'px'; v.style.height = Math.round(w) + 'px'; v.style.left = Math.round((w - h) / 2) + 'px'; v.style.top = Math.round((h - w) / 2) + 'px'; }
  else { v.style.width = v.style.height = v.style.left = v.style.top = ''; }
  const fz = $('.cam-freeze', CAM.el); if (fz) ['width', 'height', 'left', 'top'].forEach(p => fz.style[p] = v.style[p]);
}
function centerModes() {
  if (!CAM.el) return;
  const trk = $('.cam-modes-track', CAM.el), sel = trk.querySelector(`[data-v="${CAM.mode}"]`);
  if (!sel || !trk.offsetParent) return;                       // hidden: measure later
  trk.style.transform = `translateX(${-(sel.offsetLeft + sel.offsetWidth / 2)}px)`;
}


/* ---------- rotation: like the iPhone Camera, the layout stays put and the controls turn upright ----------
   CAM.rot = how far to turn the controls (0, 90 or -90). It comes from the motion sensor when the screen is
   locked in portrait, or from the page itself when iOS rotates it (rotation lock off). */
function camRotInit() {
  CAM.rot = 0; CAM.pageAngle = 0;
  const askMotion = typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function';
  if (askMotion && !CAM.motionOK) {
    // must be asked straight from the tap that opened the camera
    DeviceMotionEvent.requestPermission().then(r => { CAM.motionOK = r === 'granted'; camLog('motion: ' + r); }).catch(e => camLog('motion: ' + e.name));
  }
  startMotion();   // listens either way; events only arrive once iOS allows motion access
  window.addEventListener('resize', camPageLayout); window.addEventListener('orientationchange', camPageLayout);
  camPageLayout();
}
function startMotion() { if (!CAM.motionOn) { CAM.motionOn = true; window.addEventListener('devicemotion', onMotion); } }
function stopMotion() {
  window.removeEventListener('devicemotion', onMotion); CAM.motionOn = false;
  window.removeEventListener('resize', camPageLayout); window.removeEventListener('orientationchange', camPageLayout);
}
function onMotion(e) {
  if (!CAM.el || CAM.pageAngle) return;                       // page already rotated by iOS: use that instead
  const g = e.accelerationIncludingGravity; if (!g || g.x == null) return;
  const x = g.x, y = g.y, z = g.z || 0;
  if (Math.abs(z) > 8.3) return;                               // lying flat: keep the last orientation
  let want = CAM.rot;
  if (Math.abs(x) > 5.5 && Math.abs(x) > Math.abs(y) * 1.4) want = x < 0 ? 90 : -90;  // iOS: gravity along −x = top of phone to the left
  else if (y < -5.5 && Math.abs(y) > Math.abs(x) * 1.4) want = 0;
  if (want === CAM.rot) { clearTimeout(CAM.rotT); CAM.rotWant = null; return; }
  if (CAM.rotWant !== want) { CAM.rotWant = want; clearTimeout(CAM.rotT); CAM.rotT = setTimeout(() => setRot(want), 220); }
}
function setRot(r) {
  CAM.rotWant = null; if (!CAM.el || r === CAM.rot) return;
  CAM.rot = r; CAM.el.style.setProperty('--rot', r + 'deg');
  CAM.el.classList.toggle('rot-l', r === 90); CAM.el.classList.toggle('rot-r', r === -90);
}
// When iOS rotates the whole page, turn the camera screen back so it looks exactly as before,
// keep the picture upright, and turn the controls — the same result as with rotation lock on.
function camPageLayout() {
  if (!CAM.el) return;
  const land = innerWidth > innerHeight;
  const o = typeof window.orientation === 'number' ? window.orientation : (screen.orientation ? (screen.orientation.angle === 270 ? -90 : screen.orientation.angle) : 90);
  const a = land ? (o === -90 ? -90 : 90) : 0;
  CAM.pageAngle = a;
  const el = CAM.el;
  if (a) {
    el.style.width = innerHeight + 'px'; el.style.height = innerWidth + 'px';
    el.style.left = '50%'; el.style.top = '50%'; el.style.right = 'auto'; el.style.bottom = 'auto';
    el.style.transform = `translate(-50%, -50%) rotate(${-a}deg)`;
  } else {
    el.style.width = el.style.height = el.style.left = el.style.top = el.style.right = el.style.bottom = el.style.transform = '';
  }
  el.classList.toggle('page-rot', !!a);
  setRot(a); setViewTransform(); fitViewfinder();
}
// How much to turn a captured frame so it comes out upright. Not needed when iOS rotated the page
// (the camera feed is already landscape then).
// Turn a finger movement measured on the screen into the camera screen's own directions
// (they differ when iOS has rotated the page and the camera screen is turned back).
function toCamAxes(dx, dy) {
  const a = (CAM.pageAngle || 0) * Math.PI / 180; if (!a) return [dx, dy];
  return [dx * Math.cos(a) - dy * Math.sin(a), dx * Math.sin(a) + dy * Math.cos(a)];
}
function captureRotation() { return CAM.pageAngle ? 0 : -(CAM.rot || 0); }
// Video held sideways (with rotation lock on): draw each frame turned onto a canvas and record that.
function rotatedVideoTrack(r) {
  const v = $('.cam-view', CAM.el), c = document.createElement('canvas');
  if (!c.captureStream || !v.videoWidth) return null;
  const w = v.videoWidth, h = v.videoHeight; c.width = h; c.height = w;
  const g = c.getContext('2d');
  const draw = () => { g.save(); g.translate(h / 2, w / 2); g.rotate(r * Math.PI / 180); g.drawImage(v, -w / 2, -h / 2, w, h); g.restore(); CAM.rotRaf = requestAnimationFrame(draw); };
  draw();
  try { const st = c.captureStream(30); CAM.rotTrack = st.getVideoTracks()[0]; return CAM.rotTrack; } catch (_) { cancelAnimationFrame(CAM.rotRaf); return null; }
}
function stopRotatedTrack() { cancelAnimationFrame(CAM.rotRaf); if (CAM.rotTrack) { CAM.rotTrack.stop(); CAM.rotTrack = null; } }

/* ---------- zoom wheel (like the iPhone's dial) ---------- */
const DIAL = { degPerOctave: 30, R: 0, H: 84 };
function zAngle(z) { return Math.log2(z) * DIAL.degPerOctave; }
function drawDial() {
  const dial = $('.cam-dial', CAM.el), svg = $('.cam-dial-svg', CAM.el), vf = $('.cam-vf', CAM.el);
  const W = vf.clientWidth || 360, H = DIAL.H, R = Math.max(150, Math.min(220, W * 0.5)), cx = W / 2, cy = 32 + R;
  DIAL.R = R; DIAL.degPerOctave = (96 / R) * 180 / Math.PI;     // ~96 px of finger travel per doubling
  const { min, max } = zoomLimits();
  const ticks = [];
  const add = (from, to, step) => { for (let z = from; z <= to + 1e-9; z = Math.round((z + step) * 1000) / 1000) if (z >= min - 1e-9 && z <= max + 1e-9) ticks.push(z); };
  add(0.5, 1, 0.1); add(1.1, 2, 0.1); add(2.25, 5, 0.25); add(5.5, 10, 0.5); add(11, 20, 1); add(22, 50, 2);
  const tf = lensOfKind('tele') ? teleFactor() : null;
  const majors = [...new Set([0.5, 1, 2, tf, 5, 10, 25, 50].filter(z => z && z >= min - 1e-9 && z <= max + 1e-9))];
  if (tf && !ticks.some(z => Math.abs(z - tf) < 1e-6)) ticks.push(tf);
  const pt = (deg, r) => { const a = deg * Math.PI / 180; return [cx + r * Math.sin(a), cy - r * Math.cos(a)]; };
  let g = '';
  for (const z of ticks) {
    const major = majors.some(m => Math.abs(m - z) < 1e-6);
    const [x1, y1] = pt(zAngle(z), R), [x2, y2] = pt(zAngle(z), R - (major ? 9 : 5));
    g += `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" class="${major ? 'mj' : 'mn'}"/>`;
  }
  for (const z of majors) {
    const [x, y] = pt(zAngle(z), R - 18);
    g += `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" transform="rotate(${zAngle(z).toFixed(2)} ${x.toFixed(1)} ${y.toFixed(1)})">${z < 1 ? '.5' : (Math.round(z * 10) / 10) + '×'}</text>`;
  }
  // value on top, then the pointer, then the ticks: nothing overlaps
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('width', W); svg.setAttribute('height', H);
  svg.innerHTML = `<text class="val" x="${cx}" y="11"></text><path d="M${cx - 5} 21 L${cx + 5} 21 L${cx} 29 Z" class="ptr"/><g class="cam-dial-g" style="transform-origin:${cx}px ${cy}px">${g}</g>`;
  dial.dataset.key = `${W}|${min}|${max}|${tf}`;
}
function showDial() {
  if (!CAM.el) return;
  const { min, max } = zoomLimits(); if (max - min < 0.05) return;
  const dial = $('.cam-dial', CAM.el), key = `${$('.cam-vf', CAM.el).clientWidth}|${min}|${max}|${lensOfKind('tele') ? teleFactor() : null}`;
  if (dial.dataset.key !== key) drawDial();
  clearTimeout(DIAL.hideT); dial.hidden = false; dial.classList.add('on'); CAM.el.classList.add('dialing');
  updateDial();
}
function updateDial() {
  const dial = CAM.el && $('.cam-dial', CAM.el); if (!dial || dial.hidden) return;
  const g = dial.querySelector('.cam-dial-g'); if (g) g.style.transform = `rotate(${-zAngle(CAM.zoom)}deg)`;
  const t = dial.querySelector('text.val'); if (t) t.textContent = fmtZoom(CAM.zoom);
}
function hideDialSoon() {
  clearTimeout(DIAL.hideT);
  DIAL.hideT = setTimeout(() => { if (!CAM.el) return; const d = $('.cam-dial', CAM.el); d.classList.remove('on'); CAM.el.classList.remove('dialing'); setTimeout(() => { if (!d.classList.contains('on')) d.hidden = true; }, 200); }, 1800);
}

/* ---------- zoom ---------- */
function applyZoom() {
  if (!CAM.el) return;
  const base = lensBase();
  const rel = Math.max(1, CAM.zoom / base);
  const v = $('.cam-view', CAM.el);
  if (CAM.native) {
    const nz = onVirtual() ? CAM.zoom * zMul() : rel;
    CAM.zWant = Math.min(CAM.native.max, Math.max(CAM.native.min, nz)); pushZoom();
  }
  setViewTransform();
  renderZoomRow(); updateDial();
}
// 1.12.0: one zoom change at a time. During a pinch, the newest level waits for the previous change to finish, instead of
// queuing dozens of changes that iOS works through one by one (the lag felt while zooming).
function pushZoom() {
  const t = CAM.track; if (!t || CAM.zBusy || CAM.zWant == null) return;
  const z = CAM.zWant; CAM.zWant = null; CAM.zBusy = true;
  t.applyConstraints({ advanced: [{ zoom: z }] }).catch(() => {}).then(() => { CAM.zBusy = false; pushZoom(); });
}
function digitalFactor() { return digitalAllowed() ? Math.max(1, CAM.zoom / nativeTop()) : 1; }
// The video element's transform: digital zoom, plus turning the picture back upright if iOS rotated the page.
function setViewTransform() {
  if (!CAM.el) return;
  const d = digitalFactor(), a = CAM.pageAngle || 0;
  const t = (a ? `rotate(${a}deg) ` : '') + (d > 1.001 ? `scale(${d})` : '');
  $('.cam-view', CAM.el).style.transform = t; $('.cam-freeze', CAM.el).style.transform = t;
}
function zoomPresets() {
  const ultra = lensOfKind('ultra') || (onVirtual() && zoomLimits().min <= 0.51), tele = lensOfKind('tele') || (onVirtual() && /triple|dual camera/i.test(CAM.virt.name));
  const P = [];
  if (ultra) P.push({ z: 0.5, label: '.5' });
  P.push({ z: 1, label: '1' });
  if (CAM.native || digitalAllowed()) { if (!tele || teleFactor() > 2) P.push({ z: 2, label: '2' }); }
  if (tele && teleFactor() <= zoomLimits().max + 0.01) P.push({ z: teleFactor(), label: String(teleFactor()) });
  return P;
}
function renderZoomRow() {
  const row = CAM.el && $('.cam-zoomrow', CAM.el); if (!row) return;
  const P = zoomPresets();
  let active = 0; P.forEach((p, i) => { if (CAM.zoom >= p.z - 0.001) active = i; });
  row.innerHTML = P.map((p, i) => `<button data-cam="zoom" data-i="${i}" class="${i === active ? 'on' : ''}" aria-pressed="${i === active}" ${CAM.rec && lensFor(p.z) !== CAM.lensId ? 'disabled' : ''}>${i === active ? fmtZoom(CAM.zoom) : p.label}</button>`).join('');
  row.hidden = P.length < 2;
}
// Move to a zoom level; changes lens automatically when the level belongs on another lens.
// During a gesture the lens change waits until the finger pauses, so the picture doesn't keep restarting.
function setZoom(z, { gesture = false } = {}) {
  const { min, max } = zoomLimits();
  CAM.zoom = Math.min(max, Math.max(min, z));
  applyZoom();
  const want = lensFor(CAM.zoom);
  clearTimeout(CAM.lensT);
  if (want && want !== CAM.lensId && !CAM.rec) {
    if (gesture) CAM.lensT = setTimeout(() => switchLens(want), 220);
    else switchLens(want);
  }
}
async function switchLens(id) {
  if (!CAM.el || CAM.rec || id === CAM.lensId) return;
  CAM.lensId = id;
  await startStream();
  // a gesture may have kept going while the lens opened
  const want = lensFor(CAM.zoom); if (want !== CAM.lensId && !CAM.starting) switchLens(want);
}
function endZoomGesture() {
  clearTimeout(CAM.lensT);
  if (!digitalAllowed() && !CAM.native) {            // video: snap to the lens the zoom landed on
    const w = lensFor(CAM.zoom), l = lensById(w);
    CAM.zoom = lensFactor(l);
  }
  setZoom(CAM.zoom); hideDialSoon();
}
function setPinchZoom(z) {
  // Stick at each lens stop for a short stretch of finger travel, like the iPhone's zoom dial.
  let stop = null;
  for (const p of zoomPresets()) if (Math.abs(Math.log2(z / p.z)) < 0.14) { z = p.z; stop = p.z; break; }
  if (stop !== null && CAM._lastStop !== stop) haptic();
  CAM._lastStop = stop;
  setZoom(z, { gesture: true }); showDial();
}
// A light haptic tick. iOS 18+ gives one when a switch toggles; older iOS simply does nothing.
function haptic() {
  try {
    if (!CAM.hapt) {
      const l = document.createElement('label'); l.setAttribute('aria-hidden', 'true');
      l.style.cssText = 'position:fixed;left:-200px;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
      const i = document.createElement('input'); i.type = 'checkbox'; i.setAttribute('switch', ''); i.tabIndex = -1;
      l.appendChild(i); document.body.appendChild(l); CAM.hapt = l;
    }
    CAM.hapt.click();
  } catch (_) {}
  try { if (navigator.vibrate) navigator.vibrate(8); } catch (_) {}
}
// Turning the wheel: drag left to zoom in. Works on the zoom buttons and anywhere on the wheel itself.
function bindWheelDrag(el, opts = {}) {
  let sx = null, z0 = 1, moved = false, pid = null;
  el.addEventListener('pointerdown', e => {
    if (opts.onlyWhenOpen && !CAM.el.classList.contains('dialing')) return;
    e.stopPropagation(); sx = e.clientX; el._sy = e.clientY; z0 = CAM.zoom; moved = !!opts.onlyWhenOpen; pid = e.pointerId;
    if (moved) { try { el.setPointerCapture(pid); } catch (_) {} showDial(); }
  });
  el.addEventListener('pointermove', e => {
    if (sx == null) return;
    const dx = toCamAxes(e.clientX - sx, e.clientY - el._sy)[0]; if (Math.abs(dx) < 6 && !moved) return;
    if (!moved) { try { el.setPointerCapture(pid); } catch (_) {} showDial(); }
    moved = true; e.stopPropagation();
    const pxPerOctave = Math.max(70, (DIAL.R || 400) * DIAL.degPerOctave * Math.PI / 180);
    setPinchZoom(z0 * Math.pow(2, -dx / pxPerOctave));
  });
  const end = e => {
    if (sx == null) return; sx = null; e.stopPropagation();
    if (moved) { el._suppressClick = true; endZoomGesture(); setTimeout(() => el._suppressClick = false, 60); }
  };
  el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end);
}
function bindZoomRowDrag(row) { bindWheelDrag(row); }

/* ---------- viewfinder gestures: pinch to zoom, swipe for mode, press-and-hold to focus ---------- */
function bindViewfinderGestures(vf) {
  const pts = new Map(); let pinch = null, swipe = null, hold = null;
  const dist = () => { const [a, b] = [...pts.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
  vf.addEventListener('pointerdown', e => {
    if (e.target.closest('button')) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); vf.setPointerCapture(e.pointerId);
    if (pts.size === 2) { clearTimeout(hold); swipe = null; pinch = { d: dist(), z: CAM.zoom }; return; }
    swipe = { x: e.clientX, y: e.clientY, t: Date.now() };
    clearTimeout(hold);
    hold = setTimeout(() => { swipe = null; pressFocus(e.clientX, e.clientY, true); }, 550);
  });
  vf.addEventListener('pointermove', e => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && pts.size === 2) { setPinchZoom(pinch.z * dist() / pinch.d); return; }
    if (swipe && Math.hypot(e.clientX - swipe.x, e.clientY - swipe.y) > 10) clearTimeout(hold);
  });
  const up = e => {
    if (!pts.has(e.pointerId)) return;
    const p = pts.get(e.pointerId); pts.delete(e.pointerId); clearTimeout(hold);
    if (pinch) { if (pts.size < 2) { pinch = null; endZoomGesture(); } return; }
    if (swipe && e.type === 'pointerup') {
      const [dx, dy] = toCamAxes(p.x - swipe.x, p.y - swipe.y), dt = Date.now() - swipe.t;
      if (Math.abs(dx) > 50 && Math.abs(dy) < 60 && dt < 600 && !CAM.rec) switchMode(dx > 0 ? 'video' : 'photo');
      else if (Math.abs(dx) < 10 && Math.abs(dy) < 10 && dt < 400) pressFocus(p.x, p.y, false);
    }
    swipe = null;
  };
  vf.addEventListener('pointerup', up); vf.addEventListener('pointercancel', up);
}
function focusSupported() {
  const c = CAM.caps || {};
  return !!(c.focusMode && c.focusMode.length && (c.pointsOfInterest || c.focusMode.includes('single-shot') || c.focusMode.includes('manual')));
}
async function pressFocus(x, y, lock) {
  if (!CAM.el || !CAM.track) return;
  const vf = $('.cam-vf', CAM.el), r = vf.getBoundingClientRect();
  if (!focusSupported()) {
    if (lock && !CAM.focusTold) { CAM.focusTold = true; toast('iPhone doesn’t let web apps lock focus — the camera keeps focusing automatically'); }
    return;
  }
  const sq = $('.cam-focus', CAM.el);
  sq.style.left = (x - r.left) + 'px'; sq.style.top = (y - r.top) + 'px';
  sq.hidden = false; sq.classList.remove('go'); void sq.offsetWidth; sq.classList.add('go');
  const poi = [{ x: Math.min(1, Math.max(0, (x - r.left) / r.width)), y: Math.min(1, Math.max(0, (y - r.top) / r.height)) }];
  const c = CAM.caps.focusMode;
  try {
    await CAM.track.applyConstraints({ advanced: [{ pointsOfInterest: poi, focusMode: c.includes('single-shot') ? 'single-shot' : 'continuous' }] });
    if (lock && c.includes('manual')) {
      setTimeout(() => CAM.track && CAM.track.applyConstraints({ advanced: [{ focusMode: 'manual' }] }).catch(() => {}), 600);
      CAM.focusLocked = true; $('.cam-lock', CAM.el).hidden = false;
    } else if (CAM.focusLocked) unlockFocus();
  } catch (_) {}
  if (!lock) setTimeout(() => { if (!CAM.focusLocked && CAM.el) sq.hidden = true; }, 1200);
}
function unlockFocus() {
  CAM.focusLocked = false;
  if (CAM.el) { $('.cam-lock', CAM.el).hidden = true; $('.cam-focus', CAM.el).hidden = true; }
  if (CAM.track && CAM.caps && CAM.caps.focusMode && CAM.caps.focusMode.includes('continuous')) CAM.track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
}

/* ---------- controls ---------- */
function camCtxHTML() {
  const { unit, component } = ctx(); const d = batch && batch.defectId ? condById(batch.defectId) : null;
  const it = curItem();
  return `<b>${esc(unit)}</b> · ${esc(component)}${it ? ' · ' + esc(itemLabel(unit, component, it)) : ''}${d ? `<br><span>${esc(d.label)}</span>` : ''}<br>${geoStatusHTML()}`;
}
function camUpdate() {
  if (!CAM.el) return;
  const n = batchCount(), N = batchSize();
  $('.cam-ctx', CAM.el).innerHTML = camCtxHTML();
  $('.cam-batch .n', CAM.el).textContent = n; $('.cam-batch .of', CAM.el).textContent = 'of ' + N;
  $('.cam-batch', CAM.el).style.setProperty('--p', Math.min(1, n / N));
  CAM.el.classList.toggle('is-video', CAM.mode === 'video');
  CAM.el.classList.toggle('is-rec', !!CAM.rec);
  CAM.el.querySelectorAll('[data-cam="mode"]').forEach(b => b.setAttribute('aria-checked', b.dataset.v === CAM.mode));
  requestAnimationFrame(centerModes);
  $('[data-cam="shoot"]', CAM.el).setAttribute('aria-label', CAM.mode === 'video' ? (CAM.rec ? 'Stop recording' : 'Start recording') : 'Take photo');
  const tb = $('[data-cam="torch"]', CAM.el), fm = flashMode();
  tb.innerHTML = fm === 'on' ? ICON.torch : fm === 'flash' ? ICON.flashOn : ICON.flashOff;
  tb.setAttribute('aria-label', 'Flash: ' + FLASH_LABEL[fm]);
  tb.classList.toggle('on', fm === 'on'); tb.classList.toggle('auto', fm === 'flash');
  tb.classList.toggle('na', !!CAM.track && !(CAM.caps && CAM.caps.torch));
  const nb = $('[data-cam="night"]', CAM.el), ns = S.settings.night || 0;
  nb.hidden = CAM.mode === 'video' || !!CAM.rec; nb.classList.toggle('on', !!ns); $('.cam-night-s', nb).textContent = ns ? ns + 's' : '';
  nb.setAttribute('aria-label', 'Night mode: ' + (ns ? ns + ' seconds' : 'off'));
  renderPop();
  const opts = $('.cam-opts', CAM.el), ch = $('.cam-chev', CAM.el);
  opts.hidden = !CAM.optsOpen || !!CAM.rec; $('.cam-modes', CAM.el).style.visibility = CAM.rec ? 'hidden' : '';
  if (CAM.optsOpen) renderDiag();
  const tl = $('.cam-tele', CAM.el); tl.hidden = !lensOfKind('tele');
  if (!tl.hidden) tl.querySelector('select').value = String(teleFactor());
  ch.innerHTML = CAM.optsOpen ? ICON.chevUp : ICON.chevDown; ch.setAttribute('aria-expanded', CAM.optsOpen); ch.hidden = !!CAM.rec;
  $('.cam-timer', CAM.el).hidden = !CAM.rec;
  CAM.el.querySelectorAll('[data-cam="native"],[data-cam="done"]').forEach(x => x.disabled = !!CAM.rec);
  CAM.el.querySelectorAll('[data-bs="-1"]').forEach(b => b.disabled = !!CAM.rec || batchSize() <= 1);
  CAM.el.querySelectorAll('[data-bs="1"]').forEach(b => b.disabled = !!CAM.rec || batchSize() >= 10);
  const last = batch && batch.photos[batch.photos.length - 1], lb = $('.cam-last', CAM.el);
  if (CAM.pendingThumb) lb.style.backgroundImage = `url("${CAM.pendingThumb}")`;   // 1.12.0: the newest shot shows at once, before it's saved
  else if (last) thumbSrc(last.id).then(u => { if (u && CAM.el && !CAM.pendingThumb) lb.style.backgroundImage = `url("${u}")`; }); else lb.style.backgroundImage = '';
  lb.classList.toggle('has', !!last || !!CAM.pendingThumb);
  renderZoomRow();
}
function camMsg(html, withActions, tapToPlay) {
  const m = CAM.el && $('.cam-msg', CAM.el); if (!m) return;
  if (!html) { m.hidden = true; m.innerHTML = ''; return; }
  m.hidden = false;
  m.innerHTML = tapToPlay
    ? `<button class="cam-pill cam-play" data-cam="play">${html}</button>`
    : `<p>${html}</p>${withActions ? '<div class="cam-msg-acts"><button class="cam-pill" data-cam="retry">Try again</button><button class="cam-pill" data-cam="native">Use iPhone camera</button></div>' : ''}`;
}
/* ---------- 1.12.0: flash — Off / Flash (lights for each photo) / Always on ----------
   iOS lets a web app switch the iPhone's light on and off (the torch), not fire a real flash. "Flash" turns the light on,
   gives the camera a moment to adjust its exposure, takes the photo, and turns the light off again. In Video, it lights
   while recording. "Always on" keeps the light on while the camera is open. */
const FLASH_LABEL = { off: 'Off', flash: 'Flash', on: 'Always on' };
const FLASH_NOTE = { off: 'The light stays off.', flash: 'The light comes on for a moment as each photo is taken (in Video, while recording).', on: 'The light stays on while the camera is open.' };
const FLASH_SETTLE_MS = 600;   // time for the camera's exposure to catch up with the light
function flashMode() { return FLASH_LABEL[S.settings.flash] ? S.settings.flash : 'off'; }
function applyFlash() {
  const fm = flashMode();
  const lit = fm === 'on' || !!CAM.flashing || (fm === 'flash' && !!CAM.rec);
  if (!CAM.track) { CAM.torch = false; return; }
  if (lit === CAM.torch) { camUpdate(); return; }
  setTorch(lit, true);
}
function renderPop() {
  const pop = CAM.el && $('.cam-pop', CAM.el); if (!pop) return;
  if (!CAM.popOpen || CAM.rec) { pop.hidden = true; pop.innerHTML = ''; return; }
  pop.hidden = false;
  if (CAM.popOpen === 'flash') {
    const fm = flashMode();
    pop.innerHTML = `<div class="cam-pop-h">Flash</div><div class="cam-pop-row">${['off', 'flash', 'on'].map(k => `<button data-cam="flashset" data-v="${k}" aria-pressed="${fm === k}">${FLASH_LABEL[k]}</button>`).join('')}</div><div class="cam-pop-note">${FLASH_NOTE[fm]}</div>`;
  } else {
    const n = S.settings.night || 0;
    pop.innerHTML = `<div class="cam-pop-h">Night mode</div><div class="cam-pop-row">${[0, 1, 2, 3].map(k => `<button data-cam="nightset" data-v="${k}" aria-pressed="${n === k}">${k ? k + ' s' : 'Off'}</button>`).join('')}</div>
      <div class="cam-pop-note">${n ? `Each photo takes ${n} second${n > 1 ? 's' : ''}. Hold the phone still (lean it on something if you can) until the bar fills.` : 'For dark places: the camera combines many frames over 1–3 seconds into one brighter, cleaner photo.'}</div>`;
  }
}
function closePop() { if (CAM.popOpen) { CAM.popOpen = null; renderPop(); } }
function setTorch(on, quiet) {
  CAM.torch = on;
  if (CAM.track) CAM.track.applyConstraints({ advanced: [{ torch: on }] }).catch(() => { if (!quiet) toast('Flashlight not available on this lens'); });
  camUpdate();
}
// Switch Photo/Video on the running camera: change the picture shape (4:3 photo, 16:9 video) in place
// and add/remove the microphone — no camera restart. Falls back to reopening only if iOS refuses.
async function switchMode(m) {
  if (m === CAM.mode || CAM.rec) return;
  if (m === 'video' && !pickRecMime()) { toast('Video recording isn’t supported here — use the iPhone camera'); return; }
  CAM.mode = m; camUpdate();
  if (!CAM.track) return startStream();
  const q = VQ[S.settings.vidQ] || VQ['1080'];
  const size = m === 'video' ? { width: { ideal: q.w }, height: { ideal: q.h }, frameRate: { ideal: 30 } } : { width: { ideal: 4032 }, height: { ideal: 3024 } };
  try { await CAM.track.applyConstraints(size); camLog('mode ' + m + ' in place'); }
  catch (e) { camLog('mode change needs restart: ' + e.name); return startStream(); }
  if (m === 'video') ensureAudio(); else dropAudio();
  readCaps(); const { min, max } = zoomLimits(); CAM.zoom = Math.min(max, Math.max(min, CAM.zoom));
  if (!digitalAllowed() && !CAM.native) setZoom(lensBase()); else applyZoom();
  camUpdate(); requestAnimationFrame(fitViewfinder);
}
async function ensureAudio() {
  if (CAM.audio && CAM.audio.readyState === 'live') return;
  try { const a = await navigator.mediaDevices.getUserMedia({ audio: true, video: false }); CAM.audio = a.getAudioTracks()[0]; if (!CAM.el || CAM.mode !== 'video') dropAudio(); }
  catch (e) { CAM.audio = null; toast('Recording without sound — microphone not allowed'); }
}
function dropAudio() { if (CAM.audio) { CAM.audio.stop(); CAM.audio = null; } }
async function onCamClick(e) {
  if (CAM.popOpen && !e.target.closest('.cam-pop, [data-cam="torch"], [data-cam="night"]')) closePop();
  const b = e.target.closest('[data-cam]'); if (!b || b.disabled) return;
  const a = b.dataset.cam;
  if (a === 'shoot') return CAM.mode === 'video' ? toggleRecord() : snapPhoto();
  if (a === 'done') return closeCamera(true, true);
  if (a === 'retry' || a === 'restart') { CAM.optsOpen = false; camUpdate(); return startStream(); }
  if (a === 'play') { const v = $('.cam-view', CAM.el); try { await v.play(); } catch (err) { camLog('tap play: ' + err.name); } if (v.videoWidth && !v.paused) camMsg(null); else startStream(); return; }
  if (a === 'opts') { CAM.optsOpen = !CAM.optsOpen; CAM.popOpen = null; return camUpdate(); }
  if (a === 'night') {   // 1.12.1: each tap moves to the next setting: Off → 1 s → 2 s → 3 s → Off
    S.settings.night = ((S.settings.night || 0) + 1) % 4; saveSettings();
    toast(S.settings.night ? `Night mode: ${S.settings.night} s · hold still for each photo` : 'Night mode: Off'); return camUpdate();
  }
  if (a === 'flashset') { S.settings.flash = b.dataset.v; saveSettings(); applyFlash(); return camUpdate(); }
  if (a === 'nightset') { S.settings.night = +b.dataset.v; saveSettings(); return camUpdate(); }
  if (a === 'mode') return switchMode(b.dataset.v);
  if (a === 'zoom') {
    if ($('.cam-zoomrow', CAM.el)._suppressClick) return;
    const p = zoomPresets()[+b.dataset.i]; if (!p) return;
    return setZoom(p.z);
  }
  if (a === 'torch') {
    if (CAM.track && !(CAM.caps && CAM.caps.torch)) { toast(CAM.lenses.length ? 'Flash isn’t available on this lens — try the 1× lens' : 'Flash isn’t available on this camera'); return; }
    // 1.12.1: each tap moves to the next setting: Off → Flash → Always on → Off
    const order = ['off', 'flash', 'on'];
    S.settings.flash = order[(order.indexOf(flashMode()) + 1) % order.length]; saveSettings(); applyFlash();
    toast('Flash: ' + FLASH_LABEL[S.settings.flash] + (S.settings.flash === 'flash' ? ' (lights for each photo)' : '')); return camUpdate();
  }
  if (a === 'native') {
    S.settings.camera = 'native'; await saveSettings();
    await closeCamera(false); toast('Switched to the iPhone camera (turn Built-in camera back on in the Menu)');
    pendingCapture = { defectId: batch ? batch.defectId : null }; const inp = $('#cam-input'); inp.value = ''; inp.click();
    return;
  }
  if (a === 'last') {   // 1.11.0: look through this batch full screen; a photo taken by mistake can be deleted there
    if (batch && batch.photos.length) previewPhotos(batch.photos.map(x => x.id), batch.photos.length - 1, sessionOpts(batch.photos));
  }
}
function blink() { const f = $('.cam-blink', CAM.el); f.classList.remove('go'); void f.offsetWidth; f.classList.add('go'); }
// 1.12.0: the shutter is ready again as soon as the frame is grabbed. Turning it into a JPEG, making the thumbnail and
// saving it carry on in the background, one photo after another in the order taken (before, each photo had to be fully
// saved before the next could be taken). The thumbnail is made from the frame itself, not by decoding the JPEG again.
function batchCount() { return (batch ? batch.photos.length : 0) + (CAM.pending || 0); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const blobOf = (c, q) => new Promise(r => c.toBlob(r, 'image/jpeg', q));
// Draw part of a picture into a new canvas, turned by r degrees (0 or ±90) and scaled by k.
function drawTurned(src, sx, sy, sw, sh, r, k) {
  const w = Math.max(1, Math.round(sw * k)), h = Math.max(1, Math.round(sh * k)), side = Math.abs(r) === 90;
  const c = document.createElement('canvas'); c.width = side ? h : w; c.height = side ? w : h;
  const g = c.getContext('2d'); if (!g) throw new Error('Out of memory for photos — close other apps');
  g.translate(c.width / 2, c.height / 2); g.rotate(r * Math.PI / 180);
  g.drawImage(src, sx, sy, sw, sh, -w / 2, -h / 2, w, h);
  return c;
}
// the size a photo is kept at: Settings → Photo size, and never over the iPhone browser's 16 MP canvas limit
function keepScale(w, h) { const lim = S.settings.photoMax || 0; return Math.min(1, lim ? lim / Math.max(w, h) : 1, Math.sqrt(CANVAS_MAX_PX / (w * h))); }
async function snapPhoto() {
  if (CAM.busy || !CAM.track) return;
  const v = $('.cam-view', CAM.el); if (!v.videoWidth) return;
  if (batchCount() >= batchSize()) return;          // batch full: its last photos are still being saved
  CAM.busy = true; closePop();
  const night = CAM.mode === 'photo' ? (S.settings.night || 0) : 0;
  const useFlash = flashMode() === 'flash' && !!(CAM.caps && CAM.caps.torch);
  const r = captureRotation();                                      // phone held sideways → landscape photo
  const shotAt = Date.now(), shotGeo = geoFreshFor(shotAt), shotZoom = CAM.zoom, shotLens = CAM.label || '';
  let out = null;
  try {
    if (useFlash) { CAM.flashing = true; applyFlash(); await sleep(FLASH_SETTLE_MS); if (!CAM.el || !CAM.track) return; }
    const d = digitalFactor();
    const sw = Math.round(v.videoWidth / d), sh = Math.round(v.videoHeight / d);
    const sx = Math.round((v.videoWidth - sw) / 2), sy = Math.round((v.videoHeight - sh) / 2);   // digital zoom = centre crop, no upscaling
    if (night) {
      const st = await nightCapture(v, sx, sy, sw, sh, night); if (!st) return;
      blink();
      out = drawTurned(st, 0, 0, st.width, st.height, r, keepScale(st.width, st.height)); st.width = st.height = 0;
    } else {
      blink();
      out = drawTurned(v, sx, sy, sw, sh, r, keepScale(sw, sh));
    }
  } catch (e) { toast('Couldn’t take the photo: ' + (e.message || e)); return; }
  finally {
    if (useFlash) { CAM.flashing = false; applyFlash(); }
    if (!out) CAM.busy = false;
  }
  const tc = drawTurned(out, 0, 0, out.width, out.height, 0, Math.min(1, 480 / Math.max(out.width, out.height)));
  CAM.busy = false;                                                 // ready for the next photo straight away
  CAM.pending = (CAM.pending || 0) + 1; camUpdate();
  const thumbP = blobOf(tc, 0.72).then(tb => {
    tc.width = tc.height = 0;
    if (tb && CAM.el) { const old = CAM.pendingThumb; CAM.pendingThumb = URL.createObjectURL(tb); if (old) setTimeout(() => URL.revokeObjectURL(old), 3000); camUpdate(); }
    return tb;
  });
  const fileP = blobOf(out, 0.92).then(fb => { out.width = out.height = 0; return fb; });
  await camSave(Promise.all([fileP, thumbP]).then(([fb, tb]) => {
    if (!fb) throw new Error('Out of memory for photos — close other apps');
    const f = new File([fb], 'capture.jpg', { type: 'image/jpeg' }); if (tb) f._thumb = tb;
    f._takenAt = shotAt; f._geo = shotGeo; f._zoom = shotZoom; f._lens = shotLens; return f;
  }), true);
}
/* ---------- 1.12.0: Night mode ----------
   iOS doesn't let a web app set a long exposure, so Night mode does what the iPhone's own Night mode does underneath:
   it takes every frame the camera delivers for 1–3 seconds, lines each one up with the first (so small hand movements
   don't blur it), averages them (which removes most of the grain), then brightens the result. A few pixels round the
   edge are trimmed, as far as the phone moved. Night photos are up to about 8 MP. */
const NIGHT_MAX_PX = 8e6;
function nextFrame(v) {
  return new Promise(res => {
    let done = false; const fin = () => { if (!done) { done = true; res(); } };
    setTimeout(fin, 200);
    if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(fin); else requestAnimationFrame(fin);
  });
}
function greenOf(data) { const n = data.length >> 2, a = new Uint8Array(n); for (let i = 0, j = 1; i < n; i++, j += 4) a[i] = data[j]; return a; }
// Best shift (dx, dy) of picture b against a, within ±rad of (cx, cy), comparing every step-th pixel away from the edges.
function bestShift(a, b, w, h, cx, cy, rad, m, step) {
  let best = Infinity, bx = cx, by = cy;
  for (let dy = cy - rad; dy <= cy + rad; dy++) for (let dx = cx - rad; dx <= cx + rad; dx++) {
    let s = 0;
    for (let y = m; y < h - m && s < best; y += step) { const ra = y * w, rb = (y + dy) * w + dx; for (let x = m; x < w - m; x += step) s += Math.abs(a[ra + x] - b[rb + x]); }
    if (s < best) { best = s; bx = dx; by = dy; }
  }
  return [bx, by];
}
function nightUI(frac) {
  const u = CAM.el && $('.cam-nightui', CAM.el); if (!u) return;
  if (frac == null) { u.hidden = true; return; }
  u.hidden = false; $('.cam-nightbar span', u).style.width = Math.round(Math.min(1, frac) * 100) + '%';
}
async function nightCapture(v, sx, sy, sw, sh, secs) {
  const k = Math.min(1, Math.sqrt(NIGHT_MAX_PX / (sw * sh)));
  const W = Math.round(sw * k), H = Math.round(sh * k);
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d', { willReadFrequently: true }); if (!g) throw new Error('Out of memory — close other apps');
  // small copies for lining frames up: 1/16 and 1/4 of the size
  const lv = [16, 4].map(f => { const cc = document.createElement('canvas'); cc.width = Math.max(24, Math.round(W / f)); cc.height = Math.max(24, Math.round(H / f)); return { c: cc, g: cc.getContext('2d', { willReadFrequently: true }) }; });
  const small = () => lv.map(L => { L.g.drawImage(c, 0, 0, L.c.width, L.c.height); return greenOf(L.g.getImageData(0, 0, L.c.width, L.c.height).data); });
  const acc = new Uint16Array(W * H * 3);
  const win = Math.min(512, W - 320, H - 320), wx = (W - win) >> 1, wy = (H - win) >> 1;   // full-size patch in the middle, for the last pixel of accuracy
  let n = 0, ref = null, mx = 0, my = 0, prevA = [0, 0];
  const t0 = performance.now(), dur = secs * 1000;
  nightUI(0);
  try {
    while ((n === 0 || performance.now() - t0 < dur) && n < 250) {
      await nextFrame(v);
      if (!CAM.el || !CAM.track) return null;
      g.drawImage(v, sx, sy, sw, sh, 0, 0, W, H);
      const data = g.getImageData(0, 0, W, H).data;
      const [A, B] = small();
      let dx = 0, dy = 0;
      if (!ref) {
        ref = { A, B, C: null };
        if (win >= 64) { ref.C = new Uint8Array(win * win); for (let y = 0; y < win; y++) for (let x = 0; x < win; x++) ref.C[y * win + x] = data[((wy + y) * W + wx + x) * 4 + 1]; }
      } else {
        const wa = lv[0].c.width, ha = lv[0].c.height, wb = lv[1].c.width, hb = lv[1].c.height;
        // search near where the previous frame was: hands drift slowly, and a wide search can be fooled by repeating
        // patterns (siding, tiles, railings) that look the same one repeat further along
        const [px, py] = prevA;
        let [ax, ay] = bestShift(ref.A, A, wa, ha, px, py, 3, Math.max(6, Math.abs(px) + 4, Math.abs(py) + 4), 1);
        prevA = [ax, ay];
        let [bx, by] = bestShift(ref.B, B, wb, hb, ax * 4, ay * 4, 3, 40, 2);
        dx = bx * 4; dy = by * 4;
        if (ref.C && Math.abs(dx) < 150 && Math.abs(dy) < 150) {   // refine to the pixel on the middle patch
          let best = Infinity, fx = dx, fy = dy;
          for (let oy = dy - 3; oy <= dy + 3; oy++) for (let ox = dx - 3; ox <= dx + 3; ox++) {
            let sm = 0;
            for (let y = 0; y < win && sm < best; y += 2) { const ra = y * win, rb = ((wy + y + oy) * W + wx + ox) * 4 + 1; for (let x = 0; x < win; x += 2) sm += Math.abs(ref.C[ra + x] - data[rb + x * 4]); }
            if (sm < best) { best = sm; fx = ox; fy = oy; }
          }
          dx = fx; dy = fy;
        }
        if (Math.abs(dx) > W / 6 || Math.abs(dy) > H / 6) { nightUI((performance.now() - t0) / dur); continue; }   // moved too far: skip this frame
      }
      mx = Math.max(mx, Math.abs(dx)); my = Math.max(my, Math.abs(dy));
      // add the frame, lined up with the first one
      const x0 = Math.max(0, -dx), x1 = Math.min(W, W - dx);
      for (let y = Math.max(0, -dy), ye = Math.min(H, H - dy); y < ye; y++) {
        let i = (y * W + x0) * 3, j = ((y + dy) * W + x0 + dx) * 4;
        for (let x = x0; x < x1; x++, i += 3, j += 4) { acc[i] += data[j]; acc[i + 1] += data[j + 1]; acc[i + 2] += data[j + 2]; }
      }
      n++;
      nightUI((performance.now() - t0) / dur);
    }
  } finally {
    nightUI(null);
    lv.forEach(L => { L.c.width = L.c.height = 0; });
  }
  if (!n) { c.width = c.height = 0; return null; }
  // brighten: the brightest 0.3% just reach white (at most 6× brighter), then lift the shadows if the photo is still dark
  const hist = new Uint32Array(256); let sum = 0, cnt = 0;
  for (let i = 0; i < acc.length; i += 3 * 7) { const m = Math.max(acc[i], acc[i + 1], acc[i + 2]) / n; hist[Math.min(255, m | 0)]++; sum += (acc[i] * 0.3 + acc[i + 1] * 0.59 + acc[i + 2] * 0.11) / n; cnt++; }
  let p = 255; for (let t = 0, need = cnt * 0.003; p > 0; p--) { t += hist[p]; if (t >= need) break; }
  const gain = Math.min(6, Math.max(1, 240 / Math.max(1, p)));
  const mean = Math.max(1, (sum / cnt) * gain);
  const gamma = mean < 95 ? Math.min(1, Math.max(0.55, Math.log(105 / 255) / Math.log(mean / 255))) : 1;
  const lut = new Uint8ClampedArray(4096);
  for (let t = 0; t < 4096; t++) lut[t] = 255 * Math.pow(Math.min(1, (t / 16) * gain / 255), gamma);
  // trim the edge the frames didn't all cover
  const OW = Math.max(1, W - 2 * mx), OH = Math.max(1, H - 2 * my);
  const img = g.createImageData(OW, OH), o = img.data, f = 16 / n;
  for (let y = 0; y < OH; y++) {
    let i = ((y + my) * W + mx) * 3, j = y * OW * 4;
    for (let x = 0; x < OW; x++, i += 3, j += 4) { o[j] = lut[Math.min(4095, acc[i] * f | 0)]; o[j + 1] = lut[Math.min(4095, acc[i + 1] * f | 0)]; o[j + 2] = lut[Math.min(4095, acc[i + 2] * f | 0)]; o[j + 3] = 255; }
  }
  c.width = OW; c.height = OH; g.putImageData(img, 0, 0);
  camLog(`night: ${n} frames, gain ${gain.toFixed(1)}, trim ${mx}×${my}`);
  return c;
}
// 1.12.0: a Bluetooth keyboard or camera remote that sends Enter or Space works the shutter.
// (iOS doesn't pass the volume buttons or the Camera Control button to web apps.)
function camKey(e) {
  if (!CAM.el || e.repeat || document.querySelector('.pv')) return;
  if (e.target && e.target.closest && e.target.closest('input, select, textarea')) return;
  if (['Enter', ' ', 'AudioVolumeUp', 'AudioVolumeDown', 'Camera'].includes(e.key)) {
    e.preventDefault();
    const sh = $('[data-cam="shoot"]', CAM.el); if (sh && !sh.disabled) sh.click();
  }
}
function toggleRecord() {
  if (CAM.rec) { CAM.rec.stop(); return; }
  if (!CAM.stream) return;
  const mime = pickRecMime();
  let rec;
  const audioTr = CAM.audio && CAM.audio.readyState === 'live' ? [CAM.audio] : [];
  let recStream = new MediaStream([CAM.track, ...audioTr]);
  const r = captureRotation();
  if (r) {
    const turned = rotatedVideoTrack(r);
    if (turned) recStream = new MediaStream([turned, ...audioTr]);
    else toast('This iPhone can’t turn sideways video — it will be saved upright');
  }
  try { rec = new MediaRecorder(recStream, { mimeType: mime, videoBitsPerSecond: (VQ[S.settings.vidQ] || VQ['1080']).bps }); }
  catch (_) { try { rec = new MediaRecorder(recStream); } catch (e) { toast('Can’t record video here'); return; } }
  CAM.chunks = []; CAM.rec = rec; CAM.recStart = Date.now(); CAM.optsOpen = false; CAM.popOpen = null; applyFlash();
  CAM.recBytes = 0;
  rec.ondataavailable = e => { if (e.data && e.data.size) { CAM.chunks.push(e.data); CAM.recBytes += e.data.size; } };
  rec.onstop = async () => {
    clearInterval(CAM.recTimer); CAM.rec = null; stopRotatedTrack(); applyFlash();
    const type = (rec.mimeType || mime || 'video/mp4').split(';')[0];
    const blob = new Blob(CAM.chunks, { type }); CAM.chunks = [];
    if (CAM.el) camUpdate();
    if (blob.size) { const vf = new File([blob], 'video.' + (/webm/.test(type) ? 'webm' : 'mp4'), { type }); vf._takenAt = CAM.recStart || Date.now(); vf._geo = geoFreshFor(vf._takenAt); await camSave(vf); }
    if (CAM._afterStop) { const f = CAM._afterStop; CAM._afterStop = null; f(); }
  };
  rec.start(1000);
  const t = $('.cam-timer', CAM.el);
  const tick = () => {
    const el = (Date.now() - CAM.recStart) / 1000, sec = Math.floor(el);
    // time left = whichever runs out first: the 5-minute limit or the ~300 MB size limit (a video is held in memory until it stops)
    const rate = el > 2 && CAM.recBytes ? CAM.recBytes / el : 0;
    const left = Math.max(0, Math.floor(Math.min(REC_MAX_SEC - el, rate ? (REC_MAX_BYTES - CAM.recBytes) / rate : Infinity)));
    t.textContent = `${pad(Math.floor(sec / 3600), 2)}:${pad(Math.floor(sec / 60) % 60, 2)}:${pad(sec % 60, 2)} · ${Math.floor(left / 60)}:${pad(left % 60, 2)} left`;
    t.classList.toggle('ending', left <= 30);
    if (!CAM.rec || CAM.rec.state === 'inactive') return;
    if (sec >= REC_MAX_SEC) { toast('Recording stopped at 5 minutes'); CAM.rec.stop(); }
    else if (CAM.recBytes + rate * 1.5 >= REC_MAX_BYTES) { toast('Recording stopped at 300 MB — start a new video to keep going'); CAM.rec.stop(); }
  };
  tick(); CAM.recTimer = setInterval(tick, 500);
  camUpdate();
}
// Saves into the batch that was open when the shutter was pressed, even if Done is tapped mid-save;
// closeCamera waits for saves still in progress before it links the batch.
async function camSave(fileOrPromise, counted) {
  const b = batch || (batch = { defectId: null, photos: [] });
  if (!CAM.saving) CAM.saving = new Set();
  const job = (CAM.chain || Promise.resolve()).catch(() => {})
    .then(() => fileOrPromise).then(file => file ? addPhotos([file], b.defectId) : []).then(added => { b.photos.push(...added); return added; });
  CAM.chain = job; CAM.saving.add(job);
  let added = [];
  try { added = await job; }
  catch (e) { toast('Couldn’t save the photo: ' + (e.message || e)); }
  finally {
    CAM.saving.delete(job);
    if (counted) CAM.pending = Math.max(0, (CAM.pending || 0) - 1);
    if (!CAM.pending && CAM.pendingThumb) { const u = CAM.pendingThumb; CAM.pendingThumb = null; setTimeout(() => URL.revokeObjectURL(u), 3000); }
  }
  if (!CAM.el) render();   // 1.12.0: the main screen is redrawn once when the camera closes, not after every photo
  camUpdate();
  if (!added.length) return;
  if (CAM.el && b === batch && b.photos.length >= batchSize() && !CAM.pending) { await closeCamera(false, true); finishBatch(); }
}
function stopTracks() {
  if (CAM.stream) CAM.stream.getTracks().forEach(t => t.stop());
  CAM.stream = null; CAM.track = null;
}
function closeCamera(finish, warm) {
  return new Promise(res => {
    const done = async () => {
      if (CAM.zoom && S.settings.lastZoom !== CAM.zoom) { S.settings.lastZoom = CAM.zoom; saveSettings(); }
      if (warm && CAM.stream && !document.hidden) keepWarm(); else stopTracks();
      dropAudio(); stopRotatedTrack(); stopMotion(); clearInterval(CAM.recTimer); nightUI(null); geoStopSoon();
      if (CAM.ro) { CAM.ro.disconnect(); CAM.ro = null; }
      if (CAM.el) { CAM.el.remove(); CAM.el = null; }
      document.documentElement.classList.remove('cam-open');
      document.removeEventListener('batchchange', camUpdate);
      document.removeEventListener('visibilitychange', camVisibility);
      document.removeEventListener('keydown', camKey);
      CAM.popOpen = null; CAM.flashing = false;
      if (CAM.saving && CAM.saving.size) await Promise.all([...CAM.saving]).catch(() => {});   // photos still being saved join the batch first
      render();
      if (finish) finishBatch();
      setTimeout(crcIdle, 4000);
      res();
    };
    if (CAM.rec) { CAM._afterStop = done; CAM.rec.stop(); } else done();
  });
}
function camVisibility() {
  if (!CAM.el) return;
  if (document.hidden) { if (CAM.rec) CAM.rec.stop(); stopTracks(); dropAudio(); }
  else startStream();
}
window.addEventListener('resize', () => fitViewfinder());

/* ================= Sheets (modal bottom panels) ================= */
let sheetStack = 0;
// 1.18.4: "Done" goes back one page: a panel opened from another panel (for example Settings from the Menu) reopens it.
// Set NEXT_BACK to the opener just before opening the next panel. The opener, when reopened, keeps its own way back
// (Settings → Done → Menu → Done → main page), however many steps deep.
let NEXT_BACK = null, CUR_BACK = null;   // CUR_BACK: the way back from the panel closed last (the one being left)
const backTo = (back, itsBack) => itsBack ? () => { NEXT_BACK = { fn: itsBack, t: Date.now() }; back(); } : back;
const via = (back, fn) => (...a) => { NEXT_BACK = { fn: backTo(back, CUR_BACK), t: Date.now() }; return fn(...a); };
function openSheet({ title, body, foot, mount, onClose, modal }) {
  // (only for a panel opened within a few seconds: an opener that ends up showing no panel leaves nothing behind)
  const back = NEXT_BACK && Date.now() - NEXT_BACK.t < 5000 ? NEXT_BACK.fn : null; NEXT_BACK = null;
  const scrim = document.createElement('div'); scrim.className = 'scrim';
  scrim.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-label="${esc(title)}">
    <div class="sheet-head"><h2>${esc(title)}</h2><button class="close" data-close>Done</button></div>
    <div class="sheet-body">${body || ''}</div>${foot ? `<div class="sheet-foot">${foot}</div>` : ''}</div>`;
  $('#sheet-root').appendChild(scrim); sheetStack++;
  document.documentElement.classList.add('sheet-open');   // 1.11.1: the page behind can't scroll while a panel is open
  const close = () => { if (!scrim.isConnected) return; CUR_BACK = back; scrim.remove(); sheetStack--; if (sheetStack <= 0) { sheetStack = 0; document.documentElement.classList.remove('sheet-open'); } onClose && onClose(); };
  // a drag that starts on the dimmed background, or on a part of the panel that doesn't scroll, mustn't move the page
  scrim.addEventListener('touchmove', e => {
    if (e.touches.length > 1) return;
    for (let n = e.target; n && n !== scrim; n = n.parentElement) {
      if (n.matches('input[type="range"]')) return;
      const st = getComputedStyle(n);
      if ((/(auto|scroll)/.test(st.overflowY) && n.scrollHeight > n.clientHeight + 1) || (/(auto|scroll)/.test(st.overflowX) && n.scrollWidth > n.clientWidth + 1)) return;
    }
    if (e.cancelable) e.preventDefault();
  }, { passive: false });
  // modal panels ignore taps outside them (they close only with their own buttons)
  scrim.addEventListener('click', e => {
    if (e.target.closest('.sheet-head .close')) { close(); if (back) back(); return; }
    if ((e.target === scrim && !modal) || e.target.closest('[data-close]')) close();
  });
  mount && mount(scrim, close);
  hydrateThumbs(scrim);
  return { el: scrim, close };
}
function alertSheet(title, msg) {
  openSheet({ title, body: `<p style="white-space:pre-line">${esc(msg)}</p>`, foot: '<button class="btn" data-close>OK</button>' });
}
function confirmSheet(title, msg, okLabel, danger) {
  return new Promise(res => {
    let done = false;
    openSheet({
      title, body: `<p style="white-space:pre-line">${esc(msg)}</p>`,
      foot: `<button class="btn ghost" data-close>Cancel</button><button class="btn ${danger ? 'red' : ''}" id="ok">${esc(okLabel)}</button>`,
      mount(el, close) { $('#ok', el).onclick = () => { done = true; close(); res(true); }; },
      onClose() { if (!done) res(false); }
    });
  });
}

/* ================= Pickers ================= */
function unitProgress(unit, component) {
  const ds = defectsFor(component);
  const items = isMulti(component) ? itemsOf(unit, component).map(x => x.n) : [null];
  let n = 0; for (const it of items) for (const d of ds) { if (recorded(getObs(unit, itemCid(d.id, it)))) n++; }
  return { n, total: ds.length * items.length, items: isMulti(component) ? items.length : null };
}
function itemProgress(unit, component, it) {
  const ds = defectsFor(component); let n = 0;
  for (const d of ds) if (recorded(getObs(unit, itemCid(d.id, it)))) n++;
  return { n, total: ds.length };
}
function unitAnyData(label) {
  for (const o of S.obs.values()) if (o.unit === label && (recorded(o) || o.notes)) return true;
  return S.photos.some(ph => ph.unit === label);
}
function pickUnit(kind) {
  const p = S.project;
  if (kind !== 'unit' && kind !== 'building') kind = curView();
  const B = kind === 'building', word = B ? 'building' : 'unit';
  // progress shown for the current component if it's offered here (Roof at buildings)
  const offered = compsOfKind(kind);
  const comp = offered.includes(p.state.component) ? p.state.component : offered.length === 1 ? offered[0] : null;
  const row = u => {
    const pr = comp ? unitProgress(u.label, comp) : null;
    const done = pr && pr.total && pr.n === pr.total;
    const subs = [u.desc, u.sched != null && u.schedLabel && !/^\d+$/.test(u.schedLabel) ? 'Scheduled ' + u.schedLabel : '', u.added ? 'Added on site' : u.orphan ? 'No longer in the import file' : ''].filter(Boolean).join(' · ');
    return `<li data-q="${esc((u.label + ' ' + (u.desc || '')).toLowerCase())}"><button data-unit="${esc(u.label)}" aria-current="${u.label === p.state.unit}">
      <span>${u.sched != null ? `<span class="sched">${esc(/^\d+$/.test(u.schedLabel || '') ? u.schedLabel : '•')}</span>` : ''}${esc(u.label)}${subs ? `<span class="sub">${esc(subs)}</span>` : ''}</span>
      ${pr ? `<span class="meta${done ? ' done' : ''}">${done ? '✓ ' : ''}${pr.n}/${pr.total}</span>` : (unitAnyData(u.label) ? '<span class="meta">•</span>' : '')}</button></li>`;
  };
  const ordered = unitsInOrder(kind);
  const sch = ordered.filter(u => u.sched != null), rest = ordered.filter(u => u.sched == null);
  const body = sch.length
    ? `<h3 class="list-h">Scheduled · ${sch.length}</h3><ul class="list">${sch.map(row).join('')}</ul><h3 class="list-h">Other ${word}s · ${rest.length}</h3><ul class="list">${rest.map(row).join('')}</ul>`
    : `<ul class="list">${rest.map(row).join('')}</ul>`;
  openSheet({
    title: B ? 'Which building?' : 'Which unit are you at?',
    body: `<input class="search" type="search" placeholder="Search ${ordered.length} ${word}s" aria-label="Search ${word}s">${body}`,
    foot: `<button class="btn ghost" id="sch-edit">Edit schedule</button><button class="btn ghost" id="add-unit">+ Add ${word}</button>`,
    mount(el, close) {
      const s = $('.search', el);
      $('#sch-edit', el).onclick = () => { close(); scheduleSheet(kind); };
      s.oninput = () => {
        const q = s.value.trim().toLowerCase();
        el.querySelectorAll('li').forEach(li => li.hidden = q && !li.dataset.q.includes(q));
        el.querySelectorAll('.list-h').forEach(h => h.hidden = !!q);
        $('.sheet-body', el).scrollTop = 0;
      };
      el.querySelector('.sheet-body').addEventListener('click', async e => {
        const b = e.target.closest('[data-unit]'); if (!b) return;
        setEntry(b.dataset.unit); await saveProject(); close(); render();
        if (!p.state.component) pickComponent();
      });
      $('#add-unit', el).onclick = () => { close(); addUnitSheet(s.value.trim(), kind); };
      const cur = el.querySelector('[aria-current="true"]'); cur && cur.scrollIntoView({ block: 'center' });
    }
  });
}
function pickComponent() {
  const p = S.project; const unit = p.state.unit;
  openSheet({
    title: 'Which component?',
    body: `<ul class="list">${compsOfKind(curView()).map(c => {
      const pr = unit ? unitProgress(unit, c) : null; const done = pr && pr.total && pr.n === pr.total;
      const sub = [isMulti(c) && pr ? `${pr.items} ${c.toLowerCase()}${pr.items === 1 ? '' : 's'}` : isMulti(c) ? 'One form per item' : '', isAddedComp(c) ? 'Added on site' : isOrphanComp(c) ? 'No longer in the import file' : ''].filter(Boolean).join(' · ');
      return `<li><div class="item-row"><button data-comp="${esc(c)}" aria-current="${c === p.state.component}"><span>${esc(c)}${sub ? `<span class="sub">${esc(sub)}</span>` : ''}</span>
        ${pr ? `<span class="meta${done ? ' done' : ''}">${done ? '✓ ' : ''}${pr.n}/${pr.total}</span>` : ''}</button>${isAddedComp(c) ? `<button class="mini" data-edit-comp="${esc(c)}">Edit</button>` : ''}</div></li>`;
    }).join('')}</ul>`,
    foot: `<button class="btn ghost" id="add-comp">+ Add component</button>`,
    mount(el, close) {
      el.querySelector('.list').onclick = async e => {
        const ec = e.target.closest('[data-edit-comp]'); if (ec) { close(); editComponentSheet(ec.dataset.editComp); return; }
        const b = e.target.closest('[data-comp]'); if (!b) return;
        p.state.component = b.dataset.comp; await saveProject(); close(); render();
        if (!p.state.unit) pickUnit();
      };
      $('#add-comp', el).onclick = () => { close(); addComponentSheet(); };
    }
  });
}

/* ---------- adding to the lists on site ---------- */
function addUnitSheet(prefill, kind) {
  const p = S.project;
  if (kind !== 'building' || !hasBldgs()) kind = 'unit';
  const B = kind === 'building', W = B ? 'Building' : 'Unit', w = B ? 'building' : 'unit';
  openSheet({
    title: 'Add a ' + w,
    body: `<div class="field"><label for="nu-l">${W}</label><input id="nu-l" value="${esc(prefill || '')}" autocomplete="off" placeholder="${B ? 'e.g. Bldg 12' : 'e.g. 105'}"><span class="hint">Also used as the photo folder name.</span></div>
      <div class="field"><label for="nu-d">Address or description (optional)</label><input id="nu-d" autocomplete="off"></div>
      <label class="check"><input type="checkbox" id="nu-s"> Add to the end of the schedule</label>
      <p class="note">${W}s you add can be deleted later from Menu → Edit lists. ${W}s from the import file are protected.</p>`,
    foot: `<button class="btn ghost" data-close>Cancel</button><button class="btn" id="nu-go">Add ${w}</button>`,
    mount(el, close) {
      const inp = $('#nu-l', el); inp.focus();
      $('#nu-go', el).onclick = async () => {
        const label = inp.value.trim();
        if (!label) { inp.focus(); toast('Enter a ' + w); return; }
        const dup = p.units.find(u => u.label.toLowerCase() === label.toLowerCase());
        if (dup) { toast(`${isBldg(dup) ? 'Building' : 'Unit'} ${label} is already in the list`); return; }
        if (hasBldgs() && label.toLowerCase() === BLDG_DIR.toLowerCase()) { toast(`“${BLDG_DIR}” is the photo folder for buildings: use another name`); return; }
        const same = p.units.filter(u => isBldg(u) === B);
        const maxS = Math.max(0, ...same.filter(u => u.sched != null).map(u => u.sched));
        const sched = $('#nu-s', el).checked ? maxS + 1 : null;
        p.units.push({ label, desc: $('#nu-d', el).value.trim(), sched, schedLabel: sched != null ? 'added' : '', added: true, ...(B ? { kind: 'building' } : {}) });
        setEntry(label); await saveProject(); close(); render();
        toast(`${W} ${label} added`);
        if (!p.state.component) pickComponent();
      };
    }
  });
}
/* 1.16.0: changing the schedule on site. Units (or buildings) can be added to the schedule, taken off it (they stay in
   the list, under "Other units", with all their results and photos), moved up or down, and given a day and time.
   Every change is saved straight away. The schedule is this phone's own: other inspectors' phones don't change.
   Re-importing the setup file asks whether to keep these changes or go back to the file's schedule. */
function scheduleSheet(kind) {
  const p = S.project;
  if (kind !== 'building' || !hasBldgs()) kind = 'unit';
  const B = kind === 'building', w = B ? 'building' : 'unit', W = B ? 'Building' : 'Unit';
  const mine = () => p.units.filter(u => isBldg(u) === B);
  const onSched = () => unitsInOrder(kind).filter(u => u.sched != null);
  const textOf = u => (u.schedLabel && u.schedLabel !== 'added' && !/^\d+$/.test(u.schedLabel)) ? u.schedLabel : '';
  let q = '';
  // Positions are what count from here on: 1, 2, 3… in the order shown. A typed day and time is shown with the unit.
  const commit = async rows => {
    const at = new Map(rows.map((u, i) => [u, i]));
    for (const u of mine()) {
      if (!at.has(u)) { if (u.sched != null) { u.sched = null; u.schedLabel = ''; } continue; }
      const i = at.get(u), t = textOf(u);
      u.sched = i + 1; u.schedLabel = t || String(i + 1);
    }
    p.schedEdited = Date.now();
    await saveProject();
  };
  const draw = el => {
    const rows = onSched(), off = unitsInOrder(kind).filter(u => u.sched == null);
    const qq = q.trim().toLowerCase(), offShown = off.filter(u => !qq || (u.label + ' ' + (u.desc || '')).toLowerCase().includes(qq));
    const dated = rows.filter(u => schedDateTime(textOf(u)) != null).length;
    $('.sch-on', el).innerHTML = `<h3 class="list-h">On the schedule · ${rows.length}</h3>
      ${rows.length ? rows.map((u, i) => `<div class="sch-row" data-sl="${esc(u.label)}">
        <div class="sch-top"><span class="sched">${i + 1}</span><span class="sch-l">${esc(u.label)}${u.desc ? `<span class="sub">${esc(u.desc)}</span>` : ''}</span>
          <span class="acts"><button class="mini" data-sup ${i ? '' : 'disabled'} aria-label="Move up">↑</button><button class="mini" data-sdown ${i < rows.length - 1 ? '' : 'disabled'} aria-label="Move down">↓</button><button class="mini" data-soff>Remove</button></span></div>
        <input class="sch-t" data-st value="${esc(textOf(u))}" placeholder="Day & time, e.g. Tue 11/17 9:00 AM" autocomplete="off" enterkeyhint="done"></div>`).join('')
        : `<p class="note">No ${w}s are on the schedule. Add them from the list below.</p>`}
      ${dated > 1 ? '<button class="btn ghost" id="sch-sort" style="width:100%;margin-top:8px">Sort by day and time</button>' : ''}`;
    $('.sch-off', el).innerHTML = `${offShown.map(u => `<li><button data-son="${esc(u.label)}"><span>${esc(u.label)}${u.desc ? `<span class="sub">${esc(u.desc)}</span>` : ''}</span><span class="meta">+ Add</span></button></li>`).join('')}`;
    $('.sch-off-h', el).textContent = `Not on the schedule · ${off.length}`;
  };
  openSheet({
    title: `${W} schedule`,
    body: `<p class="note">Changes are saved as you make them, on this phone only. ${W}s taken off the schedule stay in the ${w} list with everything recorded for them.</p>
      <div class="sch-on"></div>
      <h3 class="list-h sch-off-h"></h3>
      <input class="search sch-q" type="search" placeholder="Find a ${w} to add" aria-label="Find a ${w}" autocomplete="off">
      <ul class="list sch-off"></ul>`,
    foot: `<button class="btn ghost" id="sch-new">+ New ${w}</button><button class="btn" data-close>Done</button>`,
    mount(el, close) {
      draw(el);
      const qi = $('.sch-q', el); qi.oninput = () => { q = qi.value; draw(el); };
      $('#sch-new', el).onclick = () => { close(); addUnitSheet(qi.value.trim(), kind); };
      el.addEventListener('change', async e => {
        const t = e.target.closest('[data-st]'); if (!t) return;
        const u = p.units.find(x => x.label === t.closest('[data-sl]').dataset.sl); if (!u) return;
        const v = t.value.trim();
        u.schedLabel = v;   // commit() puts the position back in when the text is empty
        await commit(onSched()); draw(el); render();
        if (v && schedDateTime(v) == null && /\d/.test(v)) toast('Saved. Tip: write the day as month/day, e.g. Tue 11/17 9:00 AM, so “Sort by day and time” can use it');
      });
      el.querySelector('.sheet-body').addEventListener('click', async e => {
        const rowEl = e.target.closest('[data-sl]'), u = rowEl && p.units.find(x => x.label === rowEl.dataset.sl);
        let rows = onSched();
        if (e.target.closest('#sch-sort')) {
          const dt = x => schedDateTime(textOf(x)), at = new Map(rows.map((x, i) => [x, i]));
          rows.sort((a, b) => { const x = dt(a), y = dt(b); if (x != null && y != null) return x - y || at.get(a) - at.get(b); if (x != null) return -1; if (y != null) return 1; return at.get(a) - at.get(b); });
          await commit(rows); draw(el); render(); toast('Sorted by day and time'); return;
        }
        if (u && e.target.closest('[data-sup],[data-sdown]')) {
          const i = rows.indexOf(u), j = i + (e.target.closest('[data-sup]') ? -1 : 1);
          if (j < 0 || j >= rows.length) return;
          [rows[i], rows[j]] = [rows[j], rows[i]];
          await commit(rows); draw(el); render(); return;
        }
        if (u && e.target.closest('[data-soff]')) {
          await commit(rows.filter(x => x !== u)); draw(el); render(); toast(`${W} ${u.label} taken off the schedule`); return;
        }
        const on = e.target.closest('[data-son]');
        if (on) {
          const nu = p.units.find(x => x.label === on.dataset.son); if (!nu) return;
          nu.schedLabel = ''; rows.push(nu);
          await commit(rows); draw(el); render(); toast(`${W} ${nu.label} added to the end of the schedule`);
          const last = el.querySelector(`.sch-on [data-sl="${CSS.escape(nu.label)}"]`); if (last) last.scrollIntoView({ block: 'nearest' });
        }
      });
    }
  });
}
function addComponentSheet() {
  const p = S.project;
  openSheet({
    title: 'Add a component',
    body: `<div class="field"><label for="nc-l">Component</label><input id="nc-l" autocomplete="off" placeholder="e.g. Decks"></div>
      <label class="check"><input type="checkbox" id="nc-m"> One form per item (like windows or doors: + Add at each ${isBldgLabel(p.state.unit) ? 'building' : 'unit'})</label>
      <p class="note">${isBldgLabel(p.state.unit) ? 'It’s added for buildings only. ' : bldgMode() ? 'It’s added for units only. ' : ''}After adding it, add its defect conditions from the bottom of the list.</p>`,
    foot: `<button class="btn ghost" data-close>Cancel</button><button class="btn" id="nc-go">Add component</button>`,
    mount(el, close) {
      const inp = $('#nc-l', el); inp.focus();
      $('#nc-go', el).onclick = async () => {
        const c = inp.value.trim();
        if (!c) { inp.focus(); toast('Enter a component'); return; }
        if (p.components.some(x => x.toLowerCase() === c.toLowerCase())) { toast(`${c} is already in the list`); return; }
        p.components.push(c); p.addedComps.push(c); p.state.component = c;
        if ($('#nc-m', el).checked) p.multiComps = [...(p.multiComps || []), c];
        if (isBldgLabel(p.state.unit)) p.bldgComps = [...(p.bldgComps || []), c];   // added at a building: a building component
        await saveProject(); close(); render(); toast(`${c} added`);
        if (!p.state.unit) pickUnit(); else addDefectSheet();
      };
    }
  });
}
function addDefectSheet() {
  const p = S.project; const comp = p.state.component;
  openSheet({
    title: 'Add a defect condition',
    body: `<p class="note">Component: <b>${esc(comp)}</b></p>
      <div class="field"><label for="nd-l">Defect condition</label><input id="nd-l" autocomplete="off" placeholder="e.g. Sealant missing at penetration"></div>
      <div class="field"><label for="nd-c">Code (optional)</label><input id="nd-c" autocomplete="off" autocapitalize="characters" placeholder="e.g. ST-9"></div>
      <div class="field"><label>Answer</label><div class="seg" role="radiogroup">${[['result', '1 / 0 / NA / NR'], ['number', 'Number'], ['text', 'Text']].map(([v, l], i) => `<button role="radio" data-nd-a="${v}" aria-checked="${!i}">${l}</button>`).join('')}</div></div>
      <div class="field" id="nd-u-f" hidden><label for="nd-u">Units (optional)</label><input id="nd-u" autocomplete="off" placeholder="e.g. in."></div>
      <p class="note">It’s added for every ${isBldgComp(comp) ? 'building' : 'unit'}. Conditions you add can be deleted later; ones from the import file are protected.</p>`,
    foot: `<button class="btn ghost" data-close>Cancel</button><button class="btn" id="nd-go">Add condition</button>`,
    mount(el, close) {
      const inp = $('#nd-l', el); inp.focus();
      let ansT = 'result';
      el.querySelectorAll('[data-nd-a]').forEach(b => b.onclick = () => { ansT = b.dataset.ndA; el.querySelectorAll('[data-nd-a]').forEach(x => x.setAttribute('aria-checked', x === b)); $('#nd-u-f', el).hidden = ansT !== 'number'; });
      $('#nd-go', el).onclick = async () => {
        const label = inp.value.trim(), code = $('#nd-c', el).value.trim();
        const extra = ansT === 'result' ? {} : { answer: ansT, ...(ansT === 'number' && $('#nd-u', el).value.trim() ? { units: $('#nd-u', el).value.trim() } : {}) };
        if (!label) { inp.focus(); toast('Enter the condition'); return; }
        const id = slug(comp) + '__' + slug(code ? code + ' ' + label : label);
        if (p.defects.some(d => d.id === id || (d.component === comp && d.label.toLowerCase() === label.toLowerCase()))) { toast('That condition is already in the list'); return; }
        // keep the component's conditions together: insert after its last condition
        let at = -1; p.defects.forEach((d, i) => { if (d.component === comp) at = i; });
        p.defects.splice(at < 0 ? p.defects.length : at + 1, 0, { component: comp, label, code, id, added: true, ...extra });
        await saveProject(); close(); render(); toast('Condition added');
        const sec = document.querySelector(`.defect[data-d="${id}"]`); if (sec) { sec.hidden = false; sec.scrollIntoView({ block: 'center' }); }
      };
    }
  });
}
function editListsSheet() {
  const p = S.project;
  const lockedU = p.units.filter(u => !isBldg(u) && !u.added && !u.orphan).length, lockedB = p.units.filter(u => isBldg(u) && !u.added && !u.orphan).length, lockedC = p.components.filter(c => !isAddedComp(c) && !isOrphanComp(c)).length, lockedD = p.defects.filter(d => !d.added && !d.orphan).length;
  const draw = el => {
    const au = p.units.filter(u => !isBldg(u) && (u.added || u.orphan)), ab = p.units.filter(u => isBldg(u) && (u.added || u.orphan)), ac = p.components.filter(c => isAddedComp(c) || isOrphanComp(c)), ad = p.defects.filter(d => d.added || d.orphan);
    const why = x => x === true ? 'No longer in the import file' : '';
    const row = (label, sub, attr, editAttr) => `<div class="link-row"><span>${esc(label)}${sub ? `<span class="sub">${esc(sub)}</span>` : ''}</span><span class="acts">${editAttr ? `<button class="mini" ${editAttr}>Edit</button>` : ''}<button class="mini red" ${attr}>Delete</button></span></div>`;
    $('.sheet-body', el).innerHTML = `
      <p class="note">🔒 ${lockedU} units, ${hasBldgs() ? lockedB + ' buildings, ' : ''}${lockedC} components and ${lockedD} conditions come from the import file and can’t be deleted here. Below are items added on site, and items that are no longer in the import file but were kept because they had data.</p>
      <div class="section-h">Units</div>${au.length ? au.map(u => row(u.label, [u.desc, u.orphan ? 'No longer in the import file' : 'Added on site'].filter(Boolean).join(' · '), `data-du="${esc(u.label)}"`)).join('') : '<p class="note">None</p>'}
      ${hasBldgs() ? `<div class="section-h">Buildings</div>${ab.length ? ab.map(u => row(u.label, [u.desc, u.orphan ? 'No longer in the import file' : 'Added on site'].filter(Boolean).join(' · '), `data-du="${esc(u.label)}"`)).join('') : '<p class="note">None</p>'}` : ''}
      <div class="section-h">Components</div>${ac.length ? ac.map(c => row(c, isOrphanComp(c) ? 'No longer in the import file' : 'Added on site', `data-dc="${esc(c)}"`, isAddedComp(c) ? `data-ec="${esc(c)}"` : '')).join('') : '<p class="note">None</p>'}
      <div class="section-h">Conditions</div>${ad.length ? ad.map(d => row((d.code ? d.code + ' ' : '') + d.label, d.component + ' · ' + (d.orphan ? 'No longer in the import file' : 'Added on site'), `data-dd="${d.id}"`, d.added ? `data-ed="${d.id}"` : '')).join('') : '<p class="note">None</p>'}`;
  };
  openSheet({
    title: 'Edit lists', body: '',
    foot: `<button class="btn ghost" id="el-s">Schedule</button><button class="btn ghost" id="el-u">+ Unit</button>${hasBldgs() ? '<button class="btn ghost" id="el-b">+ Building</button>' : ''}<button class="btn ghost" id="el-c">+ Component</button>`,
    mount(el, close) {
      draw(el);
      $('#el-s', el).onclick = () => { close(); scheduleSheet(curView()); };
      $('#el-u', el).onclick = () => { close(); addUnitSheet('', 'unit'); };
      const eb = $('#el-b', el); if (eb) eb.onclick = () => { close(); addUnitSheet('', 'building'); };
      $('#el-c', el).onclick = () => { close(); addComponentSheet(); };
      el.querySelector('.sheet-body').addEventListener('click', async e => {
        const b = e.target.closest('[data-du],[data-dc],[data-dd],[data-ec],[data-ed]'); if (!b) return;
        if (b.dataset.du != null) {
          const label = b.dataset.du, W = kindWord(label), w = W.toLowerCase();
          if (S.photos.some(ph => ph.unit === label)) { alertSheet(`Can’t delete this ${w}`, `${W} ${label} has photos, so it can’t be deleted (photos are never deleted, and they need its folder). Unlinked photos taken here by mistake can be moved to another unit from Unlinked → Move.`); return; }
          const has = [...S.obs.values()].some(o => o.unit === label && (o.value || o.notes));
          if (!await confirmSheet(`Delete ${w} ${label}?`, has ? `Its recorded results and notes will be deleted too.` : 'It has no results yet.', 'Delete', true)) return;
          await deleteObsWhere(o => o.unit === label);
          p.units = p.units.filter(u => u.label !== label); if (p.state.unit === label) p.state.unit = null;
        }
        if (b.dataset.dc != null) { if (!await deleteComponent(b.dataset.dc)) return; }
        if (b.dataset.dd != null) { if (!await deleteDefect(b.dataset.dd)) return; }
        if (b.dataset.ec != null) { close(); editComponentSheet(b.dataset.ec); return; }
        if (b.dataset.ed != null) { close(); editDefectSheet(b.dataset.ed); return; }
        await saveProject(); draw(el); render();
      });
    }
  });
}
/* ---------- Editing and deleting what was added on site (1.10.0) ----------
   Deleting asks first and says what will be lost. Photos are never deleted: they go back to Unlinked. */
const cidsOf = base => o => splitCid(o).base === base;
async function deleteDefect(baseId) {
  const p = S.project, d = baseDefect(baseId); if (!d) return false;
  if (!d.added && !d.orphan) { toast('Conditions from the import file can’t be deleted'); return false; }
  const mine = id => splitCid(id).base === baseId;
  const obs = [...S.obs.values()].filter(o => mine(o.defectId)), photos = S.photos.filter(ph => ph.defectIds.some(mine));
  const nR = obs.filter(recorded).length, nN = obs.filter(o => o.notes && o.notes.trim()).length;
  const lost = [nR && `${nR} result${nR > 1 ? 's' : ''}`, nN && `${nN} note${nN > 1 ? 's' : ''}`].filter(Boolean).join(' and ');
  if (!await confirmSheet(`Delete “${d.label}”?`, `${lost ? `Its ${lost} will be deleted, at every ${isBldgComp(d.component) ? 'building' : 'unit'}.` : 'Nothing has been recorded for it yet.'}${photos.length ? `\n\n${photos.length} linked photo${photos.length > 1 ? 's go' : ' goes'} back to Unlinked. Photos are never deleted.` : ''}`, 'Delete', true)) return false;
  await flushNotes();
  for (const ph of photos) for (const id of [...ph.defectIds]) if (mine(id)) await unlinkPhoto(ph, id);
  await deleteObsWhere(o => mine(o.defectId));
  p.defects = p.defects.filter(x => x.id !== baseId);
  await saveProject(); toast('Condition deleted'); return true;
}
async function deleteComponent(c) {
  const p = S.project;
  if (p.defects.some(d => d.component === c && !d.added && !d.orphan)) { toast('This component has conditions from the import file'); return false; }
  const ids = new Set(p.defects.filter(d => d.component === c).map(d => d.id)), gen = generalId(c);
  const mine = id => { const b = splitCid(id).base; return ids.has(b) || b === gen; };
  const obs = [...S.obs.values()].filter(o => mine(o.defectId)), linked = S.photos.filter(ph => ph.defectIds.some(mine));
  const nR = obs.filter(recorded).length, nN = obs.filter(o => o.notes && o.notes.trim()).length, nItems = Object.keys(p.inst || {}).filter(k => k.endsWith('|' + c)).reduce((s, k) => s + p.inst[k].length, 0);
  const lost = [ids.size && `its ${ids.size} condition${ids.size > 1 ? 's' : ''}`, nItems && `${nItems} item${nItems > 1 ? 's' : ''}`, nR && `${nR} result${nR > 1 ? 's' : ''}`, nN && `${nN} note${nN > 1 ? 's' : ''}`].filter(Boolean).join(', ');
  if (!await confirmSheet(`Delete ${c}?`, `${lost ? `This deletes ${lost}.` : 'It has nothing recorded yet.'}${linked.length ? `\n\n${linked.length} linked photo${linked.length > 1 ? 's go' : ' goes'} back to Unlinked. Photos are never deleted.` : ''}`, 'Delete', true)) return false;
  await flushNotes();
  for (const ph of linked) for (const id of [...ph.defectIds]) if (mine(id)) await unlinkPhoto(ph, id);
  await deleteObsWhere(o => mine(o.defectId));
  p.defects = p.defects.filter(d => d.component !== c); p.components = p.components.filter(x => x !== c); p.addedComps = p.addedComps.filter(x => x !== c);
  p.orphanComps = (p.orphanComps || []).filter(x => x !== c); p.bldgComps = (p.bldgComps || []).filter(x => x !== c); p.multiComps = (p.multiComps || []).filter(x => x !== c);
  for (const k of Object.keys(p.inst || {})) if (k.endsWith('|' + c)) delete p.inst[k];
  if (p.state.component === c) p.state.component = null;
  await saveProject(); toast(`${c} deleted`); return true;
}
function editDefectSheet(baseId) {
  const p = S.project, d = baseDefect(baseId); if (!d || !d.added) return;
  openSheet({
    title: 'Edit condition',
    body: `<p class="note">Component: <b>${esc(d.component)}</b> · added on site</p>
      <div class="field"><label for="ed-l">Defect condition</label><input id="ed-l" value="${esc(d.label)}" autocomplete="off"></div>
      <div class="field"><label for="ed-c">Code (optional)</label><input id="ed-c" value="${esc(d.code || '')}" autocomplete="off" autocapitalize="characters"></div>
      <p class="note">Results, notes and photos stay with it.</p>`,
    foot: `<button class="btn ghost red-text" id="ed-del">Delete…</button><button class="btn ghost" data-close>Cancel</button><button class="btn" id="ed-go">Save</button>`,
    mount(el, close) {
      $('#ed-go', el).onclick = async () => {
        const label = $('#ed-l', el).value.trim(), code = $('#ed-c', el).value.trim();
        if (!label) { toast('Enter the condition'); return; }
        if (p.defects.some(x => x !== d && x.component === d.component && x.label.toLowerCase() === label.toLowerCase())) { toast('That condition is already in the list'); return; }
        d.label = label; d.code = code; await saveProject(); close(); render(); toast('Condition updated');
      };
      $('#ed-del', el).onclick = async () => { if (await deleteDefect(baseId)) { close(); render(); } };
    }
  });
}
function editComponentSheet(c) {
  const p = S.project; if (!isAddedComp(c)) return;
  openSheet({
    title: 'Edit component',
    body: `<div class="field"><label for="ec-l">Component</label><input id="ec-l" value="${esc(c)}" autocomplete="off"></div>
      <p class="note">Added on site. Renaming keeps its conditions, results, notes and photos; its photo folder is renamed, so those photos are exported again.</p>`,
    foot: `<button class="btn ghost red-text" id="ec-del">Delete…</button><button class="btn ghost" data-close>Cancel</button><button class="btn" id="ec-go">Save</button>`,
    mount(el, close) {
      $('#ec-go', el).onclick = async () => {
        const nc = $('#ec-l', el).value.trim();
        if (!nc) { toast('Enter a name'); return; }
        if (nc !== c && p.components.some(x => x.toLowerCase() === nc.toLowerCase())) { toast(`${nc} is already in the list`); return; }
        if (nc !== c) await renameComponent(c, nc);
        close(); render(); toast('Component updated');
      };
      $('#ec-del', el).onclick = async () => { if (await deleteComponent(c)) { close(); render(); } };
    }
  });
}
async function renameComponent(c, nc) {
  const p = S.project, st = p.state; await flushNotes();
  const sw = a => (a || []).map(x => x === c ? nc : x);
  p.components = sw(p.components); p.addedComps = sw(p.addedComps); p.bldgComps = sw(p.bldgComps); p.multiComps = sw(p.multiComps); p.orphanComps = sw(p.orphanComps);
  p.defects.forEach(d => { if (d.component === c) d.component = nc; });
  const og = generalId(c), ng = generalId(nc);
  const mapId = id => { const { base, n } = splitCid(id); return base === og ? itemCid(ng, n) : id; };
  const dbh = await db(); const t = dbh.transaction(['obs', 'photos'], 'readwrite');
  for (const o of [...S.obs.values()]) {
    if (o.component !== c && splitCid(o.defectId).base !== og) continue;
    const nid = mapId(o.defectId);
    if (nid !== o.defectId) { t.objectStore('obs').delete(o.key); S.obs.delete(o.key); o.defectId = nid; o.key = obsKey(o.unit, nid); S.obs.set(o.key, o); }
    o.component = nc; t.objectStore('obs').put(o);
  }
  for (const ph of S.photos) {
    let ch = false;
    if (ph.component === c) { ph.component = nc; ch = true; }
    if (ph.takenDuring === c) { ph.takenDuring = nc; ch = true; }
    const ids = ph.defectIds.map(mapId); if (ids.some((x, i) => x !== ph.defectIds[i])) { ph.defectIds = ids; ch = true; }
    if (ch) { syncExport(ph); t.objectStore('photos').put(ph); }
  }
  await txDone(t);
  for (const k of Object.keys(p.inst || {})) if (k.endsWith('|' + c)) { const nk = k.slice(0, -c.length) + nc; p.inst[nk] = p.inst[k].map(it => ({ ...it, label: it.label === `${c} ${it.n}` ? `${nc} ${it.n}` : it.label })); delete p.inst[k]; }
  if (st.item) for (const k of Object.keys(st.item)) if (k.endsWith('|' + c)) { st.item[k.slice(0, -c.length) + nc] = st.item[k]; delete st.item[k]; }
  if (st.lastComp) for (const k in st.lastComp) if (st.lastComp[k] === c) st.lastComp[k] = nc;
  if (st.component === c) st.component = nc;
  await saveProject();
}
async function deleteObsWhere(fn) {
  const dead = [...S.obs.values()].filter(fn);
  if (!dead.length) return;
  const d = await db(); const t = d.transaction('obs', 'readwrite');
  for (const o of dead) { t.objectStore('obs').delete(o.key); S.obs.delete(o.key); }
  await txDone(t);
}
async function stepUnit(dir) {
  const p = S.project; const order = unitsInOrder(curView()); const i = order.findIndex(u => u.label === p.state.unit);
  const n = order[i + dir]; if (!n) return;
  setEntry(n.label); await saveProject(); render(); window.scrollTo(0, 0);
  toast(kindWord(n.label) + ' ' + n.label);
}

/* ================= Link sheet (photo-first) ================= */
// The link buttons for a condition (1.10.1): 1/0 conditions get Link and Link + 1; typed ones (number, text, choice)
// get Link and Link + answer, which links the photo and then asks for the count, measurement or answer.
function linkActs(d) {
  return isTyped(d)
    ? `<button class="mini" data-link="${esc(d.id)}">Link</button><button class="mini dark" data-linkans="${esc(d.id)}">Link + answer</button>`
    : `<button class="mini" data-link="${esc(d.id)}">Link</button><button class="mini red" data-link1="${esc(d.id)}">Link + 1</button>`;
}
// Ask for a typed answer right after linking a photo. Skip leaves it as it was.
function askAnswer(unit, defectId, after) {
  const d = defectById(defectId); if (!d || !isTyped(d)) return;
  const o = getObs(unit, defectId) || {}, cur = o.ans != null ? String(o.ans) : '';
  const a = answerOf(d);
  const save = async v => {
    await flushNotes();
    const ob = await ensureObs(unit, defectId);
    ob.ans = v; if (String(v).trim()) ob.value = ''; ob.updatedAt = Date.now(); ob.inspector = S.settings.initials;
    await put('obs', ob); render(); toast('Answer saved'); if (after) after();
  };
  openSheet({
    title: d.label,
    body: `<p class="note">Photo linked${d.item ? ' · ' + esc(itemLabel(unit, d.component, d.item)) : ''}. Enter the ${a === 'number' ? (d.units === 'count' ? 'count' : 'measurement') : 'answer'}${d.units && d.units !== 'count' ? ' (' + esc(d.units) + ')' : ''}:</p>
      ${a === 'choice' ? `<div class="choices">${d.choices.map(c => `<button class="res ch" data-pick-ch="${esc(c)}" aria-pressed="${cur === c}">${esc(c)}</button>`).join('')}</div>${d.other ? `<div class="field" style="margin-top:10px"><label for="aa-in">Other</label><input id="aa-in" class="ans-in" value="${esc(d.choices.includes(cur) ? '' : cur)}" autocomplete="off"></div>` : ''}`
        : `<div class="ans-row"><input id="aa-in" class="ans-in" value="${esc(cur)}" autocomplete="off" enterkeyhint="done" placeholder="${a === 'number' ? (d.units === 'count' ? 'e.g. 3' : 'e.g. 41 1/2') : 'Type the answer'}"><span class="ans-dec" id="aa-dec"></span></div>`}`,
    foot: `<button class="btn ghost" data-close>Skip</button>${a === 'choice' && !d.other ? '' : '<button class="btn" id="aa-go">Save</button>'}`,
    mount(el, close) {
      const inp = $('#aa-in', el), dec = $('#aa-dec', el);
      const upd = () => { if (dec && a === 'number') { const v = parseMeasure(inp.value); dec.textContent = inp.value.trim() ? (v == null ? '⚠ not a number' : '= ' + v + (d.units ? ' ' + d.units : '')) : ''; } };
      if (inp) { if (a !== 'choice') inp.focus(); inp.oninput = upd; upd(); inp.onkeydown = e => { if (e.key === 'Enter') $('#aa-go', el).click(); }; }
      el.querySelectorAll('[data-pick-ch]').forEach(b => b.onclick = async () => { close(); await save(b.dataset.pickCh); });
      const go = $('#aa-go', el); if (go) go.onclick = async () => { const v = inp ? inp.value.trim() : ''; close(); if (v) await save(v); };
    }
  });
}
/* 1.11.0: the link page.
   - Photos are a grid (Small / Medium / Large) that stays at the top while the conditions scroll underneath.
   - Tap photos to choose which ones the next Link applies to (all are chosen to start with), so some photos can go to
     one condition and the rest to another. After a Link, the choice moves on to the photos not linked yet; the page
     closes by itself once every photo is linked.
   - "Link to more than one condition" keeps the page open and the choice unchanged, so the same photos can be linked
     to several conditions. Tap Done when finished.
   - A condition the chosen photos are already linked to shows "✓ Linked"; tapping it unlinks them again.
   - Straight after taking photos (fresh), a photo can still be deleted from the full-screen view. */
function linkSheet(photos, fresh, lopts = {}) {
  const P = S.project, unit = photos[0].unit;
  // 1.16.0: any component offered at this unit (or building) can be chosen, and every component's conditions searched
  const comps = compsFor(unit);
  const here = ctx().unit === unit ? ctx().component : null;
  let comp = comps.includes(here) ? here : comps.includes(photos[0].component) ? photos[0].component : comps[0];
  const itemSel = {};   // component -> item number chosen on this page
  const itemOf = c => {
    if (!isMulti(c)) return null;
    const its = itemsOf(unit, c);
    if (itemSel[c] && its.some(x => x.n === itemSel[c])) return itemSel[c];
    const cur = c === here && ctx().unit === unit ? curItem() : null;
    return cur || (its[0] ? its[0].n : null);
  };
  const dsFor = (c, n) => defectsFor(c).map(d => n ? defectById(itemCid(d.id, n)) : d);
  let q = '';
  const sel = new Set(photos.map(p => p.id));
  const so = fresh ? sessionOpts(photos) : {};
  let multi = !!S.settings.linkMulti, sheet = null;
  const pl = n => `${n} photo${n === 1 ? '' : 's'}`;
  const chosen = () => photos.filter(p => sel.has(p.id));
  const linkedTo = (list, id) => list.filter(p => p.defectIds.includes(id)).length;
  const condRow = (cs, id, html, d, general) => {
    const tot = linkedTo(photos, id), mine = cs.length && linkedTo(cs, id) === cs.length;
    const acts = mine
      ? `<button class="mini on" data-unlinksel="${esc(id)}" aria-label="Linked. Tap to unlink">✓ Linked</button>${d && !isTyped(d) ? `<button class="mini red" data-link1="${esc(id)}">+ 1</button>` : d ? `<button class="mini dark" data-linkans="${esc(id)}">+ answer</button>` : ''}`
      : d ? linkActs(d) : `<button class="mini" data-link="${esc(id)}">Link</button>`;
    return `<div class="link-row${general ? ' general-row top' : ''}${tot ? ' has-link' : ''}"><span>${html}${tot ? ` <span class="lchip">🔗 ${tot}</span>` : ''}</span><span class="acts">${acts}</span></div>`;
  };
  const dRow = (cs, d, extra) => {
    const o = getObs(unit, d.id);
    const shown = o && (o.value || (isTyped(d) && o.ans ? o.ans : ''));
    return condRow(cs, d.id, `${d.code ? `<b>${esc(d.code)}</b> ` : ''}${esc(d.label)} ${shown ? `<span class="vchip" data-v="${esc(o.value || 'ans')}">${esc(shown)}</span>` : ''}${extra ? `<span class="sub">${esc(extra)}</span>` : ''}`, d);
  };
  const matches = (d, words) => { const t = ((d.code || '') + ' ' + d.label).toLowerCase(); return words.every(w => t.includes(w)); };
  const draw = el => {
    const n = photos.length, k = sel.size, anyLinked = photos.some(p => p.defectIds.length), rest = photos.filter(p => !p.defectIds.length);
    $('h2', el).textContent = fresh ? (n > 1 ? `${n} photos saved — link them?` : 'Photo saved — link it?') : `Link ${pl(n)}`;
    $('.ls-photos', el).innerHTML = `<div class="thumbs" style="flex-wrap:wrap">${photos.map(p => `<button class="thumb${sel.has(p.id) ? ' sel' : ''}" data-photo="${p.id}" aria-label="Photo ${esc(p.name)}" aria-pressed="${sel.has(p.id)}">
      <img data-thumb="${p.id}" alt="" draggable="false">${sel.has(p.id) ? '<span class="chk">✓</span>' : ''}${isVideo(p) ? '<span class="play" aria-hidden="true">▶</span>' : ''}<span class="badge">#${p.seq}</span>${p.defectIds.length ? `<span class="lk">🔗 ${p.defectIds.length}</span>` : ''}${zoomIcon(p.id)}</button>`).join('')}</div>`;
    $('.ls-bar', el).innerHTML = n > 1
      ? `<span class="ls-count"><b>${k} of ${n}</b> chosen</span><span class="acts">${rest.length && rest.length < n ? `<button class="mini" id="ls-rest">Not linked yet (${rest.length})</button>` : ''}<button class="mini" id="ls-all">${k === n ? 'None' : 'All'}</button></span>`
      : `<span class="ls-count">${esc(photos[0].name)}</span>`;
    const cs = chosen();
    // component chips (the one the photos were taken under is marked), then the window / door chips
    const takenUnder = new Set(photos.map(p => p.takenDuring || p.component));
    $('.ls-comps', el).innerHTML = comps.length > 1 ? comps.map(c => `<button class="cchip" data-lcomp="${esc(c)}" aria-pressed="${c === comp && !q}">${esc(c)}${takenUnder.has(c) ? ' <span class="dot" aria-label="taken here">●</span>' : ''}</button>`).join('') : '';
    const it = itemOf(comp), its = isMulti(comp) ? itemsOf(unit, comp) : [];
    $('.ls-items', el).innerHTML = isMulti(comp) && !q ? `${its.map(x => `<button class="cchip sm" data-litem="${x.n}" aria-pressed="${x.n === it}">${esc(x.label)}</button>`).join('')}<button class="cchip sm add" data-litem-add>+ Add ${esc(comp.toLowerCase())}</button>` : '';
    let list;
    if (q) {
      const words = q.toLowerCase().split(/\s+/).filter(Boolean);
      const parts = [];
      for (const c of comps) {
        const base = defectsFor(c).filter(d => matches(d, words)); if (!base.length) continue;
        const n2 = itemOf(c);
        if (isMulti(c) && !n2) { parts.push(`<div class="tray-h">${esc(c)}</div><p class="note">${base.length} match${base.length > 1 ? 'es' : ''}, but there’s no ${esc(c.toLowerCase())} at this ${kindWord(unit).toLowerCase()} yet. <button class="mini" data-lcomp="${esc(c)}">Go to ${esc(c)}</button></p>`); continue; }
        parts.push(`<div class="tray-h">${esc(c)}${n2 ? ' · ' + esc(itemLabel(unit, c, n2)) : ''}</div>` + base.map(d => dRow(cs, n2 ? defectById(itemCid(d.id, n2)) : d)).join(''));
      }
      list = parts.length ? parts.join('') : `<p class="note">No condition at any component matches “${esc(q)}”.</p>`;
    } else if (isMulti(comp) && !it) {
      list = `<p class="note">No ${esc(comp.toLowerCase())}s at this ${kindWord(unit).toLowerCase()} yet. Tap <b>+ Add ${esc(comp.toLowerCase())}</b> above to add one, then link to its conditions.</p>`;
    } else {
      const gid = itemCid(generalId(comp), it);
      list = condRow(cs, gid, `<b>General photo</b> · ${esc(comp)}${it ? ' · ' + esc(itemLabel(unit, comp, it)) : ''}<span class="sub">For this ${kindWord(unit).toLowerCase()} and component, not one particular condition</span>`, null, true)
        + dsFor(comp, it).map(d => dRow(cs, d)).join('');
    }
    $('.ls-list', el).innerHTML = list + `<p class="note">Tap photos to choose which ones to link. <b>Link + 1</b> also marks the condition defective; <b>Link + answer</b> asks for the count, measurement or answer. A photo linked to another component’s condition moves to that component’s folder. Photos left unlinked stay in this ${kindWord(unit).toLowerCase()}’s folder.</p>`;
    $('.sheet-foot', el).innerHTML = fresh
      ? `<button class="btn ghost" data-close>${anyLinked ? 'Done' : 'Keep unlinked'}</button><button class="btn" id="again">Take another</button>`
      : `<button class="btn ghost" data-close>${anyLinked ? 'Done' : 'Cancel'}</button>`;
    applyThumbSize($('.sheet-body', el)); hydrateThumbs(el);
    const on = $('.ls-comps [aria-pressed="true"]', el); if (on) { const r = on.parentElement; if (on.offsetLeft < r.scrollLeft || on.offsetLeft + on.offsetWidth > r.scrollLeft + r.clientWidth) r.scrollLeft = on.offsetLeft - 8; }
  };
  const redraw = () => { if (!sheet || !sheet.el.isConnected) return; for (const id of [...sel]) if (!photos.some(p => p.id === id)) sel.delete(id); if (!photos.length) { sheet.close(); return; } draw(sheet.el); };
  sheet = openSheet({
    title: ' ',
    body: `${sizeSegHTML()}<div class="ls-photos"></div><div class="ls-bar"></div><div class="ls-conds">
      <label class="check ls-multi"><input type="checkbox" id="ls-multi" ${multi ? 'checked' : ''}><span>Link to more than one condition<span class="hint">Keeps this page open after each Link.</span></span></label>
      <input class="search ls-q" type="search" placeholder="Search conditions in every component" aria-label="Search conditions" autocomplete="off" enterkeyhint="search">
      <div class="cchips ls-comps"></div><div class="cchips ls-items"></div><div class="ls-list"></div></div>`,
    foot: ' ',
    mount(el, close) {
      const body = $('.sheet-body', el); body.classList.add('ls');
      draw(el);
      const qi = $('.ls-q', el);
      qi.addEventListener('input', () => { q = qi.value.trim(); draw(el); });
      if (lopts.other) setTimeout(() => qi.focus(), 300);
      document.addEventListener('sessionchange', redraw);
      dragSelect($('.ls-photos', el), 'photo', id => sel.has(id), (id, on) => { on ? sel.add(id) : sel.delete(id); }, () => draw(el));
      el.addEventListener('change', e => { if (e.target.id === 'ls-multi') { multi = e.target.checked; S.settings.linkMulti = multi; saveSettings(); } });
      el.addEventListener('click', async e => {
        if (dragJustEnded()) return;
        if (sizeClick(e, body)) { draw(el); return; }
        if (e.target.closest('#again')) { close(); capture(null); return; }
        if (e.target.closest('#ls-all')) { if (sel.size === photos.length) sel.clear(); else photos.forEach(p => sel.add(p.id)); draw(el); return; }
        if (e.target.closest('#ls-rest')) { sel.clear(); photos.filter(p => !p.defectIds.length).forEach(p => sel.add(p.id)); draw(el); return; }
        const lc = e.target.closest('[data-lcomp]');
        if (lc) { comp = lc.dataset.lcomp; q = ''; qi.value = ''; draw(el); $('.ls-conds', el).scrollTop = 0; return; }
        const li = e.target.closest('[data-litem]');
        if (li) { itemSel[comp] = +li.dataset.litem; draw(el); return; }
        if (e.target.closest('[data-litem-add]')) {
          const key = itemsKey(unit, comp); P.inst = P.inst || {};
          const its = P.inst[key] = P.inst[key] || [];
          const nn = Math.max(0, ...its.map(x => x.n)) + 1;
          its.push({ n: nn, label: `${comp} ${nn}`, at: Date.now() }); itemSel[comp] = nn;
          await saveProject(); draw(el); toast(`${comp} ${nn} added`); return;
        }
        const z = e.target.closest('[data-zoom]');
        if (z) { previewPhotos(photos.map(x => x.id), photos.findIndex(x => x.id === z.dataset.zoom), { ...so, isSel: id => sel.has(id), toggle: id => { sel.has(id) ? sel.delete(id) : sel.add(id); draw(el); } }); return; }
        const t = e.target.closest('.ls-photos [data-photo]');
        if (t) { const id = t.dataset.photo; sel.has(id) ? sel.delete(id) : sel.add(id); draw(el); return; }
        const b = e.target.closest('[data-link],[data-link1],[data-linkans],[data-unlinksel]'); if (!b) return;
        const cs = chosen();
        if (!cs.length) { toast('Choose at least one photo first'); return; }
        if (b.dataset.unlinksel) {
          for (const p of cs) await unlinkPhoto(p, b.dataset.unlinksel);
          draw(el); renderList(); toast(`Unlinked ${pl(cs.length)}`); return;
        }
        const id = b.dataset.link || b.dataset.link1 || b.dataset.linkans; const v = b.dataset.link1 ? '1' : null;
        for (const p of cs) await linkPhoto(p, id, v);
        const cd = condById(id), label = cd.label + (cd.component !== here && !cd.general ? ` (${cd.component})` : ''), rest = photos.filter(p => !p.defectIds.length);
        if (multi) { draw(el); renderList(); toast(`${pl(cs.length)} linked to ${label}${v ? ' · marked 1' : ''}`); }
        else if (rest.length) { sel.clear(); rest.forEach(p => sel.add(p.id)); draw(el); renderList(); toast(`${pl(cs.length)} linked to ${label}${v ? ' · marked 1' : ''} · ${rest.length} still to link`); }
        else { close(); toast(`Linked to ${label}${v ? ' · marked 1' : ''}`); }
        if (b.dataset.linkans) askAnswer(unit, id, redraw);
      });
    },
    onClose() { document.removeEventListener('sessionchange', redraw); S.selecting.clear(); render(); }
  });
}

/* ================= Tray (unlinked photos) ================= */
function openTray() {
  if (!requireContext()) return;
  S.selecting.clear();
  const draw = (el) => {
    const ps = trayPhotos();
    $('.sheet-body', el).innerHTML = ps.length
      ? `${sizeSegHTML()}<p class="note">Unlinked photos at ${kindWord(ctx().unit).toLowerCase()} <b>${esc(ctx().unit)}</b>, from every component. Select the ones that prove a <b>${esc(ctx().component)}</b> condition, then link them. Photos you link from another component move to ${esc(ctx().component)}. Taken at the wrong ${hasBldgs() ? 'unit or building' : 'unit'}? Select them and tap <b>Move</b>.</p>
         ${trayGroupsHTML(ps, p => thumbHTML(p, { selectable: true, badge: '#' + p.seq, zoom: true }))}`
      : `<div class="empty"><h2>No unlinked photos</h2>Photos taken with the big camera button land here until you link them.</div>`;
    const n = S.selecting.size;
    // 1.10.3: photos can't be deleted (every photo is renamed and numbered when it's taken, and numbers are never reused)
    $('.sheet-foot', el).innerHTML = `      <button class="btn ghost" id="t-all" ${ps.length ? '' : 'disabled'}>${n === ps.length && n ? 'Clear' : 'Select all'}</button>
      <button class="btn ghost" id="t-move" ${n ? '' : 'disabled'}>Move${n ? ' ' + n : ''}…</button>
      <button class="btn" id="t-link" ${n ? '' : 'disabled'}>Link${n ? ' ' + n : ''}…</button>`;
    hydrateThumbs(el);
  };
  openSheet({
    title: 'Unlinked photos', body: '', foot: ' ',
    mount(el, close) {
      draw(el); applyThumbSize($('.sheet-body', el));
      dragSelect($('.sheet-body', el), 'photo', id => S.selecting.has(id), (id, on) => { on ? S.selecting.add(id) : S.selecting.delete(id); }, () => draw(el));
      el.addEventListener('click', async e => {
        if (dragJustEnded()) return;
        if (sizeClick(e, $('.sheet-body', el))) { draw(el); return; }
        const t = e.target.closest('[data-photo]');
        const z = e.target.closest('[data-zoom]');
        if (z) { const ps = trayPhotos(); previewPhotos(ps.map(x => x.id), ps.findIndex(x => x.id === z.dataset.zoom), { isSel: id => S.selecting.has(id), toggle: id => { S.selecting.has(id) ? S.selecting.delete(id) : S.selecting.add(id); draw(el); } }); return; }
        if (t && el.contains(t)) { const id = t.dataset.photo; S.selecting.has(id) ? S.selecting.delete(id) : S.selecting.add(id); draw(el); return; }
        if (e.target.id === 't-all') { const ps = trayPhotos(); if (S.selecting.size === ps.length) S.selecting.clear(); else ps.forEach(p => S.selecting.add(p.id)); draw(el); }
        if (e.target.id === 't-link') { const ps = [...S.selecting].map(photoById).filter(Boolean); close(); linkSheet(ps, false); }
        if (e.target.id === 't-move') {
          const ps = [...S.selecting].map(photoById).filter(Boolean);
          const to = await chooseUnit(`Move ${ps.length} photo${ps.length > 1 ? 's' : ''} to which ${hasBldgs() ? 'unit or building' : 'unit'}?`, ctx().unit, true);
          if (!to) return;
          const from = ctx().unit, r = await movePhotosToUnit(ps, to);
          S.selecting.clear(); draw(el); render();
          const pl = n => `${n} photo${n === 1 ? '' : 's'}`;
          if (r.moved) toast(to === OTHER_PICK ? `Moved ${pl(r.moved)} to Other photos` : `Moved ${pl(r.moved)} to ${kindWord(to).toLowerCase()} ${to}`);
          if (r.removed) alertSheet('Some photos stayed here', `${pl(r.removed)} ${r.removed === 1 ? 'was' : 'were'} already exported and removed from this phone (Free up space), so ${r.removed === 1 ? 'it stays' : 'they stay'} in ${kindWord(from).toLowerCase()} ${from}, where ${r.removed === 1 ? 'it was' : 'they were'} exported.`);
          else if (!r.moved) toast('Nothing was moved');
        }
      });
    },
    onClose() { S.selecting.clear(); render(); }
  });
}

/* ---------- Other photos (1.17.0) ----------
   Photos that belong to the project but not to any unit or component: a screenshot of the weather, a lunch receipt.
   They get the next photo number and the usual name, and their details are written in like any photo. They're only
   ever exported in Unsorted (Original names + Renamed), whichever copies are chosen, and never appear in the
   spreadsheet or the sorted Photos folders. Check exports confirms them in Unsorted\Renamed, so they're cleared
   from the phone like any other photo. Unlinked photos can be moved here (Unlinked → Move), and back to a unit. */
function addOtherPhotos(library) {
  if (!S.project) return;
  if (!S.settings.initials) { toast('Enter your initials first (Settings)'); return; }
  if (storageBlocked()) return;
  pendingCapture = { defectId: null, other: true, library: !!library }; geoStart();
  const inp = $(library ? '#lib-input' : '#cam-input'); inp.value = ''; watchPicker(inp); inp.click();
}
function otherSheet() {
  if (!S.project) return;
  const sel = new Set();
  const list = () => S.photos.filter(x => x.other);
  const draw = el => {
    const ps = list(), n = sel.size;
    $('.sheet-body', el).innerHTML = `${ps.length ? sizeSegHTML() : ''}<p class="note">For photos that aren’t about any unit or component, such as a screenshot of the weather or a lunch receipt. They’re numbered and renamed with the rest, and exported in <b>Unsorted</b> (Original names and Renamed) only, never in the sorted Photos folders or the spreadsheet.</p>
      ${ps.length ? `<div class="thumbs" style="flex-wrap:wrap">${ps.map(p => thumbHTML(p, { selectable: false, badge: '#' + p.seq, zoom: true }).replace('class="thumb', `class="thumb${sel.has(p.id) ? ' sel' : ''}`).replace('<img', sel.has(p.id) ? '<span class="chk">✓</span><img' : '<img')).join('')}</div>`
        : '<div class="empty"><h2>No other photos yet</h2>Add them from the library or take one.</div>'}`;
    $('.sheet-foot', el).innerHTML = n
      ? `<button class="btn ghost" id="o-clear">Clear</button><button class="btn" id="o-move">Move ${n} to a unit…</button>`
      : `<button class="btn ghost" id="o-lib">＋ Library</button><button class="btn" id="o-cam">📷 Take photo</button>`;
    applyThumbSize($('.sheet-body', el)); hydrateThumbs(el);
  };
  openSheet({
    title: 'Other photos', body: '', foot: ' ',
    mount(el, close) {
      draw(el);
      const body = $('.sheet-body', el);
      dragSelect(body, 'photo', id => sel.has(id), (id, on) => { on ? sel.add(id) : sel.delete(id); }, () => draw(el));
      el.addEventListener('click', async e => {
        if (dragJustEnded()) return;
        if (sizeClick(e, body)) { draw(el); return; }
        if (e.target.closest('#o-lib')) { close(); addOtherPhotos(true); return; }
        if (e.target.closest('#o-cam')) { close(); addOtherPhotos(false); return; }
        if (e.target.closest('#o-clear')) { sel.clear(); draw(el); return; }
        const z = e.target.closest('[data-zoom]');
        if (z) { const ps = list(); previewPhotos(ps.map(x => x.id), ps.findIndex(x => x.id === z.dataset.zoom), { isSel: id => sel.has(id), toggle: id => { sel.has(id) ? sel.delete(id) : sel.add(id); draw(el); } }); return; }
        const t = e.target.closest('[data-photo]');
        if (t && body.contains(t)) { const id = t.dataset.photo; sel.has(id) ? sel.delete(id) : sel.add(id); draw(el); return; }
        if (e.target.closest('#o-move')) {
          const ps = [...sel].map(photoById).filter(Boolean);
          const to = await chooseUnit(`Move ${ps.length} photo${ps.length > 1 ? 's' : ''} to which ${hasBldgs() ? 'unit or building' : 'unit'}?`, null);
          if (!to) return;
          const r = await movePhotosToUnit(ps, to);
          sel.clear(); draw(el); render();
          if (r.moved) toast(`Moved ${r.moved} photo${r.moved > 1 ? 's' : ''} to ${kindWord(to).toLowerCase()} ${to}: they’re in its Unlinked photos`);
          if (r.removed) alertSheet('Some photos stayed here', `${r.removed} photo${r.removed > 1 ? 's were' : ' was'} already cleared from this phone (checked in a saved ZIP), so ${r.removed > 1 ? 'they stay' : 'it stays'} with the other photos.`);
        }
      });
    },
    onClose() { render(); }
  });
}
/* ---------- moving unlinked photos to another unit ---------- */
// Pick a unit (scheduled first, searchable). Resolves with the unit label, or null if cancelled.
function chooseUnit(title, exclude, withOther) {
  return new Promise(res => {
    let done = false;
    const order = unitsInOrder('unit').filter(u => u.label !== exclude);
    const bl = unitsInOrder('building').filter(u => u.label !== exclude);
    const row = u => `<li data-q="${esc((u.label + ' ' + (u.desc || '')).toLowerCase())}"><button data-pick-unit="${esc(u.label)}">
      <span>${u.sched != null ? `<span class="sched">${esc(/^\d+$/.test(u.schedLabel || '') ? u.schedLabel : '•')}</span>` : ''}${esc(u.label)}${u.desc ? `<span class="sub">${esc(u.desc)}</span>` : ''}</span>
      <span class="meta">›</span></button></li>`;
    const sch = order.filter(u => u.sched != null), rest = order.filter(u => u.sched == null);
    openSheet({
      title,
      body: `<input class="search" type="search" placeholder="Search ${order.length} units${bl.length ? ` and ${bl.length} buildings` : ''}" aria-label="Search">
        ${withOther ? `<ul class="list"><li data-q="other photos not for a unit"><button data-pick-unit="${OTHER_PICK}"><span>Other photos<span class="sub">Not for any unit: weather, receipts and so on. Exported in Unsorted only, not in the spreadsheet.</span></span><span class="meta">›</span></button></li></ul>` : ''}
        ${sch.length ? `<h3 class="list-h">Scheduled · ${sch.length}</h3><ul class="list">${sch.map(row).join('')}</ul><h3 class="list-h">Other units · ${rest.length}</h3>` : bl.length ? `<h3 class="list-h">Units · ${rest.length}</h3>` : ''}
        <ul class="list">${rest.map(row).join('')}</ul>
        ${bl.length ? `<h3 class="list-h">Buildings · ${bl.length}</h3><ul class="list">${bl.map(row).join('')}</ul>` : ''}`,
      foot: `<button class="btn ghost" data-close>Cancel</button>`,
      mount(el, close) {
        const s = $('.search', el);
        s.oninput = () => { const q = s.value.trim().toLowerCase(); el.querySelectorAll('li').forEach(li => li.hidden = q && !li.dataset.q.includes(q)); el.querySelectorAll('.list-h').forEach(h => h.hidden = !!q); $('.sheet-body', el).scrollTop = 0; };
        el.querySelector('.sheet-body').addEventListener('click', e => { const b = e.target.closest('[data-pick-unit]'); if (!b) return; done = true; close(); res(b.dataset.pickUnit); });
      },
      onClose() { if (!done) res(null); }
    });
  });
}
// Unlinked photos only: they become unlinked photos at the other unit (same component),
// export into that unit's folder, and are marked for export again.
// Returns how many were moved and how many were left (already removed from the phone, or linked).
async function movePhotosToUnit(photos, unit) {
  const r = { moved: 0, removed: 0, linked: 0 };
  const d = await db(); const t = d.transaction('photos', 'readwrite');
  for (const p of photos) {
    // 1.17.0: to or from the other photos
    if (unit === OTHER_PICK) {
      if (p.other) continue;
      if (p.defectIds.length) { r.linked++; continue; }
      if (p.removed) { r.removed++; continue; }
      p.movedFrom = p.movedFrom || p.unit; p.other = 1; p.unit = ''; p.component = '';
      p.exp = p.exp && p.exp.o ? { r: p.exp.o, o: p.exp.o } : { r: null, o: null };   // already in Unsorted on the PC, or export it there
      p.expPath = p.exp.r ? pathNow(p) : null;
      t.objectStore('photos').put(p); r.moved++; continue;
    }
    if (p.other) {
      if (p.removed) { r.removed++; continue; }
      delete p.other; delete p.expPath; p.unit = unit;
      const cs = compsFor(unit); p.component = unit === ctx().unit && cs.includes(ctx().component) ? ctx().component : (cs[0] || '');
      if (p.movedFrom === unit) delete p.movedFrom;
      p.exp = { ...(p.exp || {}), r: null };   // its sorted copy goes into the unit's folder
      t.objectStore('photos').put(p); r.moved++; continue;
    }
    if (p.unit === unit) continue;
    if (p.defectIds.length) { r.linked++; continue; }
    if (p.removed) { r.removed++; continue; }         // exported and removed: its file can't be exported to a new folder
    if (!p.movedFrom) p.movedFrom = p.unit;
    if (p.movedFrom === unit) delete p.movedFrom;      // moved back where it was taken
    p.unit = unit;
    p.exp = { ...(p.exp || {}), r: null };              // only the sorted copy's folder changes; the Unsorted copy is unaffected
    t.objectStore('photos').put(p); r.moved++;
  }
  await txDone(t);
  return r;
}

/* ================= Defective conditions with no photo ================= */
function missingList() {
  if (!S.project) return [];
  const rank = new Map([...unitsInOrder('unit'), ...unitsInOrder('building')].map((u, i) => [u.label, i]));
  const dIdx = new Map(S.project.defects.map((d, i) => [d.id, i]));
  return [...S.obs.values()]
    .filter(o => o.value === '1' && !(o.photoIds || []).length && !isGeneral(o.defectId) && defectById(o.defectId))
    .sort((a, b) => (rank.get(a.unit) ?? 1e9) - (rank.get(b.unit) ?? 1e9) || (dIdx.get(splitCid(a.defectId).base) ?? 0) - (dIdx.get(splitCid(b.defectId).base) ?? 0) || (splitCid(a.defectId).n || 0) - (splitCid(b.defectId).n || 0))
    .map(o => ({ key: o.key, unit: o.unit, d: defectById(o.defectId) }));
}
function missingSheet() {
  const list = missingList();
  openSheet({
    title: 'Defective conditions missing photos',
    body: list.length ? `<p class="note">${list.length} condition${list.length > 1 ? 's are' : ' is'} marked 1 with no photo linked. Tap one to go to it.</p>
      <ul class="list">${list.map((m, i) => `<li><button data-mi="${i}"><span><b>${kindWord(m.unit)} ${esc(m.unit)}</b><span class="sub">${esc(m.d.component)}${m.d.item ? ' · ' + esc(itemLabel(m.unit, m.d.component, m.d.item)) : ''} · ${m.d.code ? esc(m.d.code) + ' ' : ''}${esc(m.d.label)}</span></span><span class="meta">›</span></button></li>`).join('')}</ul>`
      : '<p>Every defective condition has a photo linked.</p>',
    foot: '<button class="btn" data-close>Close</button>',
    mount(el, close) { el.addEventListener('click', e => { const b = e.target.closest('[data-mi]'); if (b) { close(); goToMissing(list[+b.dataset.mi].key); } }); }
  });
}
let missKey = null, missIdx = 0;
async function goToMissing(key) {
  const list = missingList();
  let i = list.findIndex(m => m.key === key); if (i < 0) i = Math.min(missIdx, list.length - 1);
  const m = list[i];
  if (!m) { hideMissNav(); toast('Every defective condition now has a photo'); return; }
  document.querySelectorAll('#sheet-root .scrim [data-close]').forEach(b => b.click());
  missKey = m.key; missIdx = i;
  setEntry(m.unit); S.project.state.component = m.d.component; if (m.d.item) setItem(m.d.item); await saveProject(); render();
  showMissNav(i, list.length);
  requestAnimationFrame(() => {
    const sec = document.querySelector(`.defect[data-d="${CSS.escape(m.d.id)}"]`);
    if (sec) { sec.hidden = false; sec.scrollIntoView({ block: 'center', behavior: 'smooth' }); sec.classList.remove('flash'); void sec.offsetWidth; sec.classList.add('flash'); }
  });
}
function nextMissing() {
  const list = missingList();
  if (!list.length) { hideMissNav(); toast('Every defective condition now has a photo'); return; }
  const i = list.findIndex(m => m.key === missKey);
  goToMissing(list[i < 0 ? Math.min(missIdx, list.length - 1) : (i + 1) % list.length].key);   // a fixed one drops out of the list
}
function showMissNav(i, n) {
  let bar = document.getElementById('miss-nav');
  if (!bar) {
    bar = document.createElement('div'); bar.id = 'miss-nav'; bar.className = 'miss-nav';
    document.body.appendChild(bar);
    bar.addEventListener('click', e => {
      if (e.target.closest('#mn-next')) nextMissing();
      else if (e.target.closest('#mn-list')) missingSheet();
      else if (e.target.closest('#mn-x')) hideMissNav();
    });
  }
  bar.innerHTML = `<button id="mn-list">No photo: <b>${i + 1} of ${n}</b></button><button id="mn-next">${n > 1 ? 'Next ›' : 'Done ✓'}</button><button id="mn-x" aria-label="Close">✕</button>`;
  if (n <= 1) $('#mn-next', bar).id = 'mn-x';
}
function hideMissNav() { const b = document.getElementById('miss-nav'); if (b) b.remove(); missKey = null; }

/* ================= Automatic clean-up (1.18.4) =================
   A photo can be removed from the phone once Check exports (Export screen) has found it intact in a saved ZIP. */
const projRoot = p => `${safeName(p.number)} Inspection`;
const isConfirmed = p => zipChecked(p);
async function autoClean(quiet) {
  const keep = S.settings.keepDays ?? 3; if (!keep) return { n: 0, bytes: 0 };
  await refreshStorage();
  const sod = new Date(); sod.setHours(0, 0, 0, 0);
  const cutoff = storageFrac > 0.8 ? sod.getTime() : sod.getTime() - (keep - 1) * 86400000;
  const live = new Map(S.photos.map(p => [p.id, p]));
  const go = (await getAll('photos')).map(p => live.get(p.id) || p).filter(p => !p.removed && isConfirmed(p) && p.takenAt < cutoff);
  if (!go.length) return { n: 0, bytes: 0 };
  const d = await db(); const t = d.transaction(['photos', 'blobs'], 'readwrite'); const now = Date.now(); let bytes = 0;
  for (const p of go) { p.expPath = photoPath(p); p.removed = now; p.autoRemoved = true; t.objectStore('photos').put(p); t.objectStore('blobs').delete(p.id); bytes += p.size || 0; }
  await txDone(t);
  if (!quiet) { toast(`Cleared ${go.length} checked photo${go.length > 1 ? 's' : ''} (${mb(bytes)})`); render(); }
  refreshStorage();
  return { n: go.length, bytes };
}

/* ================= Photo viewer ================= */
// The viewer's own pinch and double-tap zoom (works with the screen zoom lock on).
function zoomable(img) {
  if (!img) return;
  let s = 1, x = 0, y = 0, start = null, lastTap = 0, moved = 0;
  const pts = new Map();
  const box = () => { const r = img.getBoundingClientRect(); return { cx: r.left + r.width / 2 - x, cy: r.top + r.height / 2 - y }; };
  const clamp = () => {
    s = Math.min(8, Math.max(1, s));
    if (s < 1.02) { s = 1; x = y = 0; return; }
    const mx = img.clientWidth * (s - 1) / 2, my = img.clientHeight * (s - 1) / 2;
    x = Math.max(-mx, Math.min(mx, x)); y = Math.max(-my, Math.min(my, y));
  };
  const apply = () => { img.style.transform = s === 1 ? '' : `translate(${x}px, ${y}px) scale(${s})`; img.classList.toggle('zoomed', s > 1); };
  const mid = () => { const a = [...pts.values()]; return { x: (a[0].x + a[1].x) / 2, y: (a[0].y + a[1].y) / 2, d: Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y) || 1 }; };
  const seed = () => {
    const b = box();
    if (pts.size >= 2) { const m = mid(); start = { ...b, m, s, ux: (m.x - b.cx - x) / s, uy: (m.y - b.cy - y) / s }; }
    else if (pts.size === 1) { const p = [...pts.values()][0]; start = { px: p.x, py: p.y, x, y, sc: img.closest('.sheet-body') }; start.top = start.sc ? start.sc.scrollTop : 0; }
    else start = null;
  };
  img.addEventListener('pointerdown', e => { pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); moved = 0; seed(); });
  img.addEventListener('pointermove', e => {
    if (!pts.has(e.pointerId) || !start) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (!img.hasPointerCapture(e.pointerId)) try { img.setPointerCapture(e.pointerId); } catch (_) {}
    if (pts.size >= 2) {
      const m = mid(); s = start.s * m.d / start.m.d;
      x = m.x - start.cx - start.ux * s; y = m.y - start.cy - start.uy * s; moved = 99;
    } else {
      const p = [...pts.values()][0], dx = p.x - start.px, dy = p.y - start.py; moved = Math.max(moved, Math.hypot(dx, dy));
      if (s > 1) { x = start.x + dx; y = start.y + dy; }
      else if (start.sc) start.sc.scrollTop = start.top - dy;     // not zoomed: a drag scrolls the panel as usual
    }
    clamp(); apply();
  });
  const up = e => {
    if (!pts.has(e.pointerId)) return;
    const p = pts.get(e.pointerId); pts.delete(e.pointerId);
    if (e.type === 'pointerup' && !pts.size && moved < 10) {
      const now = Date.now();
      if (now - lastTap < 320) {                      // double-tap: zoom in on that spot, or back out
        lastTap = 0;
        if (s > 1) { s = 1; x = y = 0; }
        else { const b = box(); const ux = (p.x - b.cx - x) / s, uy = (p.y - b.cy - y) / s; s = 2.5; x = (p.x - b.cx) - ux * s; y = (p.y - b.cy) - uy * s; }
        clamp(); apply();
      } else lastTap = now;
    }
    seed();
  };
  img.addEventListener('pointerup', up); img.addEventListener('pointercancel', up);
}
/* ---------- Thumbnail size in Unlinked and the Link unlinked picker (1.10.6) ---------- */
const THUMB_SIZES = [['s', 'Small'], ['m', 'Medium'], ['l', 'Large']];
const thumbSize = () => THUMB_SIZES.some(x => x[0] === S.settings.thumbSize) ? S.settings.thumbSize : 's';
function sizeSegHTML() { return `<div class="seg tsz-seg" role="radiogroup" aria-label="Photo size">${THUMB_SIZES.map(([v, l]) => `<button role="radio" data-tsz="${v}" aria-checked="${thumbSize() === v}">${l}</button>`).join('')}</div>`; }
function applyThumbSize(box) { if (!box) return; box.classList.remove('tsz-s', 'tsz-m', 'tsz-l'); box.classList.add('tsz-' + thumbSize()); box.querySelectorAll('[data-tsz]').forEach(b => b.setAttribute('aria-checked', b.dataset.tsz === thumbSize())); }
function sizeClick(e, box) {
  const b = e.target.closest('[data-tsz]'); if (!b) return false;
  S.settings.thumbSize = b.dataset.tsz; saveSettings(); applyThumbSize(box); return true;
}
/* ---------- Drag to select several photos (1.10.4), like the iPhone Photos app ----------
   Put a finger on a photo and slide sideways (then up or down to take in whole rows): every photo between the first
   and the one under the finger is selected, or deselected if the first one was already selected. A swipe that starts
   up or down still scrolls; a tap still toggles one photo. */
let dragEndedAt = 0;
const dragJustEnded = () => Date.now() - dragEndedAt < 350;
function dragSelect(box, attr, isSel, setSel, done) {
  const sel = '[data-' + attr + ']', idOf = el => el.dataset[attr];
  let st = null;
  const mark = (el, on) => {
    el.classList.toggle('sel', on);
    let c = el.querySelector('.chk');
    if (on && !c) { c = document.createElement('span'); c.className = 'chk'; c.textContent = '✓'; el.appendChild(c); }
    if (!on && c) c.remove();
  };
  const scroller = () => box.closest('.sheet-body') || box;
  const update = (x, y) => {
    const hit = document.elementFromPoint(x, y); const cur = hit && hit.closest(sel);
    if (!cur || !box.contains(cur)) return;
    const all = [...box.querySelectorAll(sel)], a = all.indexOf(st.el), b = all.indexOf(cur); if (a < 0 || b < 0) return;
    const lo = Math.min(a, b), hi = Math.max(a, b);
    all.forEach((el, i) => { const id = idOf(el), on = i >= lo && i <= hi ? st.mode : st.before.get(id); setSel(id, on); mark(el, on); });
  };
  const edgeScroll = y => {
    const sc = scroller(), r = sc.getBoundingClientRect();
    clearInterval(st.timer); st.timer = null;
    const v = y > r.bottom - 50 ? 12 : y < r.top + 50 ? -12 : 0;
    if (v) st.timer = setInterval(() => { sc.scrollTop += v; if (st) update(st.lx, st.ly); }, 30);
  };
  box.addEventListener('pointerdown', e => {
    const el = e.target.closest(sel); if (!el || !box.contains(el) || e.target.closest('[data-zoom]')) return;
    const all = [...box.querySelectorAll(sel)];
    st = { el, x: e.clientX, y: e.clientY, lx: e.clientX, ly: e.clientY, active: false, mode: !isSel(idOf(el)), before: new Map(all.map(x => [idOf(x), isSel(idOf(x))])), pid: e.pointerId, timer: null };
  });
  box.addEventListener('pointermove', e => {
    if (!st || e.pointerId !== st.pid) return;
    st.lx = e.clientX; st.ly = e.clientY;
    const dx = e.clientX - st.x, dy = e.clientY - st.y;
    if (!st.active) {
      if (Math.abs(dy) > 10 && Math.abs(dy) >= Math.abs(dx)) { st = null; return; }   // an up-or-down swipe: let it scroll
      if (Math.abs(dx) < 10) return;
      st.active = true; try { box.setPointerCapture(e.pointerId); } catch (_) {}
    }
    e.preventDefault(); update(e.clientX, e.clientY); edgeScroll(e.clientY);
  });
  box.addEventListener('touchmove', e => { if (st && st.active) e.preventDefault(); }, { passive: false });
  box.addEventListener('dragstart', e => { if (e.target.closest(sel)) e.preventDefault(); });   // no native image dragging   // iPhone: don't scroll while selecting
  const end = () => { if (!st) return; const was = st.active; clearInterval(st.timer); st = null; if (was) { dragEndedAt = Date.now(); done(); } };
  box.addEventListener('pointerup', end); box.addEventListener('pointercancel', end);
}
/* ---------- Full-screen photo preview (1.10.3) ----------
   The photo fills the screen: pinch or double-tap to zoom, drag to look around, swipe (or ‹ ›) for the next one.
   opts.isSel / opts.toggle add a Select button (Unlinked, and the Link unlinked picker). */
function previewPhotos(ids, start = 0, opts = {}) {
  ids = ids.filter(id => photoById(id)); if (!ids.length) return;
  let i = Math.max(0, Math.min(ids.length - 1, start)), url = null, token = 0, armed = null;
  const ov = document.createElement('div'); ov.className = 'pv'; ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-label', 'Photo preview');
  ov.innerHTML = `<div class="pv-top"><span class="pv-info"></span><span class="pv-acts"><button class="pv-turn" data-turn="-90" aria-label="Turn left" hidden>⟲</button><button class="pv-turn" data-turn="90" aria-label="Turn right" hidden>⟳</button>${opts.del ? '<button class="pv-del" hidden>Delete</button>' : ''}<button class="pv-x" aria-label="Close">✕</button></span></div>
    <div class="pv-stage"></div>
    <div class="pv-film"></div>
    <div class="pv-bot"><button class="pv-nav" data-pv="-1" aria-label="Previous">‹</button>
      ${opts.toggle ? `<button class="pv-sel">Select</button>` : `<span class="pv-hint">Pinch or double-tap to zoom · swipe for the next photo</span>`}
      <button class="pv-nav" data-pv="1" aria-label="Next">›</button></div>`;
  document.body.appendChild(ov);
  const stage = $('.pv-stage', ov), film = $('.pv-film', ov);
  const freeUrl = () => { if (url) { URL.revokeObjectURL(url); url = null; } };
  const close = () => { token++; freeUrl(); clearTimeout(armed); ov.remove(); document.removeEventListener('keydown', key); opts.onClose && opts.onClose(); };
  const key = e => { if (e.key === 'Escape') close(); if (e.key === 'ArrowRight') go(1); if (e.key === 'ArrowLeft') go(-1); };
  document.addEventListener('keydown', key);
  // the strip of small photos along the bottom: tap one to jump straight to it
  function drawFilm() {
    film.hidden = ids.length < 2;
    film.innerHTML = ids.map(id => `<button class="pv-f" data-f="${id}" aria-label="Photo #${photoById(id).seq}"><img data-thumb="${id}" alt="" draggable="false"></button>`).join('');
    hydrateThumbs(film);
  }
  function marks() {
    const p = photoById(ids[i]);
    film.querySelectorAll('.pv-f').forEach(b => { b.classList.toggle('cur', b.dataset.f === ids[i]); b.classList.toggle('picked', !!opts.isSel && opts.isSel(b.dataset.f)); });
    const cur = film.querySelector('.pv-f.cur'); if (cur) film.scrollLeft = cur.offsetLeft - (film.clientWidth - cur.offsetWidth) / 2;
    ov.querySelector('[data-pv="-1"]').disabled = !i; ov.querySelector('[data-pv="1"]').disabled = i >= ids.length - 1;
    const sb = $('.pv-sel', ov); if (sb) { const on = opts.isSel(p.id); sb.classList.toggle('on', on); sb.textContent = on ? '✓ Selected' : 'Select'; }
    const db = $('.pv-del', ov); if (db) { clearTimeout(armed); armed = null; db.classList.remove('arm'); db.textContent = 'Delete'; db.hidden = !(opts.canDel && opts.canDel(p)); }
    ov.querySelectorAll('.pv-turn').forEach(b => b.hidden = !canTurn(p));
  }
  async function show() {
    const my = ++token, p = photoById(ids[i]); freeUrl();
    stage.style.transition = 'none'; stage.style.transform = '';
    const during = p.component ? (p.defectIds.length ? p.component : 'taken during ' + p.component) : '';
    $('.pv-info', ov).innerHTML = `<b>${i + 1} of ${ids.length}</b> · #${p.seq}${during ? ' · ' + esc(during) : ''}${hasBlob(p) ? '' : ' · thumbnail only'}`;
    marks();
    // the small copy appears at once, and the full-size photo replaces it as soon as it has loaded
    const tsrc = await thumbSrc(p.id); if (my !== token) return;
    if (isVideo(p) && hasBlob(p)) {
      const blob = await get('blobs', p.id); if (my !== token) return;
      if (blob) { url = URL.createObjectURL(blob); stage.innerHTML = `<video class="pv-img" src="${url}" controls playsinline></video>`; return; }
    }
    stage.innerHTML = `<img class="pv-img" src="${tsrc}" alt="" draggable="false">`;
    const img = $('img.pv-img', stage); zoomable(img); swipe(img);
    if (isVideo(p) || !hasBlob(p)) return;
    const blob = await get('blobs', p.id); if (my !== token || !blob) return;
    const u = URL.createObjectURL(blob), pre = new Image();
    pre.onload = () => { if (my !== token || !img.isConnected) { URL.revokeObjectURL(u); return; } url = u; img.src = u; };
    pre.onerror = () => URL.revokeObjectURL(u);
    pre.src = u;
  }
  function go(d) { const n = i + d; if (n < 0 || n >= ids.length) return false; i = n; show(); return true; }
  // swipe left / right to move on (the photo follows the finger), only while the photo isn't zoomed in
  function swipe(img) {
    let sx = null, sy = 0, multi = false, drag = false;
    const back = () => { stage.style.transition = 'transform .15s ease-out'; stage.style.transform = ''; };
    img.addEventListener('pointerdown', e => { if (sx === null) { sx = e.clientX; sy = e.clientY; multi = false; drag = false; stage.style.transition = 'none'; } else { multi = true; if (drag) back(); drag = false; } });
    img.addEventListener('pointermove', e => {
      if (sx === null || multi || img.classList.contains('zoomed')) return;
      const dx = e.clientX - sx, dy = e.clientY - sy;
      if (!drag && Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy)) drag = true;
      if (drag) stage.style.transform = `translateX(${(dx > 0 && !i) || (dx < 0 && i >= ids.length - 1) ? dx / 4 : dx}px)`;   // nothing further that way: resist
    });
    img.addEventListener('pointerup', e => {
      if (sx === null) return; const dx = e.clientX - sx, dy = e.clientY - sy; sx = null;
      const was = drag; drag = false;
      if (multi || img.classList.contains('zoomed')) { if (was) back(); return; }
      const d = dx < 0 ? 1 : -1;
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5 && i + d >= 0 && i + d < ids.length) {
        stage.style.transition = 'transform .12s ease-in'; stage.style.transform = `translateX(${d > 0 ? '-' : ''}100%)`;
        const my = token; setTimeout(() => { if (my === token) go(d); }, 120);
      } else if (was) back();
    });
    img.addEventListener('pointercancel', () => { sx = null; if (drag) back(); drag = false; });
  }
  ov.addEventListener('click', async e => {
    if (e.target.closest('.pv-x')) { close(); return; }
    const n = e.target.closest('[data-pv]'); if (n) { go(+n.dataset.pv); return; }
    const f = e.target.closest('[data-f]'); if (f) { const k = ids.indexOf(f.dataset.f); if (k >= 0 && k !== i) { i = k; show(); } return; }
    if (e.target.closest('.pv-sel')) { opts.toggle(ids[i]); marks(); return; }
    const tn = e.target.closest('[data-turn]');
    if (tn) {   // 1.16.0: turn the photo a quarter turn
      const p = photoById(ids[i]), deg = +tn.dataset.turn, img = $('img.pv-img', stage);
      if (img && !img.classList.contains('zoomed')) { img.style.transition = 'transform .2s'; img.style.transform = `rotate(${deg}deg) scale(.8)`; }
      try { if (await turnPhoto(p, deg)) { if (photoById(ids[i]) === p) show(); toast(`Photo #${p.seq} turned ${deg > 0 ? 'right' : 'left'} · it will be exported again`); } }
      catch (err) { toast('Couldn’t turn the photo: ' + (err.message || err)); if (photoById(ids[i]) === p) show(); }
      return;
    }
    const db = e.target.closest('.pv-del');
    if (db) {
      // two taps, so a photo can't be deleted by a slip of the thumb
      if (!db.classList.contains('arm')) { db.classList.add('arm'); db.textContent = 'Tap again to delete'; clearTimeout(armed); armed = setTimeout(() => { db.classList.remove('arm'); db.textContent = 'Delete'; }, 3000); return; }
      clearTimeout(armed); db.disabled = true; db.textContent = 'Deleting…';
      const p = photoById(ids[i]), seq = p.seq;
      let ok = false; try { ok = await opts.del(p); } catch (_) {}
      db.disabled = false;
      if (!ok) { toast('This photo can’t be deleted any more'); marks(); return; }
      const later = ids.length - 1 - i;
      ids.splice(i, 1);
      toast(`Photo #${seq} deleted${later ? ` · the ${later === 1 ? 'next photo is' : `next ${later} photos are`} renumbered` : ''}`);
      if (!ids.length) { close(); return; }
      i = Math.min(i, ids.length - 1); drawFilm(); show();
    }
  });
  drawFilm(); show();
}
async function viewPhoto(id) {
  const p = photoById(id); if (!p) return;
  const blob = hasBlob(p) ? await get('blobs', id) : null; let url = blob ? URL.createObjectURL(blob) : '';
  const tsrc = url ? '' : await thumbSrc(id);
  const comp = !p.defectIds.length && ctx().unit === p.unit && ctx().component ? ctx().component : p.component;
  const here = ctx().unit === p.unit && comp === ctx().component;
  const ds = here ? defectsHere(comp) : isMulti(comp) ? [] : defectsFor(comp);   // an item's conditions are linked from that item
  const vg = here ? itemCid(generalId(comp), curItem()) : isMulti(comp) ? null : generalId(comp);
  const draw = el => {
    $('.sheet-body', el).innerHTML = `${isVideo(p) && url ? `<video class="viewer-img" src="${url}" controls playsinline preload="metadata"></video>` : `<div class="viewer-wrap"><img class="viewer-img zoomable" src="${url || tsrc}" alt="" draggable="false"></div><p class="note viewer-hint">Pinch or double-tap the photo to zoom.</p>`}
      ${url ? '' : `<p class="note">The full-size file was exported and removed from this phone to free space${p.chk ? ` (checked in a saved ZIP on ${new Date(p.chk.t).toLocaleDateString()})` : ''}. This is the thumbnail.</p>`}
      ${canTurn(p) ? '<div class="turn-row"><button class="mini" data-vturn="-90">⟲ Turn left</button><button class="mini" data-vturn="90">⟳ Turn right</button></div>' : ''}
      <div class="fname">${esc(p.name)}</div>
      <div class="path">Original: ${esc(origNameOf(p))}</div>
      <div class="path">${esc(photoPath(p))} · ${fmtTime(p.takenAt)} · ${mb(p.size || 0)}</div>
      <div class="section-h">Proves</div>
      ${p.defectIds.length ? p.defectIds.map(d => { const df = condById(d); return `<div class="link-row"><span>${esc(df ? df.label : d)}</span><span class="acts"><button class="mini" data-unlink="${d}">Unlink</button></span></div>`; }).join('') : '<p class="note">Not linked to a condition yet.</p>'}
      <div class="section-h">Link to another condition</div>
      ${ds.filter(d => !p.defectIds.includes(d.id)).map(d => `<div class="link-row"><span>${esc(d.label)}</span><span class="acts">${linkActs(d)}</span></div>`).join('')}
      ${comp && vg && !p.defectIds.includes(vg) ? `<div class="link-row general-row"><span><b>General photo</b> · ${esc(comp)}<span class="sub">Not one particular condition</span></span><span class="acts"><button class="mini" data-link="${esc(vg)}">Link</button></span></div>` : ''}
      <button class="add-row" id="vp-other">Link to a condition in another component…</button>`;
  };
  openSheet({
    title: 'Photo', body: '', foot: `<button class="btn" data-close>Done</button>`,
    mount(el, close) {
      draw(el); zoomable($('.viewer-img.zoomable', el));
      el.addEventListener('click', async e => {
        if (e.target.closest('#vp-other')) { close(); linkSheet([p], false, { other: true }); return; }
        const tv = e.target.closest('[data-vturn]');
        if (tv) {
          tv.disabled = true;
          try { if (await turnPhoto(p, +tv.dataset.vturn)) { const nb = await get('blobs', p.id); if (nb) { if (url) URL.revokeObjectURL(url); url = URL.createObjectURL(nb); } draw(el); zoomable($('.viewer-img.zoomable', el)); toast('Turned · it will be exported again'); } }
          catch (err) { toast('Couldn’t turn the photo: ' + (err.message || err)); tv.disabled = false; }
          return;
        }
        const b = e.target.closest('[data-unlink],[data-link],[data-link1],[data-linkans]');
        if (b) {
          if (b.dataset.unlink) {
            // a removed photo is only a thumbnail here: make unlinking it a deliberate, second step
            if (p.removed) {
              const df = condById(b.dataset.unlink);
              if (!await confirmSheet('Unlink a removed photo?', `${p.name} was exported and removed from this phone, so only its thumbnail is left.\n\nIf you unlink it, it no longer proves “${df ? df.label : b.dataset.unlink}”, and the next spreadsheet export won’t link to it. The exported file on the PC isn’t affected, and you can link it again from this photo.\n\nCheck that this is the right photo.`, 'Unlink', true)) return;
            }
            await unlinkPhoto(p, b.dataset.unlink);
          }
          else await linkPhoto(p, b.dataset.link || b.dataset.link1 || b.dataset.linkans, b.dataset.link1 ? '1' : null);
          draw(el); zoomable($('.viewer-img.zoomable', el)); render();
          if (b.dataset.linkans) askAnswer(p.unit, b.dataset.linkans);
          return;
        }
      });
    },
    onClose() { url && URL.revokeObjectURL(url); }
  });
}

/* ================= Results / notes ================= */
async function setResult(defectId, v) {
  const { unit } = ctx();
  await flushNotes();
  const o = await ensureObs(unit, defectId);
  o.value = o.value === v ? '' : v;
  if (o.value && isTyped(defectById(defectId))) o.ans = '';   // NA / NR replaces a typed answer
  o.updatedAt = Date.now(); o.inspector = S.settings.initials;
  await put('obs', o);
  renderDefect(defectId);
  renderProgress();
}
// Notes save shortly after typing stops. Each pending note remembers the project and unit it was typed at,
// so moving to another unit (or project) straight after typing can never put it in the wrong place.
const noteTimers = new Map();   // "projectId|unit|defectId" -> { pid, unit, defectId, text, t }
function saveNote(defectId, text, field = 'notes') {
  if (!S.project) return;
  const pid = S.project.id, unit = ctx().unit, k = pid + '|' + unit + '|' + defectId + '|' + field;
  const prev = noteTimers.get(k); if (prev) clearTimeout(prev.t);
  const job = { pid, unit, defectId, text, field };
  job.t = setTimeout(() => commitNote(k), 350);
  noteTimers.set(k, job);
}
function commitNote(k) {
  const j = noteTimers.get(k); if (!j) return Promise.resolve();
  noteTimers.delete(k); clearTimeout(j.t);
  const key = j.pid + '|' + j.unit + '|' + j.defectId;
  const blank = () => {
    const d = S.project && S.project.id === j.pid ? defectById(j.defectId) : null;
    return { key, projectId: j.pid, unit: j.unit, defectId: j.defectId, component: d ? d.component : (isGeneral(j.defectId) ? splitCid(j.defectId).base.split('::')[1] : ''), value: '', notes: '', photoIds: [], updatedAt: 0 };
  };
  // a typed answer replaces NA / NR (and the other way round, in setResult)
  const apply = o => { o[j.field] = j.text; if (j.field === 'ans' && String(j.text).trim()) o.value = ''; o.updatedAt = Date.now(); o.inspector = S.settings.initials; return o; };
  if (S.project && S.project.id === j.pid) {          // updated in memory straight away, so a re-draw shows it
    let o = S.obs.get(key); if (!o) { o = blank(); S.obs.set(key, o); }
    apply(o);
    return put('obs', o);
  }
  return get('obs', key).then(o => put('obs', apply(o || blank())));
}
function flushNotes() { return Promise.all([...noteTimers.keys()].map(commitNote)); }
document.addEventListener('visibilitychange', () => { if (document.hidden) flushNotes(); });
window.addEventListener('pagehide', () => flushNotes());

/* ================= Rendering ================= */
function render() {
  flushNotes();                          // pending notes are saved (to where they were typed) before anything re-draws
  const app = $('#app');
  if (S.settings.initials && S.project && dtIsOn()) { dtRender(app); return; }   // 1.19.0: destructive testing has its own screens
  document.documentElement.classList.remove('dt-mode');
  if (!S.settings.initials || !S.project) { renderWelcome(app); return; }
  const p = S.project; const st = p.state;
  const view = curView(), B = view === 'building';
  const order = unitsInOrder(view);
  const ui = order.findIndex(u => u.label === st.unit);
  const unit = order[ui];
  const W = B ? 'Building' : 'Unit';
  const schedTag = unit && unit.sched != null ? `Scheduled${unit.schedLabel && unit.schedLabel !== 'added' ? ' · ' + unit.schedLabel : ''}` : '';
  app.innerHTML = `
    <header class="tag">${testBandHTML()}
      <div class="tag-top"><span class="proj">${esc(p.number)}${p.name ? ' · ' + esc(p.name) : ''} · ${esc(S.settings.initials)}</span>
        ${dtHas() ? '<button class="dt-pill" id="go-dt" aria-label="Go to destructive testing">DT ›</button>' : ''}<button class="icon-btn" id="menu" aria-label="Menu">☰</button></div>
      ${hasBldgs() ? `<div class="view-seg" role="tablist" aria-label="Units or buildings"><button role="tab" data-view="unit" aria-selected="${!B}">Units</button><button role="tab" data-view="building" aria-selected="${B}">Buildings${p.bldgComps && p.bldgComps.length ? ' · ' + esc(p.bldgComps.join(', ')) : ''}</button></div>` : ''}
      <div class="tag-unit">
        <button class="step" id="prev" aria-label="Previous ${W.toLowerCase()}" ${ui <= 0 ? 'disabled' : ''}>‹</button>
        <button class="unit-btn${B ? ' bldg' : ''}" id="unit"><span class="lbl">${W}</span><span class="val${unit && unit.label.length > 14 ? ' long' : ''}">${unit ? esc(unit.label) : 'Select ' + W.toLowerCase()}</span>${unit && (unit.desc || schedTag) ? `<span class="sub">${esc([unit.desc, schedTag].filter(Boolean).join(' · '))}</span>` : ''}</button>
        <button class="step" id="next" aria-label="Next ${W.toLowerCase()}" ${ui < 0 || ui >= order.length - 1 ? 'disabled' : ''}>›</button>
      </div>
      <div class="comp-row"><button class="comp-btn" id="comp"><span>${st.component ? esc(st.component) : 'Select component'}</span><span class="chev">▾</span></button>
        <span class="progress" id="progress"></span></div>
    </header>
    <main id="list"></main>
    <nav class="bar">
      <div class="bar-top"><button class="lib-btn" id="lib" aria-label="Add photos and videos from library">＋ Library</button>${stepperHTML()}</div>
      <button class="side" id="tray">Unlinked<span class="n" id="tray-n">0</span></button>
      <button class="shutter" id="shoot" aria-label="Take photo"><span>Photo</span></button>
      <button class="side" id="export">Export</button>
    </nav>`;
  $('#menu').onclick = openMenu;
  if ($('#go-dt')) $('#go-dt').onclick = () => dtEnter();
  $('#unit').onclick = () => pickUnit(view);
  document.querySelectorAll('.view-seg [data-view]').forEach(b => b.onclick = () => switchView(b.dataset.view));
  $('#comp').onclick = pickComponent;
  $('#prev').onclick = () => stepUnit(-1);
  $('#next').onclick = () => stepUnit(1);
  $('#shoot').onclick = () => capture(null);
  $('#tray').onclick = openTray;
  $('#lib').onclick = fromLibrary;
  $('#export').onclick = openExport;
  renderList(); renderProgress();
}
function renderProgress() {
  const el = $('#progress'); if (!el) return;
  const st = S.project.state;
  if (st.unit && st.component) { const it = curItem(); const pr = it ? itemProgress(st.unit, st.component, it) : unitProgress(st.unit, st.component); el.innerHTML = isMulti(st.component) && !it ? '' : `<b>${pr.n}</b>/${pr.total} recorded`; } else el.textContent = '';
  const tn = $('#tray-n'); if (tn) { const n = st.unit && st.component ? trayPhotos().length : 0; tn.textContent = n; tn.style.visibility = n ? 'visible' : 'hidden'; }
}
function defectHTML(d) {
  const { unit } = ctx();
  const o = getObs(unit, d.id) || { value: '', notes: '', photoIds: [] };
  const photos = o.photoIds.map(photoById).filter(Boolean);
  const open = S.openNotes.has(d.id) || !!o.notes;
  // 1.10.2: a recorded choice, text or number colours the condition (blue), like 1 / 0 / NA / NR do
  const dv = o.value || (isTyped(d) && o.ans != null && String(o.ans).trim() ? 'ans' : '');
  return `<section class="defect" data-d="${d.id}" data-v="${dv}">
    <h3 class="d-title">${d.code ? `<span class="code">${esc(d.code)}</span>` : ''}${esc(d.label)}${d.units ? ` <span class="added">${esc(d.units)}</span>` : ''}${d.added ? ' <button class="added edit-added" data-edit-def="' + esc(d.baseId || d.id) + '">Added on site · Edit</button>' : d.orphan ? ' <span class="added">No longer in the import file</span>' : ''}</h3>
    ${isTyped(d) ? answerHTML(d, o) : `<div class="results" role="group" aria-label="Result">
      ${RESULTS.map(r => `<button class="res" data-r="${r}" aria-pressed="${o.value === r}">${r}</button>`).join('')}
    </div>`}
    <div class="d-actions">
      <button class="chip${photos.length ? ' has' : ''}" data-act="photo">📷 Photo${photos.length ? ' · ' + photos.length : ''}</button>
      <button class="chip" data-act="attach">Link unlinked</button>
      <button class="chip${o.notes ? ' has' : ''}" data-act="note">Note</button>
    </div>
    ${o.value === '1' && !photos.length ? '<div class="warn">Defective — no photo linked yet</div>' : ''}
    ${photos.length ? `<div class="thumbs">${photos.map(p => thumbHTML(p, { badge: '#' + p.seq })).join('')}</div>` : ''}
    ${open ? `<textarea class="notes" data-note="${d.id}" placeholder="Notes for this condition">${esc(o.notes)}</textarea>` : ''}
  </section>`;
}
// Number, Text and Choice answers (1.10.0). NA / NR stay available.
function answerHTML(d, o) {
  const a = answerOf(d), ans = o.ans != null ? String(o.ans) : '';
  let box = '';
  if (a === 'choice') {
    const onList = d.choices.includes(ans), other = ans && !onList;
    box = `<div class="choices" role="group" aria-label="Answer">${d.choices.map(c => `<button class="res ch" data-ch="${esc(c)}" aria-pressed="${ans === c}">${esc(c)}</button>`).join('')}
      ${d.other ? `<button class="res ch" data-ch-other aria-pressed="${!!other}">Other</button>` : ''}</div>
      ${d.other && (other || S.openNotes.has('other|' + d.id)) ? `<input class="ans-in" data-ans="${esc(d.id)}" value="${esc(other ? ans : '')}" placeholder="Type the ${esc(d.label.replace(/\?$/, '').toLowerCase())}" autocomplete="off">` : ''}`;
  } else if (a === 'number') {
    const v = parseMeasure(ans);
    box = `<div class="ans-row"><input class="ans-in num" data-ans="${esc(d.id)}" value="${esc(ans)}" placeholder="${d.units === 'count' ? 'Count, e.g. 3' : d.units ? 'e.g. 41 1/2 (' + esc(d.units) + ')' : 'Number'}" autocomplete="off" enterkeyhint="done">
      <span class="ans-dec" data-dec="${esc(d.id)}">${ans ? (v == null ? '⚠ not a number' : '= ' + v + (d.units ? ' ' + esc(d.units) : '')) : ''}</span></div>`;
  } else {
    box = `<input class="ans-in" data-ans="${esc(d.id)}" value="${esc(ans)}" placeholder="Type the answer" autocomplete="off" enterkeyhint="done">`;
  }
  return `<div class="answer">${box}<div class="results na-nr" role="group" aria-label="Not applicable or not recorded">
    ${TYPED_RESULTS.map(r => `<button class="res" data-r="${r}" aria-pressed="${o.value === r}">${r}</button>`).join('')}</div></div>`;
}
// The item bar above a Multiple component's list: Window 2 of 5, with ‹ › and + Add window.
function itemBarHTML() {
  const st = S.project.state, items = itemsOf(st.unit, st.component), n = curItem(), i = items.findIndex(x => x.n === n);
  return `<div class="item-bar"><button class="step" id="it-prev" aria-label="Previous" ${i <= 0 ? 'disabled' : ''}>‹</button>
    <button class="item-btn" id="it-pick"><span class="lbl">${items.length ? `${i + 1} of ${items.length} · tap to list` : esc(st.component)}</span><span class="val">${n ? esc(itemLabel(st.unit, st.component, n)) : 'None yet'}</span></button>
    <button class="step" id="it-next" aria-label="Next" ${i < 0 || i >= items.length - 1 ? 'disabled' : ''}>›</button>
    <button class="btn" id="it-add">+ Add</button></div>`;
}
function renderList() {
  const list = $('#list'); if (!list) return;
  const st = S.project.state;
  if (!st.unit || !st.component) {
    const B = curView() === 'building';
    list.innerHTML = `<div class="empty"><h2>${!st.unit ? (B ? 'Pick a building' : 'Pick the unit you’re at') : 'Pick a component'}</h2>
      <button class="btn" style="max-width:280px;margin-top:12px" id="pick">${!st.unit ? (B ? 'Choose building' : 'Choose unit') : 'Choose component'}</button></div>`;
    $('#pick').onclick = !st.unit ? () => pickUnit(curView()) : pickComponent;
    return;
  }
  const multi = isMulti(st.component);
  if (multi && !curItem()) {
    const items = itemsOf(st.unit, st.component);
    if (items.length) { st.item = st.item || {}; st.item[itemsKey(st.unit, st.component)] = items[0].n; saveProject(); }
    else {
      list.innerHTML = itemBarHTML() + `<div class="empty"><h2>No ${esc(st.component.toLowerCase())}s yet</h2>Each ${esc(st.component.toLowerCase())} at this ${kindWord(st.unit).toLowerCase()} gets its own form.<button class="btn" style="max-width:280px;margin-top:12px" id="it-add2">+ Add ${esc(st.component.toLowerCase())}</button></div>`;
      bindItemBar(list); $('#it-add2').onclick = addItem; return;
    }
  }
  const ds = defectsHere(st.component);
  const key = st.unit + '|' + st.component; if (CF.key !== key) { CF.key = key; CF.q = ''; }   // the search starts afresh at each unit and component
  list.innerHTML = (multi ? itemBarHTML() : '') + (ds.length ? condToolsHTML() : `<div class="empty"><h2>No conditions yet</h2>${esc(st.component)} has no defect conditions. Add the first one below.</div>`)
    + ds.map(defectHTML).join('') + `<div class="cf-none" hidden></div><div class="cf-other" hidden></div>
    <button class="add-row" id="add-defect">+ Add defect condition to ${esc(st.component)}</button>
    ${generalHTML()}`;
  $('#add-defect').onclick = addDefectSheet;
  if (multi) bindItemBar(list);
  if (ds.length) bindCondTools(list);
  hydrateThumbs(list);
}
/* 1.16.0: filter the conditions (All / To do / Recorded) and search them by name or code. The search also lists matches
   in the unit's other components; tap one to go there. The filter is applied when the list is drawn or the filter
   changes, so a condition you've just recorded stays on screen (to fix a slip) until the list is next redrawn. */
const CF = { key: '', q: '' };
const condFilter = () => ['todo', 'done'].includes(S.settings.condFilter) ? S.settings.condFilter : 'all';
function condToolsHTML() {
  const f = condFilter();
  return `<div class="cond-tools"><div class="cf-row"><input class="search cf-q" type="search" value="${esc(CF.q)}" placeholder="Search conditions" aria-label="Search conditions" autocomplete="off" enterkeyhint="search">
      <div class="seg cf-seg" role="radiogroup" aria-label="Show">${[['all', 'All'], ['todo', 'To do'], ['done', 'Recorded']].map(([v, l]) => `<button role="radio" data-cf="${v}" aria-checked="${f === v}">${l}</button>`).join('')}</div></div>
    <div class="cf-count" hidden></div></div>`;
}
function bindCondTools(list) {
  const qi = $('.cf-q', list);
  qi.addEventListener('input', () => { CF.q = qi.value; applyCondFilter(); });
  list.querySelectorAll('[data-cf]').forEach(b => b.onclick = () => { S.settings.condFilter = b.dataset.cf; saveSettings(); list.querySelectorAll('[data-cf]').forEach(x => x.setAttribute('aria-checked', x === b)); applyCondFilter(); });
  applyCondFilter();
}
function applyCondFilter() {
  const list = $('#list'); if (!list || !$('.cond-tools', list)) return;
  const st = S.project.state, f = condFilter(), words = CF.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hit = d => { const t = ((d.code || '') + ' ' + d.label).toLowerCase(); return words.every(w => t.includes(w)); };
  const ds = defectsHere(st.component); let shown = 0;
  for (const d of ds) {
    const el = list.querySelector(`.defect[data-d="${CSS.escape(d.id)}"]`); if (!el) continue;
    const rec = recorded(getObs(st.unit, d.id));
    const show = hit(d) && (f === 'all' || (f === 'done') === rec);
    el.hidden = !show; if (show) shown++;
  }
  const filtered = f !== 'all' || words.length;
  const cnt = $('.cf-count', list); cnt.hidden = !filtered;
  if (filtered) cnt.innerHTML = `Showing ${shown} of ${ds.length} condition${ds.length === 1 ? '' : 's'} <button class="mini" id="cf-clear">Show all</button>`;
  const none = $('.cf-none', list); none.hidden = !(filtered && !shown);
  if (!none.hidden) none.innerHTML = `<p class="note">${words.length ? `No ${f === 'todo' ? 'condition still to do' : f === 'done' ? 'recorded condition' : 'condition'} here matches “${esc(CF.q.trim())}”.` : f === 'todo' ? '✓ Every condition here is recorded.' : 'Nothing recorded here yet.'}</p>`;
  const cl = $('#cf-clear', list); if (cl) cl.onclick = () => { CF.q = ''; $('.cf-q', list).value = ''; S.settings.condFilter = 'all'; saveSettings(); list.querySelectorAll('[data-cf]').forEach(x => x.setAttribute('aria-checked', x.dataset.cf === 'all')); applyCondFilter(); };
  // matches in the unit's other components
  const oth = $('.cf-other', list), rows = [];
  if (words.length) for (const c of compsFor(st.unit)) {
    if (c === st.component) continue;
    for (const d of defectsFor(c).filter(hit)) rows.push(`<button class="cf-go" data-cf-comp="${esc(c)}" data-cf-d="${esc(d.id)}"><span>${d.code ? `<b>${esc(d.code)}</b> ` : ''}${esc(d.label)}<span class="sub">${esc(c)}${isMulti(c) ? ' · one per item' : ''}</span></span><span class="meta">›</span></button>`);
  }
  oth.hidden = !rows.length;
  if (rows.length) {
    oth.innerHTML = `<div class="section-h">In other components · ${rows.length}</div>${rows.slice(0, 40).join('')}${rows.length > 40 ? `<p class="note">…and ${rows.length - 40} more. Type more of the name to narrow it down.</p>` : ''}`;
    oth.querySelectorAll('[data-cf-comp]').forEach(b => b.onclick = async () => {
      const c = b.dataset.cfComp, did = b.dataset.cfD;
      st.component = c; CF.key = st.unit + '|' + c; CF.q = '';
      await saveProject(); render();
      const n = isMulti(c) ? curItem() : null, el = document.querySelector(`.defect[data-d="${CSS.escape(itemCid(did, n))}"]`);
      if (el) { el.hidden = false; el.scrollIntoView({ block: 'center' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1600); }
    });
  }
}
// The component's General notes & photos box (photos here belong to the unit and component, not one defect).
function generalHTML() {
  const st = S.project.state, gid = itemCid(generalId(st.component), curItem()), g = getObs(st.unit, gid);
  const photos = g ? (g.photoIds || []).map(photoById).filter(Boolean) : [];
  return `<section class="defect general" data-d="${esc(gid)}"><h3 class="d-title">General notes &amp; photos — ${esc(st.unit)} · ${esc(st.component)}${curItem() ? ' · ' + esc(itemLabel(st.unit, st.component, curItem())) : ''}</h3>
      <div class="d-actions">
        <button class="chip${photos.length ? ' has' : ''}" data-act="photo">📷 Photo${photos.length ? ' · ' + photos.length : ''}</button>
        <button class="chip" data-act="attach">Link unlinked</button>
      </div>
      ${photos.length ? `<div class="thumbs">${photos.map(p => thumbHTML(p, { badge: '#' + p.seq })).join('')}</div>` : ''}
      <textarea class="notes" data-note="${esc(gid)}" placeholder="Anything else at this ${kindWord(st.unit).toLowerCase()} for this component">${esc(g ? g.notes : '')}</textarea></section>`;
}
function renderDefect(id) {
  const el = document.querySelector(`.defect[data-d="${CSS.escape(id)}"]`); if (!el) return;
  if (isGeneral(id)) {
    if (id !== itemCid(generalId(S.project.state.component), curItem())) return;
    const tmp = document.createElement('div'); tmp.innerHTML = generalHTML();
    el.replaceWith(tmp.firstElementChild); hydrateThumbs(document.querySelector(`.defect[data-d="${CSS.escape(id)}"]`)); return;
  }
  const d = defectById(id); const tmp = document.createElement('div'); tmp.innerHTML = defectHTML(d);
  el.replaceWith(tmp.firstElementChild); hydrateThumbs(document.querySelector(`.defect[data-d="${id}"]`));
}
document.addEventListener('click', e => {
  const list = e.target.closest('#list'); if (!list) return;
  const sec = e.target.closest('.defect[data-d]'); if (!sec) return;
  const id = sec.dataset.d;
  const ed = e.target.closest('[data-edit-def]'); if (ed) { editDefectSheet(ed.dataset.editDef); return; }
  const ch = e.target.closest('[data-ch]'); if (ch) { setAnswer(id, ch.dataset.ch); return; }
  const oth = e.target.closest('[data-ch-other]'); if (oth) { const o = getObs(ctx().unit, id), d = defectById(id); if (o && o.ans && !d.choices.includes(o.ans)) { setAnswer(id, o.ans); return; } S.openNotes.add('other|' + id); renderDefect(id); const t = document.querySelector(`[data-ans="${CSS.escape(id)}"]`); t && t.focus(); return; }
  const r = e.target.closest('.res'); if (r) { setResult(id, r.dataset.r); return; }
  const th = e.target.closest('[data-photo]'); if (th) { viewPhoto(th.dataset.photo); return; }
  const a = e.target.closest('[data-act]'); if (!a) return;
  if (a.dataset.act === 'photo') capture(id);
  if (a.dataset.act === 'note') { S.openNotes.add(id); renderDefect(id); const t = document.querySelector(`[data-note="${id}"]`); t && t.focus(); }
  if (a.dataset.act === 'attach') attachToDefect(id);
});
document.addEventListener('input', e => {
  const t = e.target.closest('[data-note]'); if (t) saveNote(t.dataset.note, t.value);
  const a = e.target.closest('[data-ans]');
  if (a) {
    const id = a.dataset.ans; saveNote(id, a.value, 'ans');
    const sec = a.closest('.defect');
    if (sec) { if (a.value.trim()) { sec.querySelectorAll('.na-nr .res').forEach(b => b.setAttribute('aria-pressed', 'false')); sec.dataset.v = 'ans'; } else if (sec.dataset.v === 'ans') sec.dataset.v = ''; }
    const dec = document.querySelector(`[data-dec="${CSS.escape(id)}"]`);
    if (dec) { const d = defectById(id), v = parseMeasure(a.value); dec.textContent = a.value.trim() ? (v == null ? '⚠ not a number' : '= ' + v + (d && d.units ? ' ' + d.units : '')) : ''; }
    clearTimeout(progT); progT = setTimeout(renderProgress, 400);
  }
});
let progT;
// Tap a choice to pick it; tap it again to clear it.
async function setAnswer(defectId, v) {
  await flushNotes();
  const o = await ensureObs(ctx().unit, defectId);
  o.ans = o.ans === v ? '' : v; if (o.ans) o.value = '';
  o.updatedAt = Date.now(); o.inspector = S.settings.initials;
  await put('obs', o);
  S.openNotes.delete('other|' + defectId);
  renderDefect(defectId); renderProgress();
}

/* ---------- Items (each window / door): add, step, rename, delete ---------- */
function setItem(n) { const st = S.project.state; st.item = st.item || {}; st.item[itemsKey(st.unit, st.component)] = n; }
async function addItem() {
  const p = S.project, st = p.state; if (!st.unit || !isMulti(st.component)) return;
  const k = itemsKey(st.unit, st.component); p.inst = p.inst || {};
  const list = p.inst[k] = p.inst[k] || [];
  const n = Math.max(0, ...list.map(x => x.n)) + 1;
  list.push({ n, label: `${st.component} ${n}`, at: Date.now() });
  setItem(n); await saveProject(); render(); window.scrollTo(0, 0);
  toast(`${st.component} ${n} added`);
}
async function stepItem(dir) {
  const st = S.project.state, items = itemsOf(st.unit, st.component), i = items.findIndex(x => x.n === curItem());
  const nx = items[i + dir]; if (!nx) return;
  await flushNotes(); setItem(nx.n); await saveProject(); render(); window.scrollTo(0, 0);
}
function bindItemBar(root) {
  const b = id => root.querySelector('#' + id);
  if (b('it-prev')) b('it-prev').onclick = () => stepItem(-1);
  if (b('it-next')) b('it-next').onclick = () => stepItem(1);
  if (b('it-add')) b('it-add').onclick = addItem;
  if (b('it-pick')) b('it-pick').onclick = pickItem;
}
function itemData(unit, comp, n) {
  const ids = new Set([...defectsFor(comp).map(d => itemCid(d.id, n)), itemCid(generalId(comp), n)]);
  const obs = [...S.obs.values()].filter(o => o.unit === unit && ids.has(o.defectId));
  const photos = S.photos.filter(ph => ph.unit === unit && ph.defectIds.some(x => ids.has(x)));
  return { ids, obs, results: obs.filter(recorded).length, notes: obs.filter(o => o.notes && o.notes.trim()).length, photos };
}
function pickItem() {
  const p = S.project, st = p.state, comp = st.component, unit = st.unit;
  const draw = el => {
    const items = itemsOf(unit, comp);
    $('.sheet-body', el).innerHTML = items.length ? `<ul class="list">${items.map(it => { const pr = itemProgress(unit, comp, it.n); const done = pr.total && pr.n === pr.total;
      return `<li><div class="item-row"><button data-it="${it.n}" aria-current="${it.n === curItem()}"><span>${esc(it.label)}</span><span class="meta${done ? ' done' : ''}">${done ? '✓ ' : ''}${pr.n}/${pr.total}</span></button>
        <button class="mini" data-it-ren="${it.n}">Rename</button><button class="mini red" data-it-del="${it.n}">Delete</button></div></li>`; }).join('')}</ul>`
      : `<p class="note">No ${esc(comp.toLowerCase())}s at this ${kindWord(unit).toLowerCase()} yet.</p>`;
  };
  openSheet({
    title: `${comp}s at ${unit}`, body: '', foot: `<button class="btn" id="it-add3">+ Add ${esc(comp.toLowerCase())}</button>`,
    mount(el, close) {
      draw(el);
      $('#it-add3', el).onclick = () => { close(); addItem(); };
      el.querySelector('.sheet-body').addEventListener('click', async e => {
        const go = e.target.closest('[data-it]'); if (go) { await flushNotes(); setItem(+go.dataset.it); await saveProject(); close(); render(); return; }
        const rn = e.target.closest('[data-it-ren]'); if (rn) { const n = +rn.dataset.itRen; const v = await promptSheet(`Rename ${itemLabel(unit, comp, n)}`, 'Name', itemLabel(unit, comp, n)); if (v == null) return;
          const it = itemsOf(unit, comp).find(x => x.n === n); if (!v.trim()) { toast('Enter a name'); return; } it.label = v.trim(); for (const ph of itemData(unit, comp, n).photos) { syncExport(ph); await savePhotoMeta(ph); } await saveProject(); draw(el); render(); return; }
        const dl = e.target.closest('[data-it-del]'); if (dl) { await deleteItem(unit, comp, +dl.dataset.itDel); draw(el); render(); }
      });
    }
  });
}
async function deleteItem(unit, comp, n) {
  const p = S.project, lbl = itemLabel(unit, comp, n), x = itemData(unit, comp, n);
  const lost = [x.results && `${x.results} result${x.results > 1 ? 's' : ''}`, x.notes && `${x.notes} note${x.notes > 1 ? 's' : ''}`].filter(Boolean).join(' and ');
  if (!await confirmSheet(`Delete ${lbl}?`, `${lost ? `Its ${lost} will be deleted.` : 'It has no results or notes yet.'}${x.photos.length ? ` Its ${x.photos.length} photo${x.photos.length > 1 ? 's go' : ' goes'} back to Unlinked (photos are never deleted).` : ''}`, 'Delete', true)) return false;
  await flushNotes();
  for (const ph of x.photos) for (const id of [...ph.defectIds]) if (x.ids.has(id)) await unlinkPhoto(ph, id);
  await deleteObsWhere(o => o.unit === unit && x.ids.has(o.defectId));
  const k = itemsKey(unit, comp); p.inst[k] = (p.inst[k] || []).filter(it => it.n !== n);
  if (curItem() === null && p.inst[k].length) setItem(p.inst[k][p.inst[k].length - 1].n);
  await saveProject(); toast(`${lbl} deleted`); return true;
}
// A one-line text question. Resolves with the text, or null if cancelled.
function promptSheet(title, label, value) {
  return new Promise(res => {
    let done = false;
    openSheet({ title, body: `<div class="field"><label for="pr-in">${esc(label)}</label><input id="pr-in" value="${esc(value || '')}" autocomplete="off"></div>`,
      foot: `<button class="btn ghost" data-close>Cancel</button><button class="btn" id="pr-ok">Save</button>`,
      mount(el, close) { const i = $('#pr-in', el); i.focus(); i.select(); const ok = () => { done = true; close(); res(i.value); }; $('#pr-ok', el).onclick = ok; i.onkeydown = e => { if (e.key === 'Enter') ok(); }; },
      onClose() { if (!done) res(null); } });
  });
}

function attachToDefect(defectId) {
  const ps = trayPhotos(); const d = condById(defectId);
  if (!ps.length) { toast(`No unlinked photos at this ${kindWord(ctx().unit).toLowerCase()} — use the big camera button first`); return; }
  const chosen = new Set();
  openSheet({
    title: 'Link unlinked photos',
    body: `${sizeSegHTML()}<p class="note">Pick the photos that prove <b>${esc(d.label)}</b>. Unlinked photos from every component at this ${kindWord(ctx().unit).toLowerCase()} are shown.</p><div id="pick-grid"></div>`,
    foot: `<button class="btn ghost" data-close>Cancel</button><button class="btn" id="go" disabled>Link</button>`,
    mount(el, close) {
      const grid = $('#pick-grid', el);
      const draw = () => {
        grid.innerHTML = trayGroupsHTML(ps, p => `<button class="thumb${chosen.has(p.id) ? ' sel' : ''}" data-pick="${p.id}"><img data-thumb="${p.id}" alt="" draggable="false">${chosen.has(p.id) ? '<span class="chk">✓</span>' : ''}${isVideo(p) ? '<span class="play" aria-hidden="true">▶</span>' : ''}<span class="badge">#${p.seq}</span>${zoomIcon(p.id)}</button>`);
        hydrateThumbs(grid); $('#go', el).disabled = !chosen.size; $('#go', el).textContent = 'Link' + (chosen.size ? ' ' + chosen.size : '');
      };
      draw();
      applyThumbSize($('.sheet-body', el)); $('.sheet-body', el).addEventListener('click', e => { if (sizeClick(e, $('.sheet-body', el))) draw(); });
      dragSelect(grid, 'pick', id => chosen.has(id), (id, on) => { on ? chosen.add(id) : chosen.delete(id); }, () => draw());
      grid.onclick = e => {
        if (dragJustEnded()) return;
        const z = e.target.closest('[data-zoom]');
        if (z) { previewPhotos(ps.map(x => x.id), ps.findIndex(x => x.id === z.dataset.zoom), { isSel: id => chosen.has(id), toggle: id => { chosen.has(id) ? chosen.delete(id) : chosen.add(id); draw(); } }); return; }
        const b = e.target.closest('[data-pick]'); if (!b) return; const id = b.dataset.pick; chosen.has(id) ? chosen.delete(id) : chosen.add(id); draw(); };
      $('#go', el).onclick = async () => { for (const id of chosen) await linkPhoto(photoById(id), defectId, null); close(); renderDefect(defectId); renderProgress(); toast('Linked'); };
    }
  });
}

/* ================= Welcome / settings / menu ================= */
function renderWelcome(app) {
  const needInitials = !S.settings.initials;
  app.innerHTML = `${testBandHTML()}<div class="welcome">
    <span class="stamp">Site Defects</span>
    <h1>${needInitials ? 'Set up this phone' : 'Load a project'}</h1>
    <p>${needInitials ? 'Your initials go into every photo name, so photos from different inspectors never clash.' : 'Import the project’s Excel file with its unit list and defect list. Everything stays on this phone and works offline.'}</p>
    ${needInitials ? `<div class="field"><label for="ini">Your initials</label><input id="ini" maxlength="5" autocapitalize="characters" autocomplete="off" placeholder="e.g. JM"></div>
      <button class="btn" id="save-ini" style="width:100%">Continue</button>`
    : `<div class="stack"><button class="btn" id="imp">Import project Excel</button>
       <button class="btn ghost" id="tpl">Get the Excel template</button>
       <button class="btn ghost" id="demo">Try a demo project</button>${TEST_PHONE ? '<button class="btn" id="w-gen">Fill with test data</button>' : ''}</div>`}
  </div>`;
  if (needInitials) {
    const i = $('#ini'); i.focus();
    const go = async () => { const v = i.value.trim().toUpperCase().replace(/[^A-Z0-9]/g, ''); if (!v) { toast('Enter your initials'); return; } S.settings.initials = v; await saveSettings(); render(); };
    $('#save-ini').onclick = go; i.onkeydown = e => { if (e.key === 'Enter') go(); };
  } else {
    $('#imp').onclick = () => { const x = $('#xls-input'); x.value = ''; x.click(); };
    $('#tpl').onclick = downloadTemplate;
    $('#demo').onclick = loadDemo;
  }
}
function pageVersion() { const m = document.querySelector('meta[name="app-version"]'); return m ? m.content : ''; }
function openMenu() {
  const miss = missingList().length;
  const camLine = () => S.settings.camera === 'builtin' ? 'On · photos are taken with the app’s built-in camera' : 'Off · photos are taken with the iPhone camera';
  openSheet({
    title: 'Menu',
    body: `<ul class="list">
      <li><button id="m-proj"><span>Projects<span class="sub">${S.projects.length} on this phone · switch, import, update lists</span></span><span class="meta">›</span></button></li>
      <li><button id="m-dt"><span>Destructive testing<span class="sub">${dtHas() ? `${dtLocs().length} test location${dtLocs().length === 1 ? '' : 's'} · ${dtTests().length} tested · ` : ''}Window, sliding glass door and entry door water tests, kept apart from the VI</span></span><span class="meta">›</span></button></li>
      <li><button id="m-miss"${miss ? ' class="alert"' : ''}><span>Defective conditions missing photos<span class="sub">${miss ? miss + ' condition' + (miss > 1 ? 's' : '') + ' marked 1 with no photo linked' : 'Every defective condition has a photo'}</span></span><span class="meta">›</span></button></li>
      ${CAM_OK() ? `<li><button id="m-cam" role="switch" aria-checked="${S.settings.camera === 'builtin'}"><span>Built-in camera (test phones only)<span class="sub" id="m-cam-sub">${camLine()}</span></span><span class="switch" aria-hidden="true"></span></button></li>` : ''}
      <li><button id="m-lib"><span>Add photos &amp; videos from library<span class="sub">Import photos or videos you took with the Camera app into ${esc(S.project.state.unit || 'the current unit')}</span></span><span class="meta">›</span></button></li>
      <li><button id="m-other"><span>Other photos<span class="sub">${(n => n ? n + ' · ' : '')(S.photos.filter(x => x.other).length)}Not for any unit (weather, receipts…): numbered, exported in Unsorted only</span></span><span class="meta">›</span></button></li>
      <li><button id="m-lists"><span>Edit lists<span class="sub">Add units, components and conditions · delete ones added on site</span></span><span class="meta">›</span></button></li>
      <li><button id="m-tpl"><span>Get the Excel template</span><span class="meta">›</span></button></li>
      <li><button id="m-export"><span>Export spreadsheet &amp; photos</span><span class="meta">›</span></button></li>
      <li><button id="m-set"><span>Settings &amp; storage<span class="sub">Initials ${esc(S.settings.initials)} · photo size · free up space</span></span><span class="meta">›</span></button></li>
    </ul><p class="note" style="margin-top:14px">Version ${APP_VERSION}${pageVersion() && pageVersion() !== APP_VERSION ? ` <b class="warn">(page ${esc(pageVersion())} — files out of step: re-upload all app files)</b>` : ''}. Data is stored only on this phone. Export regularly as a backup.</p>`,
    mount(el, close) {
      $('#m-proj', el).onclick = () => { close(); via(openMenu, openProjects)(); };
      $('#m-dt', el).onclick = () => { close(); dtEnter(); };
      $('#m-lib', el).onclick = () => { close(); fromLibrary(); };
      $('#m-other', el).onclick = () => { close(); via(openMenu, otherSheet)(); };
      $('#m-lists', el).onclick = () => { close(); via(openMenu, editListsSheet)(); };
      // a switch: the menu stays open and shows which camera is in use
      if ($('#m-cam', el)) $('#m-cam', el).onclick = async () => {
        S.settings.camera = S.settings.camera === 'builtin' ? 'native' : 'builtin'; await saveSettings();
        $('#m-cam', el).setAttribute('aria-checked', S.settings.camera === 'builtin'); $('#m-cam-sub', el).textContent = camLine();
      };
      $('#m-export', el).onclick = () => { close(); via(openMenu, openExport)(); };
      $('#m-miss', el).onclick = () => { close(); via(openMenu, missingSheet)(); };
      $('#m-set', el).onclick = () => { close(); via(openMenu, openSettings)(); };
      $('#m-tpl', el).onclick = () => { close(); downloadTemplate(); };
    }
  });
}
function openProjects() {
  openSheet({
    title: 'Projects',
    body: `<ul class="list">${S.projects.map(p => `<li><button data-p="${p.id}" aria-current="${S.project && p.id === S.project.id}">
      <span>${esc(p.number)}${p.name ? ' · ' + esc(p.name) : ''}<span class="sub">${p.units.filter(u => !isBldg(u)).length} units · ${p.units.some(isBldg) ? p.units.filter(isBldg).length + ' buildings · ' : ''}${p.defects.length} conditions</span></span>
      <span class="meta">${S.project && p.id === S.project.id ? 'Open' : '›'}</span></button></li>`).join('')}</ul>
      <p class="note" style="margin-top:12px">To change a project’s units or defects, edit its Excel file and import it again with the same project number. Results and photos are kept.</p>`,
    foot: `<button class="btn ghost" id="p-del">Delete current…</button><button class="btn" id="p-imp">Import Excel</button>`,
    mount(el, close) {
      el.querySelector('.list').onclick = async e => { const b = e.target.closest('[data-p]'); if (!b) return; await activate(S.projects.find(p => p.id === b.dataset.p)); close(); render(); };
      $('#p-imp', el).onclick = () => { close(); const x = $('#xls-input'); x.value = ''; x.click(); };
      $('#p-del', el).onclick = async () => {
        const p = S.project; const n = S.photos.length;
        const unexported = S.photos.filter(x => hasBlob(x) && !x.exp.r && !x.exp.o).length;
        if (!await confirmSheet('Delete ' + p.number + '?', `This removes the project, all its results and ${n} photos from this phone.${unexported ? `\n\n${unexported} photos have never been exported.` : ''}\n\nThis can’t be undone.`, 'Delete project', true)) return;
        busy('Deleting…');
        const d = await db(); const t = d.transaction(['projects', 'obs', 'photos', 'blobs', 'thumbs'], 'readwrite');
        t.objectStore('projects').delete(p.id);
        for (const o of S.obs.values()) t.objectStore('obs').delete(o.key);
        for (const ph of S.photos) { t.objectStore('photos').delete(ph.id); t.objectStore('blobs').delete(ph.id); t.objectStore('thumbs').delete(ph.id); }
        await txDone(t);
        await del('meta', 'snap|' + p.id); await del('meta', 'log|' + p.id);   // change-log baseline goes with the project
        await del('meta', 'dt|' + p.id);   // 1.19.0: its destructive testing records
        S.projects = S.projects.filter(x => x.id !== p.id);
        await activate(S.projects[0] || null); busy(null); close(); render();
      };
    }
  });
}
async function openSettings() {
  const si = await storageInfo();
  const pct = si && si.quota ? Math.round(si.used / si.quota * 100) : null;
  const est = si ? `${mb(si.used)} used of about ${mb(si.quota)} this app may use${pct != null ? ` (${pct}%)` : ''} · room for about ${Math.max(0, Math.floor((si.quota - si.used) / PHOTO_EST)).toLocaleString()} more photos at 7 MB` : '';
  const confirmedOn = S.photos.filter(p => hasBlob(p) && isConfirmed(p)).length;
  let persisted = false; try { persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted() : false; } catch (_) {}
  const onPhone = S.photos.filter(hasBlob);
  const freeable = onPhone.filter(p => p.exp.r || p.exp.o);
  const freeMB = freeable.reduce((s, p) => s + (p.size || 0), 0);
  const notExp = onPhone.filter(p => !p.exp.r && !p.exp.o).length;
  openSheet({
    title: 'Settings',
    body: `<div class="field"><label for="s-ini">Your initials</label><input id="s-ini" value="${esc(S.settings.initials)}" maxlength="5" autocapitalize="characters"><span class="hint">Used in new photo names. Existing photos keep their names.</span></div>
      <label class="check toggle-row"><input type="checkbox" id="s-lockzoom"><span>Lock screen zoom<span class="hint">Stops pinch and double-tap from zooming the screen in or out. Turn off if you need to zoom the screen. The camera’s own zoom always works.</span></span></label>
      ${CAM_OK() ? `<div class="field"><label for="s-cam">Camera (test phones only)</label><select id="s-cam">
        <option value="native">iPhone camera (full photo quality)</option><option value="builtin">Built-in camera (rapid shots, sharper video)</option></select>
        <span class="hint">Built-in camera: keep tapping the shutter with no “Use Photo” step. Photos are limited to the camera feed’s resolution (about 8 MP); video is recorded at the quality below.</span></div>` : ''}
      <div class="section-h">Test mode</div>
      <p class="note">${TEST_PHONE ? `This is <b>test phone ${TEST_PHONE}</b>: test data only, kept apart from your real projects and photos.` : 'Try out exporting and combining with lots of made-up data, kept completely apart from your real projects and photos.'}</p>
      <button class="btn ghost" id="s-test" style="width:100%">${TEST_PHONE ? 'Test mode…' : 'Open test mode…'}</button>
      <div class="kv"><span>Photo check (stored copies)</span><span>${S.photos.filter(x => !x.removed && !isVideo(x) && x.crcV).length} of ${S.photos.filter(x => !x.removed && !isVideo(x)).length} checked${S.photos.some(x => x.crcWas != null) ? ` · <b class="warn">${S.photos.filter(x => x.crcWas != null).length} changed in storage (exported correctly from 1.13.1)</b>` : ''}</span></div>
      <div class="field"><label>Photo location</label><p class="note" style="margin:0">${GEO.err === 'denied' ? '<b class="warn">Off — photos don’t record where they were taken.</b> To turn it on: iPhone Settings → Privacy &amp; Security → Location Services → <b>Safari Websites</b> → <b>While Using the App</b>, with <b>Precise Location</b> on. Then close Site Defects (swipe it away) and open it again.' : GEO.fix ? `On · last reading ±${Math.round(GEO.fix.acc)} m, ${fmtTime(GEO.fix.t)}. Each photo records where it was taken.` : 'Each photo records where it was taken. The iPhone asks for permission the first time you take a photo: choose <b>Allow While Using App</b>.'}</p></div>
      <div class="field"><label for="s-model">This iPhone’s model (optional)</label><input id="s-model" value="${esc(S.settings.deviceModel || '')}" placeholder="e.g. iPhone 17 Pro" maxlength="40"><span class="hint">Written into each new photo’s details as the camera model. iOS doesn’t tell web apps which iPhone they’re on, so photos say just “iPhone” unless this is filled in (photos from the iPhone camera or ＋ Library keep the model iOS recorded).</span></div>
      ${CAM_OK() ? `<label class="check toggle-row"><input type="checkbox" id="s-camzoom"><span>Built-in camera keeps its zoom<span class="hint">On: the camera opens at the zoom you last used. Off: it always opens at 1×, like the iPhone Camera app.</span></span></label>
      <div class="field"><label for="s-vq">Built-in camera video quality</label><select id="s-vq">
        <option value="1080">1080p · about 90 MB per minute</option><option value="4k">4K · about 190 MB per minute</option></select></div>` : ''}
      <div class="field"><label for="s-max">Photo size</label><select id="s-max">
        <option value="0">Full resolution (largest files)</option><option value="3000">Large · 3000 px</option><option value="2000">Medium · 2000 px (about ¼ the storage)</option></select>
        <span class="hint">Applies to new photos (videos are always kept as recorded), to both the original and the renamed copy. The phone stores each photo once; the two copies are made when you export.</span></div>
      <div class="field"><label for="s-part">Export part size</label><select id="s-part">
        <option value="250">250 MB per ZIP</option><option value="500">500 MB per ZIP</option><option value="1024">1 GB per ZIP</option><option value="2048">2 GB per ZIP</option><option value="5120">5 GB per ZIP</option><option value="10240">10 GB per ZIP</option></select>
        <span class="hint">Bigger exports are split into ZIPs of this size. Each copy counts: with Sorted + Unsorted, one 7 MB photo adds about 21 MB. When you save a ZIP, iOS briefly needs free space about the size of the ZIP.</span></div>
      <div class="section-h">Storage</div>
      ${pct != null ? `<div class="meter" aria-hidden="true"><span style="width:${Math.min(100, pct)}%" class="${pct > 80 ? 'hot' : ''}"></span></div>` : ''}
      <p class="note">${esc(est || 'Storage estimate not available')}<br>${persisted ? 'Storage is protected from automatic clean-up.' : 'Keep exporting regularly — iOS may clear app storage if the phone runs critically low on space.'}</p>
      <div class="kv"><span>Photos on this phone</span><span>${onPhone.length}</span><span>Not yet exported</span><span>${notExp}</span><span>Exported, still on phone</span><span>${freeable.length} (${mb(freeMB)})</span><span>Already removed</span><span>${S.photos.length - onPhone.length}</span></div>
      <div class="section-h">Automatic clean-up</div>
      <p class="note">Full-size photos are removed from this phone only after <b>Check exports</b> (on the Export screen) has found them intact in a saved ZIP. Thumbnails, results, notes and links stay. Nothing unchecked is ever removed.</p>
      <div class="field"><label for="s-keep">Keep checked photos on the phone for</label><select id="s-keep">
        <option value="1">Today only</option><option value="3">3 days</option><option value="7">7 days</option><option value="14">14 days</option><option value="0">Never remove automatically</option></select>
        <span class="hint">If storage is over 80% full, checked photos older than today are removed sooner.</span></div>
      <div class="kv"><span>Checked in saved ZIPs, still on phone</span><span>${confirmedOn}</span></div>
      <div class="section-h">Manual</div>
      <button class="btn ghost" id="s-free" style="width:100%" ${freeable.length ? '' : 'disabled'}>Free up space — remove ${freeable.length} exported photos</button>
      <p class="note">Removes the full-size photos you’ve already exported from this phone, whether or not Check exports has found them in a saved ZIP. Thumbnails, results, notes and photo links stay, so the spreadsheet is unchanged.</p>`,
    foot: `<button class="btn" id="s-save">Save</button>`,
    onClose() { applyZoomLock(); },   // closing without Save keeps the saved zoom setting
    mount(el, close) {
      $('#s-free', el).onclick = async () => {
        if (!await confirmSheet('Free up space?', `Remove ${freeable.length} exported photos (${mb(freeMB)}) from this phone?\n\nMake sure the exported ZIPs are saved somewhere safe (Files, OneDrive, your computer) first. Removed photos can’t be exported again from this phone.`, 'Remove photos', true)) return;
        busy('Freeing space…');
        const d = await db(); const t = d.transaction(['photos', 'blobs'], 'readwrite');
        const now = Date.now();
        for (const ph of freeable) { if (!ph.expPath) ph.expPath = photoPath(ph); ph.removed = now; t.objectStore('photos').put(ph); t.objectStore('blobs').delete(ph.id); }
        await txDone(t); busy(null); close(); render(); toast(`Removed ${freeable.length} photos · ${mb(freeMB)} freed`);
      };
      $('#s-max', el).value = String(S.settings.photoMax || 0);
      if ($('#s-cam', el)) $('#s-cam', el).value = S.settings.camera || 'native';
      $('#s-lockzoom', el).checked = S.settings.lockZoom !== false;
      if ($('#s-camzoom', el)) $('#s-camzoom', el).checked = !!S.settings.camZoomKeep;
      $('#s-lockzoom', el).onchange = e => applyZoomLock(e.target.checked);   // takes effect straight away (saved with Save)
      if ($('#s-vq', el)) $('#s-vq', el).value = S.settings.vidQ || '1080';
      $('#s-part', el).value = String(S.settings.partMB || 2048);
      $('#s-keep', el).value = String(S.settings.keepDays ?? 3);
      $('#s-test', el).onclick = () => { close(); via(openSettings, openTestMode)(); };
      $('#s-save', el).onclick = async () => {
        const v = $('#s-ini', el).value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (!v) { toast('Initials can’t be empty'); return; }
        S.settings.initials = v; S.settings.photoMax = +$('#s-max', el).value; if ($('#s-cam', el)) S.settings.camera = $('#s-cam', el).value; S.settings.lockZoom = $('#s-lockzoom', el).checked; if ($('#s-camzoom', el)) S.settings.camZoomKeep = $('#s-camzoom', el).checked; S.settings.deviceModel = $('#s-model', el).value.trim(); if ($('#s-vq', el)) S.settings.vidQ = $('#s-vq', el).value; S.settings.partMB = +$('#s-part', el).value; S.settings.keepDays = +$('#s-keep', el).value;
        await saveSettings(); close(); render(); toast('Settings saved'); autoClean();
      };
    }
  });
}

/* ================= Export ================= */
// The spreadsheet itself is built by sheets.js (shared with the PC Combine page).
// This turns the app's data into that model, and keeps the change log between spreadsheet exports.
function photoRef(x) { return { name: x.name, path: photoPath(x) }; }
function appModelParts() {
  const p = S.project;
  // typed answers (1.10.0) travel as the value: numbers converted to decimal, text and choices as written
  const valueOf = o => { if (o.value) return o.value; const a = o.ans != null ? String(o.ans).trim() : ''; if (!a) return ''; const d = defectById(o.defectId);
    if (answerOf(d) === 'number') { const v = parseMeasure(a); return v == null ? a : String(v); } return a; };
  const obs = [...S.obs.values()].map(o => ({ unit: o.unit, defectId: o.defectId, component: o.component, general: isGeneral(o.defectId),
    value: valueOf(o), ans: o.ans || '', notes: o.notes || '', photos: (o.photoIds || []).map(photoById).filter(Boolean).map(photoRef),
    inspector: o.inspector || '', updatedAt: o.updatedAt || 0 }));
  const photos = S.photos.filter(x => !x.other).map(x => ({ name: x.name, path: photoPath(x), kind: x.kind || 'photo', origName: origNameOf(x), unit: x.unit, component: x.component,
    defectIds: x.defectIds || [], takenAt: x.takenAt, initials: x.initials || '', takenDuring: x.takenDuring || '', movedFrom: x.movedFrom || '', size: x.size || 0,
    shotAt: x.shotAt || null, geo: x.geo || null, device: x.device || '', ...(x.dt ? { dt: 1, dtLabel: dtPhotoLabel(x) } : {}) }));
  const project = { number: p.number, name: p.name || '', units: p.units, components: p.components, defects: p.defects, roofBy: p.roofBy || 'unit', bldgComps: p.bldgComps || [], multiComps: p.multiComps || [], inst: p.inst || {} };
  return { project, obs, photos };
}
// What each unit + condition looks like right now (only ones with something recorded).
function snapshotOf(obs) {
  const snap = {};
  for (const o of obs) {
    if (!(o.value || (o.notes && o.notes.trim()) || o.photos.length)) continue;
    snap[o.unit + '|' + o.defectId] = { v: o.value || '', n: o.notes || '', ph: o.photos.map(x => x.name), comp: o.component };
  }
  return snap;
}
function describeCondition(defectId, comp, unit) {
  const { base, n } = splitCid(defectId);
  if (isGeneral(defectId)) { const c = comp || String(base).split('::')[1] || ''; return { component: c, code: '', label: (n ? itemLabel(unit || '', c, n) + ': ' : '') + 'General notes & photos' }; }
  const d = defectById(defectId);
  return d ? { component: d.component, code: d.code || '', label: (n ? itemLabel(unit || '', d.component, n) + ': ' : '') + d.label } : { component: comp || '', code: '', label: defectId };
}
async function workbookBlob() {
  const p = S.project, now = Date.now(), by = S.settings.initials || '';
  const parts = appModelParts();
  const cur = snapshotOf(parts.obs);
  const prevRec = await get('meta', 'snap|' + p.id), logRec = await get('meta', 'log|' + p.id);
  const added = diffSnapshots(prevRec ? prevRec.snap : {}, cur, { at: now, by, describe: describeCondition });
  const log = [...(logRec ? logRec.log : []), ...added];
  const data = { type: 'site-defects-inspector', v: 1, app: APP_VERSION, exportedAt: now, inspector: by, ...parts, log };
  const wb = buildWorkbookFromModel({ ...parts, changeLog: log, meta: { exportedAt: now, exportedBy: by, combined: false }, data });
  const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array', compression: true });
  // only once the spreadsheet is built: this export becomes the baseline for the next one
  await put('meta', { k: 'snap|' + p.id, snap: cur, at: now });
  await put('meta', { k: 'log|' + p.id, log });
  return new Blob([out], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

const COPY_LABEL = { r: 'sorted, renamed', o: 'unsorted, original names + renamed', b: 'sorted + unsorted' };
const COPY_MULT = { r: 1, o: 2, b: 3 };
function needsExport(ph, copies) { if (ph.other) return !ph.exp.o; return copies === 'r' ? !ph.exp.r : copies === 'o' ? !ph.exp.o : (!ph.exp.r || !ph.exp.o); }
// 1.18.1: photos taken each day on this phone, so the inspector can check that the export got all of them.
// A photo counts as exported once a ZIP with it was saved ("Did it save?" → Yes) and nothing has changed since.
function dayCountsHTML() {
  const days = new Map();
  for (const ph of S.photos) {
    const k = nameDayOf(ph) + '|' + ph.initials; let d = days.get(k);
    if (!d) days.set(k, d = { day: nameDayOf(ph), ini: ph.initials, n: 0, vid: 0, other: 0, lo: Infinity, hi: 0, todo: 0, chk: 0 });
    d.n++; if (isVideo(ph)) d.vid++; if (ph.other) d.other++;
    if (ph.seq) { d.lo = Math.min(d.lo, ph.seq); d.hi = Math.max(d.hi, ph.seq); }
    if (!ph.removed && needsExport(ph, 'r') && needsExport(ph, 'o')) d.todo++;
    if (zipChecked(ph)) d.chk++;
  }
  if (!days.size) return '';
  const dayTxt = k => new Date(+k.slice(0, 4), +k.slice(4, 6) - 1, +k.slice(6)).toLocaleDateString([], { weekday: 'short', month: 'numeric', day: 'numeric' });
  const rows = [...days.values()].sort((a, b) => a.day < b.day ? -1 : a.day > b.day ? 1 : a.ini < b.ini ? -1 : 1).map(d => {
    const what = `${d.n - d.vid} photo${d.n - d.vid === 1 ? '' : 's'}${d.vid ? ` + ${d.vid} video${d.vid === 1 ? '' : 's'}` : ''}`;
    const nums = d.hi ? `${esc(d.ini)} ${pad(d.lo, 4)}–${pad(d.hi, 4)}` : esc(d.ini);
    const gap = d.hi && d.hi - d.lo + 1 !== d.n ? ` <b class="warn">(${d.hi - d.lo + 1 - d.n} number${d.hi - d.lo + 1 - d.n === 1 ? '' : 's'} missing)</b>` : '';
    const st = d.todo ? `<b class="warn">${d.todo} not exported</b>` : d.chk === d.n ? '<b class="ok">✓ exported and checked</b>' : `✓ exported · ${d.chk ? `${d.n - d.chk} not checked` : 'not checked'}`;
    return `<tr><td>${dayTxt(d.day)}</td><td>${nums}${gap}</td><td style="text-align:right">${what}</td><td>${st}</td></tr>`;
  }).join('');
  return `<div class="section-h">Photos taken, by day</div>
    <table class="daycount" style="width:100%;border-collapse:collapse;font-size:13px">${rows}</table>
    <p class="note" style="margin-top:4px">Each day's photos are numbered without gaps, so the last number is the day's total (videos and other photos included). <b>Check exports</b> opens the ZIPs you saved and confirms every photo is in them, intact.</p>
    <button class="btn ghost" id="x-check" style="width:100%">Check exports…</button>`;
}

/* ================= Check exports (1.18.2) =================
   Opens the export ZIPs the inspector saved (in Files or OneDrive), reads each ZIP's table of contents, and ticks off every
   photo found there with the same name, size and checksum as the copy on this phone. Any number of ZIPs, from any days,
   in one go; photos already checked stay checked, so it can be run again after more exports. Optionally every byte of
   every photo is read back too, which also catches damage inside a file. */
const zipChecked = ph => !!(ph.chk && ph.crc != null && ph.chk.crc === ph.crc && ph.chk.size === ph.crcSize);
async function zipIndex(file) {
  const u32 = (v, o) => v.getUint32(o, true), u16 = (v, o) => v.getUint16(o, true), u64 = (v, o) => Number(v.getBigUint64(o, true));
  const tl = Math.min(file.size, 65557 + 20); const tb = await file.slice(file.size - tl).arrayBuffer(), tv = new DataView(tb);
  let e = -1; for (let i = tl - 22; i >= 0; i--) if (u32(tv, i) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new Error('not a complete ZIP (its end is missing)');
  let n = u16(tv, e + 10), cdSize = u32(tv, e + 12), cdOff = u32(tv, e + 16);
  if (n === 0xFFFF || cdSize === 0xFFFFFFFF || cdOff === 0xFFFFFFFF) {
    if (e < 20 || u32(tv, e - 20) !== 0x07064b50) throw new Error('damaged ZIP64 information');
    const z = u64(tv, e - 20 + 8), zv = new DataView(await file.slice(z, z + 56).arrayBuffer());
    if (u32(zv, 0) !== 0x06064b50) throw new Error('damaged ZIP64 information');
    n = u64(zv, 32); cdSize = u64(zv, 40); cdOff = u64(zv, 48);
  }
  if (cdOff + cdSize > file.size) throw new Error('the ZIP is cut off');
  const cd = new DataView(await file.slice(cdOff, cdOff + cdSize).arrayBuffer()), dec = new TextDecoder(), out = [];
  for (let p = 0; p + 46 <= cd.byteLength && u32(cd, p) === 0x02014b50;) {
    const method = u16(cd, p + 10), crc = u32(cd, p + 16); let csize = u32(cd, p + 20), usize = u32(cd, p + 24);
    const nl = u16(cd, p + 28), xl = u16(cd, p + 30), cl = u16(cd, p + 32); let loff = u32(cd, p + 42);
    const name = dec.decode(new Uint8Array(cd.buffer, p + 46, nl));
    for (let x = p + 46 + nl; x + 4 <= p + 46 + nl + xl;) {
      const id = u16(cd, x), len = u16(cd, x + 2);
      if (id === 1) { let q = x + 4; if (usize === 0xFFFFFFFF) { usize = u64(cd, q); q += 8; } if (csize === 0xFFFFFFFF) { csize = u64(cd, q); q += 8; } if (loff === 0xFFFFFFFF) { loff = u64(cd, q); q += 8; } }
      x += 4 + len;
    }
    out.push({ name, crc, csize, usize, loff, method });
    p += 46 + nl + xl + cl;
  }
  if (out.length !== n) throw new Error('its table of contents is damaged');
  return out;
}
async function entryCrc(file, en) {   // read the photo itself back out of the ZIP and work out its checksum
  const lh = new DataView(await file.slice(en.loff, en.loff + 30).arrayBuffer());
  if (lh.getUint32(0, true) !== 0x04034b50 || en.method !== 0) return null;
  const start = en.loff + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
  if (start + en.csize > file.size) return -1;
  return crcOfBlob(file.slice(start, start + en.csize));
}
function checkExports() {
  if (!S.project) return;
  openSheet({
    title: 'Check exports',
    body: `<p class="note" style="margin-top:0">Choose the export ZIPs you saved for this project, as many as you like (in the file picker, tap <b>Select</b>, then the ZIPs, or <b>Select All</b>). The app reads each one and confirms that every photo in it is complete and matches the copy on this phone.</p>
      <p class="note">Photos already checked stay checked, so you can run this again after more exports, choosing just the new ZIPs or all of them.</p>
      <label class="check toggle-row"><input type="checkbox" id="ck-full"><span>Also read every photo back (slower)<span class="hint">Normally the app checks each ZIP's table of contents (names, sizes and checksums), which takes a moment. This also re-reads every photo to catch damage inside a file: about 10–30 seconds per GB.</span></span></label>
      <p class="note">ZIPs saved on the iPhone (On My iPhone) open fastest. From OneDrive, the iPhone may download each ZIP first.</p>`,
    foot: `<button class="btn ghost" data-close>Cancel</button><button class="btn" id="ck-go">Choose ZIPs…</button>`,
    mount(el, close) {
      $('#ck-go', el).onclick = () => {
        const full = $('#ck-full', el).checked, inp = document.createElement('input');
        inp.type = 'file'; inp.multiple = true; inp.accept = '.zip,application/zip';
        inp.onchange = () => { const fs = [...inp.files]; close(); if (fs.length) runCheck(fs, full); };
        inp.click();
      };
    }
  });
}
async function runCheck(files, full) {
  const proj = S.project, num = safeName(proj.number);
  const byName = new Map(S.photos.map(p => [p.name, p]));
  const found = new Set(), bad = [], notes = [], where = new Map();   // photo id -> paths it was found at (inside the project folder)
  let other = 0, nPh = 0;
  try {
    for (let i = 0; i < files.length; i++) {
      const f = files[i]; busy(`Checking ZIP ${i + 1} of ${files.length}…`);
      let idx; try { idx = await zipIndex(f); } catch (e) { notes.push(`${f.name}: ${e.message}`); continue; }
      const roots = new Set(idx.map(x => x.name.split('/')[0]));
      if (![...roots].some(r => r.startsWith(num + ' ') || r === num || r.startsWith(num))) { other++; continue; }
      const ents = idx.filter(x => /\/(Photos|Unsorted\/Renamed)\//.test(x.name) && !x.name.endsWith('/'));
      for (let k = 0; k < ents.length; k++) {
        const en = ents[k], base = en.name.split('/').pop(), ph = byName.get(base);
        if (!ph) continue;
        const rel = en.name.slice(en.name.indexOf('/') + 1);
        if (found.has(ph.id)) { if (en.crc === (ph.crc >>> 0)) where.get(ph.id).push(rel); continue; }
        const size = ph.crcSize != null ? ph.crcSize : ph.size;
        if (ph.crc == null || en.crc !== (ph.crc >>> 0) || en.usize !== size) { bad.push({ ph, why: 'different from the copy on this phone', zip: f.name }); continue; }
        if (full) {
          if (k % 5 === 0) busy(`Checking ZIP ${i + 1} of ${files.length}: photo ${k + 1} of ${ents.length}…`);
          const c = await entryCrc(f, en);
          if (c === -1) { bad.push({ ph, why: 'cut off in the ZIP', zip: f.name }); continue; }
          if (c != null && c !== en.crc) { bad.push({ ph, why: 'damaged in the ZIP', zip: f.name }); continue; }
        }
        found.add(ph.id); where.set(ph.id, [rel]); nPh++;
      }
    }
    const now = Date.now(); let newly = 0;
    for (const ph of S.photos) if (found.has(ph.id)) {
      if (!zipChecked(ph)) newly++; ph.chk = { crc: ph.crc, size: ph.crcSize != null ? ph.crcSize : ph.size, t: now };
      // found intact in a saved ZIP = exported: the sorted copy if it's in the folder the photo belongs in now,
      // the unsorted copies if it's in Unsorted\Renamed (a sorted copy in a folder it has since left still needs exporting)
      const at = where.get(ph.id) || [];
      if (!ph.other && !ph.exp.r && at.includes(pathNow(ph))) { ph.exp.r = now; ph.expPath = pathNow(ph); }
      if (!ph.exp.o && at.some(x => x.startsWith('Unsorted/Renamed/'))) ph.exp.o = now;
      await savePhotoMeta(ph);
    }
    // bad copies of photos that turned up fine in another ZIP don't matter
    const badNow = bad.filter(b => !found.has(b.ph.id) && !zipChecked(b.ph));
    const cleaned = await autoClean(true);
    busy(null);
    checkResult({ files: files.length, other, notes, newly, nPh, bad: badNow, full, cleaned });
  } catch (e) { busy(null); alertSheet('Couldn’t check the ZIPs', String(e.message || e)); }
}
function checkResult(r) {
  // anything that didn't check out goes into the next export
  for (const b of r.bad) if (!b.ph.removed) { b.ph.exp = { r: null, o: null }; savePhotoMeta(b.ph); }
  const days = new Map();
  for (const ph of S.photos) {
    const k = nameDayOf(ph) + '|' + ph.initials; let d = days.get(k);
    if (!d) days.set(k, d = { day: nameDayOf(ph), ini: ph.initials, n: 0, ok: 0, miss: [] });
    d.n++; if (zipChecked(ph)) d.ok++; else d.miss.push(ph);
  }
  const dayTxt = k => new Date(+k.slice(0, 4), +k.slice(4, 6) - 1, +k.slice(6)).toLocaleDateString([], { weekday: 'short', month: 'numeric', day: 'numeric' });
  const ranges = L => { const s = L.map(p => p.seq).filter(Boolean).sort((a, b) => a - b), out = []; for (const x of s) { const l = out[out.length - 1]; if (l && x === l[1] + 1) l[1] = x; else out.push([x, x]); } return out.map(([a, b]) => a === b ? pad(a, 4) : `${pad(a, 4)}–${pad(b, 4)}`).join(', '); };
  const tot = [...days.values()].reduce((a, d) => a + d.n, 0), ok = [...days.values()].reduce((a, d) => a + d.ok, 0);
  const rows = [...days.values()].sort((a, b) => a.day < b.day ? -1 : a.day > b.day ? 1 : a.ini < b.ini ? -1 : 1).map(d => {
    const ne = d.miss.filter(p => !p.removed && needsExport(p, 'r') && needsExport(p, 'o')), lost = d.miss.filter(p => !ne.includes(p));
    return `<tr><td>${dayTxt(d.day)}</td><td>${esc(d.ini)}</td><td style="text-align:right">${d.ok} of ${d.n}</td><td>${d.ok === d.n ? '<b class="ok">✓</b>' : ''}</td></tr>
      ${ne.length ? `<tr><td></td><td colspan="3" class="warn">Not exported yet: ${esc(d.ini)} ${ranges(ne)}</td></tr>` : ''}
      ${lost.length ? `<tr><td></td><td colspan="3" class="warn">Exported, but not in the ZIPs checked: ${esc(d.ini)} ${ranges(lost)}</td></tr>` : ''}`;
  }).join('');
  NEXT_BACK = { fn: CUR_BACK || openExport, t: Date.now() };   // takes the place of Check exports: Done goes where its Done went
  openSheet({ title: ok === tot ? `✓ All ${tot} photos checked` : `${ok} of ${tot} photos checked`, foot: '<button class="btn" data-close>OK</button>', body: `
    <p class="note" style="margin-top:0">${r.files} ZIP${r.files === 1 ? '' : 's'} read${r.full ? ', every photo read back' : ''} · ${r.newly} photo${r.newly === 1 ? '' : 's'} newly confirmed${r.other ? ` · ${r.other} ZIP${r.other === 1 ? ' was' : 's were'} for another project` : ''}.</p>
    <p class="note">${r.cleaned && r.cleaned.n ? `Cleared ${r.cleaned.n} checked photo${r.cleaned.n > 1 ? 's' : ''} (${mb(r.cleaned.bytes)}) older than your keep setting from this phone. Thumbnails, results and links stay.` : (S.settings.keepDays ?? 3) ? 'Checked photos are cleared from this phone automatically once they’re older than your keep setting (Settings & storage).' : 'Automatic clean-up is off (Settings & storage).'}</p>
    <table class="daycount" style="width:100%;border-collapse:collapse;font-size:13px">${rows}</table>
    ${r.bad.length ? `<p class="warn" style="margin-top:10px"><b>${r.bad.length} photo${r.bad.length === 1 ? ' in the ZIPs doesn’t' : 's in the ZIPs don’t'} match:</b><br>${r.bad.slice(0, 12).map(b => `${esc(b.ph.name)}: ${esc(b.why)}`).join('<br>')}${r.bad.length > 12 ? '<br>…' : ''}<br>${r.bad.length === 1 ? 'It goes' : 'They go'} out again with the next export.</p>` : ''}
    ${r.notes.length ? `<p class="warn" style="margin-top:10px"><b>Couldn’t read:</b><br>${r.notes.map(esc).join('<br>')}</p>` : ''}
    ${rows.includes('Exported, but not in the ZIPs checked') ? '<p class="note">“Exported, but not in the ZIPs checked” usually means a ZIP wasn’t chosen, or didn’t save: choose it too, or export those photos again.</p>' : ''}` });
}

function openExport() {
  if (!S.project) return;
  const onPhone = S.photos.filter(hasBlob);
  const removed = S.photos.length - onPhone.length;
  const vals = [...S.obs.values()].filter(o => !isGeneral(o.defectId));
  const c1 = vals.filter(o => o.value === '1').length, c0 = vals.filter(o => o.value === '0').length;
  const missing = vals.filter(o => o.value === '1' && !o.photoIds.length).length;
  const opt = Object.assign({ what: 'both', copies: 'r', scope: 'new' }, S.settings.exportOpt || {});
  const seg = (name, items) => `<div class="seg" role="radiogroup">${items.map(([v, l]) => `<button role="radio" data-seg="${name}" data-v="${v}" aria-checked="${opt[name] === v}">${l}</button>`).join('')}</div>`;
  openSheet({
    title: 'Export',
    body: `<div class="kv"><span>Defective (1)</span><span>${c1}</span><span>Observed (1 + 0)</span><span>${c1 + c0}</span>
        <span>NA / NR</span><span>${vals.filter(o => o.value === 'NA').length} / ${vals.filter(o => o.value === 'NR').length}</span>
        <span>Photos on this phone</span><span>${onPhone.length}</span>${removed ? `<span>Removed after export</span><span>${removed}</span>` : ''}</div>
      ${dayCountsHTML()}
      ${dtExportSummary()}
      ${missing ? `<button class="warn warn-link" id="x-missing">${missing} defective condition${missing > 1 ? 's have' : ' has'} no photo linked. <u>Show ${missing > 1 ? 'them' : 'it'}</u> ›</button>` : ''}
      <div class="section-h">What to export</div>${seg('what', [['both', 'Spreadsheet + photos'], ['photos', 'Photos only'], ['xls', 'Spreadsheet only']])}
      <div id="x-photo-opts">
        <div class="section-h">Which copies</div>${seg('copies', [['r', 'Sorted'], ['o', 'Unsorted'], ['b', 'Both']])}
        <div class="section-h">Which photos</div>${seg('scope', [['new', 'Not yet exported'], ['all', 'All on phone']])}
      </div>
      <p class="note" id="x-sum" style="margin-top:12px"></p>
      <p class="note"><b>Sorted:</b> renamed photos in <b>Photos / Unit / Component</b> (unlinked photos loose in <b>Photos / Unit</b>). <b>Unsorted:</b> every photo in one <b>Unsorted</b> folder, with two sub-folders, <b>Original names</b> and <b>Renamed</b>. The spreadsheet sits beside them, so its photo links open directly.</p>`,
    foot: `<button class="btn ghost" data-close>Cancel</button><button class="btn" id="x-go">Export</button>`,
    mount(el, close) {
      const pick = () => opt.what === 'xls' ? [] : onPhone.filter(ph => opt.scope === 'all' || needsExport(ph, opt.copies));
      const draw = () => {
        el.querySelectorAll('[data-seg]').forEach(b => b.setAttribute('aria-checked', opt[b.dataset.seg] === b.dataset.v));
        $('#x-photo-opts', el).hidden = opt.what === 'xls';
        const ps = pick(); const bytes = ps.reduce((s, p) => s + (p.size || 0), 0) * COPY_MULT[opt.copies];
        $('#x-sum', el).innerHTML = opt.what === 'xls' ? 'One Excel file.'
          : `<b>${ps.length} photo${ps.length === 1 ? '' : 's'}</b> (${COPY_LABEL[opt.copies]})${(k => k ? ` · ${k} of them other photos (always Unsorted only)` : '')(ps.filter(x => x.other).length)} · about ${mb(bytes)}${bytes > (S.settings.partMB || 2048) * 1048576 ? ` · split into ${Math.ceil(bytes / ((S.settings.partMB || 2048) * 1048576))}+ ZIPs of up to ${mb((S.settings.partMB || 2048) * 1048576)}` : ''}`;
        $('#x-go', el).disabled = opt.what === 'photos' && !ps.length;
      };
      draw();
      el.addEventListener('click', async e => {
        const b = e.target.closest('[data-seg]'); if (b) { opt[b.dataset.seg] = b.dataset.v; draw(); return; }
        if (e.target.closest('#x-missing')) { close(); missingSheet(); return; }
        if (e.target.closest('#x-check')) { close(); via(openExport, checkExports)(); return; }
        if (e.target.id === 'x-go') {
          S.settings.exportOpt = { ...opt }; await saveSettings();
          const ps = pick();
          if (opt.what !== 'xls' && !ps.length && opt.what === 'both' && !await confirmSheet('No photos to add', 'All of these photos have already been exported. Export the spreadsheet on its own?', 'Export spreadsheet')) return;
          close(); exportRun({ photos: ps, copies: opt.copies, withXls: opt.what !== 'photos' });
        }
      });
    }
  });
}
/* ---------- ZIP writer: no compression, built from the stored files, ZIP64 above 4 GB ---------- */
const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
// 1.13.1: the same checksum, worked out 8 bytes at a time (about 4× faster), so exports can afford to check every file
const CRC_T8 = (() => { const T = new Uint32Array(8 * 256); T.set(CRC_T); for (let n = 0; n < 256; n++) for (let k = 1; k < 8; k++) { const p = T[(k - 1) * 256 + n]; T[k * 256 + n] = (p >>> 8) ^ T[p & 255]; } return T; })();
function crcUpdate(c, u) {
  const T = CRC_T8, n = u.length; let i = 0;
  for (; i + 8 <= n; i += 8) {
    const a = (c ^ (u[i] | (u[i + 1] << 8) | (u[i + 2] << 16) | (u[i + 3] << 24))) >>> 0, b = (u[i + 4] | (u[i + 5] << 8) | (u[i + 6] << 16) | (u[i + 7] << 24)) >>> 0;
    c = T[1792 + (a & 255)] ^ T[1536 + ((a >>> 8) & 255)] ^ T[1280 + ((a >>> 16) & 255)] ^ T[1024 + (a >>> 24)] ^ T[768 + (b & 255)] ^ T[512 + ((b >>> 8) & 255)] ^ T[256 + ((b >>> 16) & 255)] ^ T[b >>> 24];
  }
  for (; i < n; i++) c = T[(c ^ u[i]) & 255] ^ (c >>> 8);
  return c >>> 0;
}
async function crcOfBlob(blob) {
  let c = 0xFFFFFFFF; const CH = 8 * 1048576;
  for (let o = 0; o < blob.size; o += CH) c = crcUpdate(c, new Uint8Array(await blob.slice(o, o + CH).arrayBuffer()));
  return (c ^ 0xFFFFFFFF) >>> 0;
}
let ZIP64_AT = 0xFFFFFFFF;   // sizes/offsets at or above this use the ZIP64 fields (tests lower it)
function dosTime(t) { const d = new Date(t); return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date: ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() }; }
function zipBlob(entries) {
  const enc = new TextEncoder(); const parts = [], cd = []; let off = 0;
  for (const e of entries) {
    const name = enc.encode(e.path), size = e.blob.size, big = size >= ZIP64_AT, { time, date } = dosTime(e.date);
    const lh = new DataView(new ArrayBuffer(30 + name.length + (big ? 20 : 0)));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, big ? 45 : 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
    lh.setUint16(10, time, true); lh.setUint16(12, date, true); lh.setUint32(14, e.crc >>> 0, true);
    lh.setUint32(18, big ? 0xFFFFFFFF : size, true); lh.setUint32(22, big ? 0xFFFFFFFF : size, true);
    lh.setUint16(26, name.length, true); lh.setUint16(28, big ? 20 : 0, true);
    new Uint8Array(lh.buffer).set(name, 30);
    if (big) { const x = 30 + name.length; lh.setUint16(x, 1, true); lh.setUint16(x + 2, 16, true); lh.setBigUint64(x + 4, BigInt(size), true); lh.setBigUint64(x + 12, BigInt(size), true); }
    parts.push(lh.buffer, e.blob);
    cd.push({ name, size, big, time, date, crc: e.crc >>> 0, off });
    off += lh.byteLength + size;
  }
  const cdStart = off; let cdSize = 0;
  for (const c of cd) {
    const far = c.off >= ZIP64_AT, xl = (c.big ? 16 : 0) + (far ? 8 : 0), ext = xl ? xl + 4 : 0;
    const h = new DataView(new ArrayBuffer(46 + c.name.length + ext));
    h.setUint32(0, 0x02014b50, true); h.setUint16(4, 45, true); h.setUint16(6, c.big || far ? 45 : 20, true); h.setUint16(8, 0x0800, true);
    h.setUint16(12, c.time, true); h.setUint16(14, c.date, true); h.setUint32(16, c.crc, true);
    h.setUint32(20, c.big ? 0xFFFFFFFF : c.size, true); h.setUint32(24, c.big ? 0xFFFFFFFF : c.size, true);
    h.setUint16(28, c.name.length, true); h.setUint16(30, ext, true);
    h.setUint32(42, far ? 0xFFFFFFFF : c.off, true);
    new Uint8Array(h.buffer).set(c.name, 46);
    if (ext) {
      let x = 46 + c.name.length; h.setUint16(x, 1, true); h.setUint16(x + 2, xl, true); x += 4;
      if (c.big) { h.setBigUint64(x, BigInt(c.size), true); h.setBigUint64(x + 8, BigInt(c.size), true); x += 16; }
      if (far) h.setBigUint64(x, BigInt(c.off), true);
    }
    parts.push(h.buffer); cdSize += h.byteLength;
  }
  const n = cd.length, z64 = n >= 0xFFFF || cdStart >= ZIP64_AT || cdSize >= ZIP64_AT || cd.some(c => c.big || c.off >= ZIP64_AT);
  if (z64) {
    const r = new DataView(new ArrayBuffer(76));
    r.setUint32(0, 0x06064b50, true); r.setBigUint64(4, BigInt(44), true); r.setUint16(12, 45, true); r.setUint16(14, 45, true);
    r.setBigUint64(24, BigInt(n), true); r.setBigUint64(32, BigInt(n), true); r.setBigUint64(40, BigInt(cdSize), true); r.setBigUint64(48, BigInt(cdStart), true);
    r.setUint32(56, 0x07064b50, true); r.setBigUint64(64, BigInt(cdStart + cdSize), true); r.setUint32(72, 1, true);
    parts.push(r.buffer);
  }
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, z64 ? 0xFFFF : n, true); e.setUint16(10, z64 ? 0xFFFF : n, true);
  e.setUint32(12, z64 ? 0xFFFFFFFF : cdSize, true); e.setUint32(16, z64 ? 0xFFFFFFFF : cdStart, true);
  parts.push(e.buffer);
  return new Blob(parts, { type: 'application/zip' });
}
async function exportRun({ photos, copies, withXls }) {
  const p = S.project; const st = stamp(Date.now());
  const xname = `${safeName(p.number)} ${isoDay(Date.now())} ${safeName(S.settings.initials || 'XX')} Defects.xlsx`;   // the PC combine tool keeps the newest per inspector
  let xblob = null, dblob = null;
  const dname = dtHas() ? dtExportName() : '';   // 1.19.0: destructive testing has its own spreadsheet, beside the VI one
  if (withXls) {
    busy('Building spreadsheet…');
    try { xblob = await workbookBlob(); if (dname) dblob = await dtWorkbookBlob(); } catch (e) { busy(null); alertSheet('Export failed', String(e.message || e)); return; }
    busy(null);
    if (!photos.length) {
      const files = [{ file: new File([xblob], xname, { type: xblob.type }), photos: [], label: 'VI spreadsheet' }];
      if (dblob) files.push({ file: new File([dblob], dname, { type: dblob.type }), photos: [], label: 'DT spreadsheet' });
      shareStep(files); return;
    }
  }
  // split into parts by size so the phone doesn't run out of memory
  const mult = COPY_MULT[copies];
  const limit = (S.settings.partMB || 2048) * 1048576;
  const parts = []; let cur = [], curSize = 0;
  for (const ph of [...photos].sort((a, b) => a.takenAt - b.takenAt)) {
    const w = (ph.size || 0) * mult;
    if (w > limit) { parts.push([ph]); continue; }          // bigger than a whole part: it gets a part of its own
    if (cur.length && curSize + w > limit) { parts.push(cur); cur = []; curSize = 0; }
    cur.push(ph); curSize += w;
  }
  if (cur.length) parts.push(cur);
  const root = `${safeName(p.number)} Inspection`;
  const kind = withXls ? 'Export' : (copies === 'o' ? 'Unsorted' : copies === 'b' ? 'Photos' : 'Sorted');
  // 1.14.0: the time in the name has seconds, so two exports in the same minute can't replace each other in Files
  const t0 = Date.now(), hhmm = pad(new Date(t0).getHours(), 2) + pad(new Date(t0).getMinutes(), 2) + pad(new Date(t0).getSeconds(), 2);
  const jobs = parts.map((ph, i) => ({ photos: ph, idx: i, total: parts.length,
    // ######.00 2026-10-29 JJM Export 121503 part 1 of 3.zip
    name: `${safeName(p.number)} ${isoDay(t0)} ${safeName(S.settings.initials || 'XX')} ${kind} ${hhmm}${parts.length > 1 ? ` part ${i + 1} of ${parts.length}` : ''}.zip` }));
  const xcrc = xblob ? await crcOfBlob(xblob) : 0, dcrc = dblob ? await crcOfBlob(dblob) : 0, now = Date.now();
  shareStep(jobs.map(j => ({ lazy: async () => {
    const pre = j.total > 1 ? `part ${j.idx + 1} of ${j.total} · ` : '';
    busy(`Preparing ${pre}${j.photos.length} photos…`);
    // The ZIP is assembled from the files already saved on the phone (nothing is loaded into memory), so parts can be several GB.
    const entries = [];
    if (xblob) entries.push({ path: root + '/' + xname, blob: xblob, crc: xcrc, date: now });
    if (dblob) entries.push({ path: root + '/' + dname, blob: dblob, crc: dcrc, date: now });
    for (let k = 0; k < j.photos.length; k++) {
      const ph = j.photos[k]; const b = await get('blobs', ph.id);
      ph.zipPath = null;
      if (b) {
        // 1.13.1: the ZIP's checksum must match the stored file exactly, or iOS refuses the ZIP ("Bad message").
        // Only a checksum worked out from the stored copy itself (crcV) is trusted; anything else is worked out again here.
        if (ph.crc == null || ph.crcSize !== b.size || !ph.crcV) { const c = await crcOfBlob(b); noteCrc(ph, c, b.size); await savePhotoMeta(ph); }
        if (copies !== 'o' && !ph.other) { ph.zipPath = photoPath(ph); entries.push({ path: root + '/' + ph.zipPath, blob: b, crc: ph.crc, date: ph.takenAt }); }
        if (copies !== 'r' || ph.other) {   // 1.17.0: other photos always go in Unsorted, whichever copies are chosen
          entries.push({ path: root + '/Unsorted/Original names/' + origNameOf(ph), blob: b, crc: ph.crc, date: ph.takenAt });
          entries.push({ path: root + '/Unsorted/Renamed/' + ph.name, blob: b, crc: ph.crc, date: ph.takenAt });
        }
      }
      if (k % 10 === 0) busy(`Preparing ${pre}${k + 1}/${j.photos.length} photos…`);
    }
    // 1.9.2: a small index of where this export put each photo, so the PC Combine page can tidy up an older copy
    // left in another folder (for example a photo exported loose in the unit folder, then linked and exported again).
    // 1.17.0: it also lists the other photos (they're in Unsorted\Renamed), for the Combine page's photo check
    const others = j.photos.filter(ph => ph.other);
    if (copies !== 'o' || others.length) {
      const idx = { type: 'site-defects-photo-index', v: 1, inspector: S.settings.initials || '', exportedAt: now,
        photos: j.photos.filter(ph => ph.zipPath).map(ph => ({ name: ph.name, path: ph.zipPath, size: ph.size || 0 })),
        other: others.map(ph => ({ name: ph.name, size: ph.size || 0 })) };
      const ib = new Blob([JSON.stringify(idx)], { type: 'application/json' });
      entries.push({ path: `${root}/Photo index/${safeName(S.settings.initials || 'XX')} ${stamp(now)}${j.total > 1 ? ' part ' + (j.idx + 1) : ''}.json`, blob: ib, crc: await crcOfBlob(ib), date: now });
    }
    const blob = zipBlob(entries);
    busy(null);
    return new File([blob], j.name, { type: 'application/zip' });
  }, photos: j.photos, copies, label: j.total > 1 ? `Part ${j.idx + 1} of ${j.total}` : 'ZIP' })));
}
// Big files can't go through the iOS share sheet (it loads the whole file into memory and the app crashes),
// so Download (saved to Files › Downloads, streamed from storage) is the main way out.
let SHARE_MAX = 400 * 1048576;
// In a Home Screen app, iOS shows a preview for downloads instead of saving to Downloads (Apple: by design, WebKit bug 275288).
// The preview's share button then saves the file from storage, so it works at any size.
const SHARE_ICON = '<svg class="ico-share" viewBox="0 0 24 24" aria-label="share button" role="img"><path d="M12 3v12M7.5 7.5 12 3l4.5 4.5M6 11H5v10h14V11h-1" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
function shareStep(steps) {
  let i = 0;
  const next = async () => {
    if (i >= steps.length) { render(); toast('Export finished'); return; }
    const s = steps[i];
    let file;
    try { file = s.file || await s.lazy(); } catch (e) { busy(null); alertSheet('Export failed', String(e.message || e) + '\n\nTry a smaller export part size in Settings.'); return; }
    const big = file.size > SHARE_MAX;
    let url = null;
    const finish = async how => {
      if (s.photos.length) {
        // Only "Yes" marks the photos exported (iOS can report success even when nothing was saved).
        // After Download, iOS copies the file before its preview appears (about 10 s per GB), so the answer
        // buttons stay locked until the app has gone behind the preview and come back, or a size-based wait has passed.
        const yes = await new Promise(res => {
          let armed = false, open = false, timer = null, waitEnd = 0, cleanup = () => {};
          const waitFor = () => Math.min(240, Math.round(10 + 10 * file.size / 1073741824));
          openSheet({
            title: how === 'dl' ? 'Wait for the preview…' : 'Did it save?', modal: true,
            body: '<div id="ds-body"></div>',
            foot: `<button class="btn ghost" id="ds-no">Not sure</button><button class="btn" id="ds-yes">Yes, it saved</button>`,
            onClose() { cleanup(); },
            mount(e2, c2) {
              const body = $('#ds-body', e2), h2 = $('h2', e2), by = $('#ds-yes', e2), bn = $('#ds-no', e2);
              $('.sheet-head .close', e2).hidden = true;   // answer with the buttons only (Done would skip ahead mid-download)
              const ask = () => {
                open = true; clearInterval(timer); h2.textContent = 'Did it save?'; by.disabled = bn.disabled = false;
                body.innerHTML = how === 'dl'
                  ? `<p>Did you save <b>${esc(file.name)}</b> (${mb(file.size)}) to Files or OneDrive from the preview?</p>
                     <p class="note">If the preview never appeared, or you closed it without saving, tap <b>Download again</b> or <b>Not sure</b>. Photos are only marked exported if you tap Yes; otherwise they stay unexported and go into your next export.</p>
                     <button class="btn ghost" id="ds-again" style="width:100%">Download again</button>`
                  : `<p>Check that <b>${esc(file.name)}</b> arrived where you sent it.</p><p class="note">Photos are only marked exported if you tap Yes. If you’re not sure, they stay unexported and go into your next export.</p>`;
                const ag = $('#ds-again', e2); if (ag) ag.onclick = () => { download(); wait(); };
              };
              const wait = () => {
                open = false; armed = false; by.disabled = bn.disabled = true; h2.textContent = 'Wait for the preview…';
                waitEnd = Date.now() + waitFor() * 1000;
                const tick = () => {
                  const left = Math.max(0, Math.ceil((waitEnd - Date.now()) / 1000));
                  body.innerHTML = `<p>The iPhone is getting <b>${esc(file.name)}</b> (${mb(file.size)}) ready. Its preview appears in up to <b>${left} s</b>.</p>
                    <ol class="steps"><li>Wait for the preview. Don’t tap anything here.</li><li>Tap the <b>share button</b> ${SHARE_ICON} at the bottom left of the preview.</li><li>Choose <b>Save to Files</b> (or <b>OneDrive</b>).</li><li>Tap <b>✕</b> at the top left to come back.</li></ol>`;
                  if (!left) ask();
                };
                clearInterval(timer); tick(); timer = setInterval(tick, 1000);
              };
              // the preview covering the app shows up as the page losing focus / being hidden; coming back = preview closed
              // (away less than 3 s, e.g. a quick iOS prompt, doesn't count as the preview)
              let awayAt = 0;
              const away = () => { if (!open && !armed) { armed = true; awayAt = Date.now(); } };
              const back = () => { if (!armed || document.hidden || open) return; if (Date.now() - awayAt < 3000) { armed = false; return; } setTimeout(ask, 400); };
              const vis = () => { if (document.hidden) away(); else back(); };
              document.addEventListener('visibilitychange', vis); window.addEventListener('blur', away); window.addEventListener('focus', back); window.addEventListener('pagehide', away); window.addEventListener('pageshow', back);
              cleanup = () => { clearInterval(timer); document.removeEventListener('visibilitychange', vis); window.removeEventListener('blur', away); window.removeEventListener('focus', back); window.removeEventListener('pagehide', away); window.removeEventListener('pageshow', back); };
              by.onclick = () => { if (by.disabled) return; c2(); res(true); };
              bn.onclick = () => { if (bn.disabled) return; c2(); res(false); };
              if (how === 'dl') wait(); else ask();
            }
          });
        });
        if (yes) {
          const now = Date.now();
          for (const ph of s.photos) {
            if (ph.other) { ph.exp.r = ph.exp.o = now; ph.expPath = photoPath(ph); delete ph.zipPath; await savePhotoMeta(ph); continue; }   // 1.17.0: Unsorted is its only copy
            if (s.copies !== 'o') { ph.exp.r = now; ph.expPath = ph.zipPath || photoPath(ph); syncExport(ph); }   // linked/unlinked since the ZIP was made: export again
            delete ph.zipPath;
            if (s.copies !== 'r') ph.exp.o = now; await savePhotoMeta(ph);
          }
        } else toast('Not marked exported');
      } else if (how === 'dl') toast('Save it from the preview: share button → Save to Files');
      if (url) { const u = url; setTimeout(() => URL.revokeObjectURL(u), 10 * 60000); url = null; }
      i++; next();
    };
    const download = () => {
      if (!url) url = URL.createObjectURL(file);
      const a = document.createElement('a'); a.href = url; a.download = file.name; document.body.appendChild(a); a.click(); a.remove();
    };
    openSheet({
      title: steps.length > 1 ? `Ready: ${s.label}` : 'Export ready',
      body: `<p class="fname">${esc(file.name)}</p><p class="note">${mb(file.size)}${s.photos.length ? ` · ${s.photos.length} photos` : ''}</p>
        <ol class="steps">
          <li>Tap <b>Download</b>. The iPhone shows a preview of the ZIP.</li>
          <li>Tap the <b>share button</b> ${SHARE_ICON} at the bottom left of the preview.</li>
          <li>Choose <b>Save to Files</b> (or <b>OneDrive</b>) and pick the folder.</li>
          <li>When it’s saved, tap <b>✕</b> at the top left to come back here.</li>
        </ol>
        <p class="note">Works at any size. ${big ? `<b>Share…</b> is off for files over ${mb(SHARE_MAX)}: the share sheet loads the whole file into memory and the app closes.` : '<b>Share…</b> opens the share sheet directly (small files only).'}</p>`,
      foot: `<button class="btn ghost" data-close>Cancel</button><button class="btn ghost" id="sh" ${big ? 'disabled' : ''}>Share…</button><button class="btn" id="sv">Download</button>`,
      onClose() { if (url) { URL.revokeObjectURL(url); url = null; } },
      mount(el, close) {
        $('#sv', el).onclick = () => {
          download();
          const u = url; url = null; close(); url = u;     // keep the link alive while the download runs
          finish('dl');
        };
        $('#sh', el).onclick = async () => {
          if (big) return;
          try {
            if (navigator.canShare && navigator.canShare({ files: [file] })) await navigator.share({ files: [file], title: file.name });
            else { toast('Sharing isn’t available here — use Download'); return; }
          } catch (e) { if (e && e.name === 'AbortError') { toast('Not saved — tap Download or Share again'); return; } toast('Couldn’t share: ' + (e.message || e)); return; }
          close(); finish('share');
        };
      }
    });
  };
  next();
}

/* ================= Template + demo ================= */
function templateWorkbook() {
  const wb = XLSX.utils.book_new();
  const proj = XLSX.utils.aoa_to_sheet([['Project Number', '######.00'], ['Project Name', 'Example Condominiums'], ['Roofs', 'By unit'], [], ['Fill in the Units and Defects sheets, then import this file in the app.'], ['Schedule column: the visit day and time (e.g. Mon 11/16 8:00 AM, or an Excel date and time), or a number (1, 2, 3…). Scheduled units come first, earliest first, and the app shows the day and time. Leave it blank for units not on the schedule.'],
    ['Roofs: “By unit” records the Roof component at each unit. “By building” records it at buildings instead: list the buildings on the Buildings sheet (in the order to show them). Units then don’t offer Roof, and buildings offer only Roof.']]);
  proj['!cols'] = [{ wch: 18 }, { wch: 40 }];
  proj.B1.z = '@';   // text, so Excel keeps ######.00 instead of turning it into ######
  const units = XLSX.utils.aoa_to_sheet([['Unit', 'Address', 'Schedule'], ['101', '1200 Example Way #101', ''], ['102', '1200 Example Way #102', 2], ['103', '1200 Example Way #103', ''], ['201', '1200 Example Way #201', 1], ['202', '1200 Example Way #202', ''], ['203', '1200 Example Way #203', 3]]);
  units['!cols'] = [{ wch: 10 }, { wch: 32 }, { wch: 10 }];
  const defects = XLSX.utils.aoa_to_sheet([['Component', 'Code', 'Defect', 'Answer', 'Choices', 'Units', 'Multiple'], ...DEMO_DEFECTS,
    [], ['Answer: leave blank for 1 / 0 / NA / NR, or Number, Text or Choice. Choices: the options for a Choice, separated by commas (add "Other" to allow a typed answer). Units: shown next to a Number (any format is accepted, e.g. 41 1/2 or 3\'-6"; the spreadsheet gets decimals). Multiple: Yes on a component\'s rows gives one form per item (each window, each door), added on site with + Add.']]);
  defects['!cols'] = [{ wch: 18 }, { wch: 8 }, { wch: 52 }, { wch: 10 }, { wch: 50 }, { wch: 8 }, { wch: 9 }];
  XLSX.utils.book_append_sheet(wb, proj, 'Project');
  XLSX.utils.book_append_sheet(wb, units, 'Units');
  const bldgs = XLSX.utils.aoa_to_sheet([['Building', 'Description', 'Schedule']]);
  bldgs['!cols'] = [{ wch: 24 }, { wch: 32 }, { wch: 10 }];
  XLSX.utils.book_append_sheet(wb, defects, 'Defects');
  XLSX.utils.book_append_sheet(wb, bldgs, 'Buildings');
  dtTemplateSheets(wb);   // 1.19.0: DT Plan + DT Settings (destructive testing only; the VI ignores them)
  return wb;
}
const DEMO_DEFECTS = [
  ['Stucco', 'ST-1', 'Cracking at window/door corners'], ['Stucco', 'ST-2', 'Missing or inadequate weep screed clearance'], ['Stucco', 'ST-3', 'Staining / efflorescence below openings'], ['Stucco', 'ST-4', 'Improper control joint spacing'],
  ['Roof', 'RF-1', 'Flat or S-tiles?', 'Choice', 'Flat, S-tile'], ['Roof', 'RF-2', '# of cracked or slipped tiles', 'Number', '', 'count'], ['Roof', 'RF-3', 'Roof tile slope', 'Number', '', 'in./ft'], ['Roof', 'RF-4', 'Missing kick-out flashing at roof-wall'],
  ['Attic', 'AT-1', 'Inadequate insulation depth'], ['Attic', 'AT-2', 'Missing or blocked ventilation baffles'], ['Attic', 'AT-3', 'Water staining on sheathing'],
  ['Window', 'WN-1', 'Window type', 'Choice', 'Single Hung, Double Hung, Horizontal Slider, Casement, Fixed, Other', '', 'Yes'], ['Window', 'WN-2', 'AAMA label? If so, list the rating.', 'Text', '', '', 'Yes'],
  ['Window', 'WN-3', 'Missing or reversed sill pan flashing', '', '', '', 'Yes'], ['Window', 'WN-4', 'Water staining at interior sill', '', '', '', 'Yes'],
  ['Entry Door', 'ED-1', 'Weatherstrip gaps / daylight visible', '', '', '', 'Yes'], ['Entry Door', 'ED-2', 'Corrosion at hardware or frame', '', '', '', 'Yes'],
  ['Sliding Glass Door', 'SG-1', 'AAMA label? If so, list the rating.', 'Text', '', '', 'Yes'], ['Sliding Glass Door', 'SG-2', 'Breaches, discontinuities, or cracks in the frame', '', '', '', 'Yes'],
  ['Patio Door', 'PD-1', 'Problems opening, closing door (binding)', '', '', '', 'Yes'],
  ['Deck', 'DK-1', 'Guardrail height', 'Number', '', 'in.'], ['Deck', 'DK-2', 'Deck surface type', 'Text'],
];
function downloadTemplate() {
  const out = XLSX.write(templateWorkbook(), { bookType: 'xlsx', type: 'array' });
  const f = new File([out], 'Site Defects project template.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  shareStep([{ file: f, photos: [], label: 'Template' }]);
}
async function loadDemo(opts = {}) {
  const wb = templateWorkbook(), parsed = parseWorkbook(wb, 'demo.xlsx');
  parsed.dt = dtParse(wb); parsed.dtDemo = { open: !!opts.dt };   // 1.19.0: with a sample destructive test
  parsed.number = 'DEMO'; parsed.name = 'Demo project';
  confirmImport(parsed);
}

/* ================= Test mode (1.14.0) =================
   For trying out the whole export → combine process with lots of data, on one iPhone.
   - Test phones A–F each keep their data in their own storage, apart from the real projects and photos (which are
     never touched). Switching reloads the app. A banner shows which test phone is open.
   - "Fill with test data" builds the test project (the same on every test phone, so they combine as one project) and
     records it as that phone's inspector: results, typed answers, windows and doors, notes, and photos made up on the
     spot. Photos go through the normal steps: numbered and renamed, details and location written in, linked.
   - Test phones cover overlapping components and disagree now and then, so combining has real conflicts to show.
   - Everything else is real: Export, Did it save?, Check exports, the Combine page, clean-up. */
const TEST_NUMBER = '999999.00-TEST';
const TEST_SITE = { lat: 36.0395, lon: -114.9817 };   // a made-up site (Henderson, NV)
function testBandHTML() {
  return TEST_PHONE ? `<div class="test-band" role="note"><span><b>TEST PHONE ${TEST_PHONE}</b> · test data only</span><button id="tb-open">Test mode</button></div>` : '';
}
document.addEventListener('click', e => { if (e.target.closest('#tb-open')) openTestMode(); if (e.target.closest('#w-gen')) testGenSheet(); });
function switchTestPhone(letter) {
  try { if (letter) localStorage.setItem('sd-test-phone', letter); else localStorage.removeItem('sd-test-phone'); } catch (_) { toast('Couldn’t switch: this browser blocks storage'); return; }
  busy(letter ? `Opening test phone ${letter}…` : 'Back to the real phone…');
  setTimeout(() => location.reload(), 200);
}
async function testPhonesInUse() {
  try { return (await indexedDB.databases()).map(d => d.name).filter(n => /^site-defects-test-[A-F]$/.test(n || '')).map(n => n.slice(-1)).sort(); } catch (_) { return []; }
}
async function openTestMode() {
  const used = await testPhonesInUse();
  const btn = L => `<button class="btn ${L === TEST_PHONE ? '' : 'ghost'}" data-tp="${L}" ${L === TEST_PHONE ? 'disabled' : ''}>Phone ${L}${used.includes(L) ? ' ·&nbsp;has data' : ''}</button>`;
  openSheet({
    title: 'Test mode',
    body: `${TEST_PHONE ? `<p>You’re on <b>test phone ${TEST_PHONE}</b> (inspector <b>${esc(S.settings.initials)}</b>). Everything here is test data, kept apart from your real projects and photos.</p>
        <button class="btn" id="tm-gen" style="width:100%">Fill with test data…</button>
        <button class="btn ghost" id="tm-real" style="width:100%;margin-top:8px">Back to the real phone</button>`
      : `<p>Test mode lets you try the whole process (taking photos, exporting, checking the exports, combining on the PC) with lots of made-up data. Your real projects and photos aren’t touched.</p>`}
      <div class="section-h">Test phones</div>
      <p class="note">Each test phone is a separate “inspector” with its own data (phone A is inspector TA, B is TB, and so on). To test combining several inspectors, fill two or three test phones, export each one, and combine all the ZIPs on the PC.</p>
      <div class="tp-grid">${['A', 'B', 'C', 'D', 'E', 'F'].map(btn).join('')}</div>
      ${TEST_PHONE ? `<div class="section-h">Start over</div><button class="btn red" id="tm-del" style="width:100%">Delete test phone ${TEST_PHONE}</button>
        <p class="note">Deletes everything on test phone ${TEST_PHONE} and goes back to the real phone. ZIPs already saved to Files aren’t affected.</p>` : ''}
      <div class="section-h">How to test</div>
      <ol class="note tm-steps"><li>Open a test phone and tap <b>Fill with test data</b>.</li><li><b>Export</b> as usual and save the ZIPs to Files.</li><li>Repeat on another test phone or two (same numbers of units).</li><li>Run <b>Check exports</b> on each test phone (Export screen).</li><li>Move the ZIPs to the PC and run the <b>Combine</b> page.</li><li>Fill again (for example as “Yesterday” or with changed results) and export and combine again, to test later batches.</li></ol>`,
    foot: '<button class="btn ghost" data-close>Close</button>',
    mount(el, close) {
      el.querySelectorAll('[data-tp]').forEach(b => b.onclick = () => switchTestPhone(b.dataset.tp));
      const g = $('#tm-gen', el); if (g) g.onclick = () => { close(); via(openTestMode, testGenSheet)(); };
      const r = $('#tm-real', el); if (r) r.onclick = () => switchTestPhone('');
      const d = $('#tm-del', el); if (d) d.onclick = async () => {
        if (!await confirmSheet(`Delete test phone ${TEST_PHONE}?`, `Everything on test phone ${TEST_PHONE} (test projects, results and photos) is deleted. Your real projects aren’t affected.`, 'Delete', true)) return;
        busy('Deleting test phone…');
        try { (await db()).close(); } catch (_) {}
        await new Promise(res => { const q = indexedDB.deleteDatabase(DB_NAME); q.onsuccess = q.onerror = q.onblocked = () => res(); });
        switchTestPhone('');
      };
    }
  });
}
// small seeded random numbers, so every test phone agrees on the "true" answers and disagrees only where meant to
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function hashStr(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
const pick = (r, arr) => arr[Math.floor(r() * arr.length)];
function testWorkbook(nUnits, byBldg) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Project Number', TEST_NUMBER], ['Project Name', 'Test Condominiums'], ['Roofs', byBldg ? 'By building' : 'By unit']]), 'Project');
  const units = [['Unit', 'Address', 'Schedule']];
  for (let i = 0; i < nUnits; i++) { const label = String(Math.floor(i / 20) + 1) + pad(i % 20 + 1, 2); units.push([label, `${1200 + Math.floor(i / 20) * 10} Test Way #${label}`, i % 3 === 0 ? Math.floor(i / 3) + 1 : '']); }
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(units), 'Units');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Component', 'Code', 'Defect', 'Answer', 'Choices', 'Units', 'Multiple'], ...DEMO_DEFECTS]), 'Defects');
  const nB = Math.max(2, Math.ceil(nUnits / 20)), bl = [['Building', 'Description', 'Schedule']];
  for (let b = 1; b <= nB; b++) bl.push(['Bldg ' + b, `${1200 + (b - 1) * 10} Test Way`, b]);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(byBldg ? bl : [['Building', 'Description', 'Schedule']]), 'Buildings');
  return wb;
}
// Create (or reuse) the test project on this test phone, without the import screens.
async function testProject(nUnits, byBldg) {
  const have = S.projects.find(p => projNumKey(p.number) === projNumKey(TEST_NUMBER));
  if (have) { if (S.project !== have) await activate(have); return have; }
  const parsed = parseWorkbook(testWorkbook(nUnits, byBldg), 'test.xlsx');
  const m = await mergeLists(null, { ...parsed, units: [...parsed.units, ...parsed.buildings] });
  const p = { id: uid(), createdAt: Date.now(), state: {}, number: TEST_NUMBER, name: 'Test Condominiums', units: m.units, components: m.components, defects: m.defects,
    addedComps: m.addedComps, orphanComps: m.orphanComps, roofBy: parsed.roofBy, bldgComps: parsed.roofBy === 'building' ? parsed.bldgComps : [], multiComps: parsed.multiComps || [], inst: {} };
  await put('projects', { ...p, updatedAt: Date.now() });
  S.projects = (await getAll('projects')).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  await activate(S.projects.find(x => x.id === p.id));
  return S.project;
}
// A made-up photo: a coloured card naming what it shows, with grain so the file size is like a real photo's.
let noiseTile = null;
function testPhotoFile(big, lines, hue, t, geo) {
  const W = big ? 4032 : 1600, H = big ? 3024 : 1200;
  if (!noiseTile) {
    noiseTile = document.createElement('canvas'); noiseTile.width = noiseTile.height = 256;
    const g = noiseTile.getContext('2d'), id = g.createImageData(256, 256);
    for (let i = 0; i < id.data.length; i += 4) { const v = Math.random() * 255; id.data[i] = v; id.data[i + 1] = Math.random() * 255; id.data[i + 2] = v; id.data[i + 3] = 255; }
    g.putImageData(id, 0, 0);
  }
  const c = document.createElement('canvas'); c.width = W; c.height = H; const g = c.getContext('2d');
  const gr = g.createLinearGradient(0, 0, W, H); gr.addColorStop(0, `hsl(${hue},45%,58%)`); gr.addColorStop(1, `hsl(${(hue + 40) % 360},40%,32%)`);
  g.fillStyle = gr; g.fillRect(0, 0, W, H);
  g.globalAlpha = big ? 0.42 : 0.16; g.fillStyle = g.createPattern(noiseTile, 'repeat');
  g.save(); g.translate(Math.random() * 256, Math.random() * 256); g.fillRect(-256, -256, W + 512, H + 512); g.restore(); g.globalAlpha = 1;
  const fs = Math.round(W / 22);
  g.fillStyle = 'rgba(0,0,0,.55)'; g.fillRect(W * 0.05, H * 0.08, W * 0.9, fs * (lines.length + 1.2));
  g.fillStyle = '#fff'; g.font = `700 ${fs}px sans-serif`; g.textBaseline = 'top';
  lines.forEach((l, i) => g.fillText(l, W * 0.08, H * 0.08 + fs * (0.5 + i * 1.05), W * 0.84));
  const tc = drawTurned(c, 0, 0, W, H, 0, 480 / W);
  return Promise.all([blobOf(c, big ? 0.92 : 0.85), blobOf(tc, 0.72)]).then(([b, tb]) => {
    c.width = c.height = tc.width = tc.height = 0;
    const f = new File([b], 'image.jpg', { type: 'image/jpeg' });   // named like an iPhone camera photo
    f._thumb = tb; f._takenAt = t; f._geo = geo; f._lens = 'Test photo';
    return f;
  });
}
const TEST_NOTES = ['Hairline crack, approx. 1/16 in.', 'Owner reports leak during last rain.', 'Staining visible at lower corner.', 'Sealant failed; gap at head joint.', 'Could not access: furniture in the way.', 'Repaired previously by HOA?', 'Moisture meter reading elevated.', 'Same condition as adjacent unit.', 'See photos for close-up.', 'Measured with tape at center.'];
const TEST_TEXT = ['AAMA HC40', 'AAMA LC25', 'AAMA R15', 'None found', 'Label painted over', 'Composite', 'Concrete topping', 'Wood', 'Vinyl membrane'];
function testGenSheet() {
  if (!TEST_PHONE) { alertSheet('Test mode only', 'Test data can only be added on a test phone, never alongside your real projects. Open Settings → Test mode first.'); return; }
  const have = S.projects.find(p => projNumKey(p.number) === projNumKey(TEST_NUMBER));
  const seg = (id, opts, cur) => `<div class="seg" id="${id}" role="radiogroup">${opts.map(([v, l]) => `<button role="radio" data-v="${v}" aria-checked="${String(v) === String(cur)}">${l}</button>`).join('')}</div>`;
  const prev = S.settings.testGen || { units: 100, photos: 250, big: 0, day: 0, bldg: 0, change: 0 };
  openSheet({
    title: `Fill test phone ${TEST_PHONE}`,
    body: `<p class="note">Records the test project as inspector <b>${esc(S.settings.initials)}</b>. Use the same number of units and the same roof setting on every test phone, so they combine as one project.</p>
      <div class="field"><label>Units${have ? ' (test project already made: ' + have.units.filter(u => !isBldg(u)).length + ' units)' : ''}</label>${seg('g-units', [[25, '25'], [100, '100'], [300, '300'], [600, '600']], have ? have.units.filter(u => !isBldg(u)).length : prev.units)}</div>
      <div class="field"><label>Roofs</label>${seg('g-bldg', [[0, 'By unit'], [1, 'By building']], have ? (have.roofBy === 'building' ? 1 : 0) : prev.bldg)}</div>
      <div class="field"><label>Photos to add</label>${seg('g-photos', [[50, '50'], [250, '250'], [1000, '1,000'], [2000, '2,000']], prev.photos)}</div>
      <div class="field"><label>Photo files</label>${seg('g-big', [[0, 'Small (fast)'], [1, 'Real size (~5 MB)']], prev.big)}<span class="hint" id="g-est"></span></div>
      <div class="field"><label>Taken</label>${seg('g-day', [[0, 'Today'], [1, 'Yesterday'], [2, '2 days ago'], [3, '3 days ago']], prev.day)}<span class="hint">Photo dates, names and times. For several site days, fill once per day.</span></div>
      <div class="field"><label>Results already recorded</label>${seg('g-change', [[0, 'Keep'], [1, 'Change some']], prev.change)}<span class="hint">“Change some” changes about 1 in 10 recorded results and notes, to test the Change Log and later combines.</span></div>`,
    foot: `<button class="btn ghost" data-close>Cancel</button><button class="btn" id="g-go">Fill</button>`,
    mount(el, close) {
      const val = id => +$(`#${id} [aria-checked="true"]`, el).dataset.v;
      const est = () => { const n = val('g-photos'), big = val('g-big'); $('#g-est', el).textContent = `About ${mb(n * (big ? 5.5 : 0.35) * 1048576)} on this phone${big ? ', and a few minutes per 100 photos' : ''}.`; };
      el.querySelectorAll('.seg').forEach(sg => sg.addEventListener('click', e => { const b = e.target.closest('[data-v]'); if (!b || (have && (sg.id === 'g-units' || sg.id === 'g-bldg'))) return; sg.querySelectorAll('[data-v]').forEach(x => x.setAttribute('aria-checked', x === b)); est(); }));
      est();
      $('#g-go', el).onclick = async () => {
        const o = { units: val('g-units'), bldg: val('g-bldg'), photos: val('g-photos'), big: val('g-big'), day: val('g-day'), change: val('g-change') };
        S.settings.testGen = o; await saveSettings(); close(); await testFill(o);
      };
    }
  });
}
async function testFill(o) {
  let stop = false;
  const ov = document.createElement('div'); ov.className = 'gen-ov';
  ov.innerHTML = `<div class="gen-box"><b>Filling test phone ${TEST_PHONE}</b><div class="gen-t">Setting up…</div><div class="gen-bar"><span></span></div><button class="btn ghost" id="gen-stop">Stop</button></div>`;
  document.body.appendChild(ov);
  $('#gen-stop', ov).onclick = () => { stop = true; $('#gen-stop', ov).textContent = 'Stopping…'; };
  const show = (t, f) => { $('.gen-t', ov).textContent = t; $('.gen-bar span', ov).style.width = Math.round(Math.min(1, f) * 100) + '%'; };
  let made = 0, recorded = 0, changed = 0;
  const t0 = Date.now();
  try {
    const p = await testProject(o.units, !!o.bldg);
    const k = TEST_PHONE.charCodeAt(0) - 65;                       // A = 0, B = 1, …
    const me = rng(hashStr(TEST_PHONE + '|' + Date.now()));          // this phone, this run
    const ini = S.settings.initials;
    // components: each test phone covers two of every four (so each component is covered by two phones)
    const unitComps = compsOfKind('unit'), bldgComps = compsOfKind('building');
    const mine = c => { const i = p.components.indexOf(c) % 4; return i === k % 4 || i === (k + 1) % 4; };
    const places = [...unitsInOrder('unit').map(u => ({ u, comps: unitComps.filter(mine) })), ...unitsInOrder('building').map(u => ({ u, comps: bldgComps }))];
    // times: spread through the site day (8 am – 5 pm), or for "Today" from up to 9 hours ago until now (never before midnight)
    const day = new Date(); day.setDate(day.getDate() - o.day); day.setHours(0, 0, 0, 0);
    const start = o.day ? day.getTime() + 8 * 3600000 : Math.max(day.getTime() + 60000, Date.now() - 9 * 3600000);
    const end = o.day ? day.getTime() + 17 * 3600000 : Date.now() - 5000;
    let clock = start; const step = Math.max(1000, (end - start) / (o.photos + 2));
    const tick = () => (clock = Math.min(end, clock + step * (0.5 + me())));
    const obsTime = () => Math.round(start + me() * (end - start));
    // 1. results, answers, notes (and windows / doors) — about 85% of units, at random
    const todo = [];   // where photos can go: { unit, comp, item, defectId, weight }
    const obsOut = [];
    for (const { u, comps } of places) {
      if (stop) break;
      const unitR = rng(hashStr(TEST_NUMBER + '|' + u.label));
      if (unitR() > 0.85 && me() > 0.3) continue;                     // not visited (yet)
      for (const comp of comps) {
        let items = [null];
        if (isMulti(comp)) {
          const key = itemsKey(u.label, comp), cnt = 1 + Math.floor(rng(hashStr(u.label + '|' + comp))() * 4);   // same on every phone
          p.inst[key] = p.inst[key] || [];
          for (let n = 1; n <= cnt; n++) if (!p.inst[key].some(x => x.n === n)) p.inst[key].push({ n, label: `${comp} ${n}`, at: Date.now() });
          items = p.inst[key].map(x => x.n);
        }
        for (const n of items) {
          for (const d0 of defectsFor(comp)) {
            const id = n ? itemCid(d0.id, n) : d0.id, d = defectById(id);
            const truth = rng(hashStr(TEST_NUMBER + '|' + u.label + '|' + id));
            const o0 = getObs(u.label, id);
            if (o0 && (o0.value || o0.ans) && !(o.change && me() < 0.1)) { if (o0.value === '1') todo.push({ unit: u.label, comp, item: n, defectId: id, weight: 0.3 }); continue; }
            const ob = await ensureObs(u.label, id);
            const before = ob.value + '|' + ob.ans;
            if (isTyped(d)) {
              const a = answerOf(d), r = truth();
              if (r < 0.08) { ob.value = 'NA'; ob.ans = ''; }
              else { ob.value = ''; ob.ans = a === 'choice' ? pick(truth, d.choices.filter(x => x !== 'Other')) : a === 'number' ? (d.units === 'count' ? String(Math.floor(truth() * 12)) : pick(truth, ['41 1/2', '36', '42.25', "3'-6\"", '4', '5 1/4'])) : pick(truth, TEST_TEXT); }
            } else {
              const r = truth();
              ob.value = r < 0.2 ? '1' : r < 0.82 ? '0' : r < 0.95 ? 'NA' : 'NR'; ob.ans = '';
            }
            const other = () => { if (isTyped(d)) { ob.value = ''; ob.ans = answerOf(d) === 'choice' ? pick(me, d.choices.filter(x => x !== 'Other' && x !== ob.ans)) || 'Other' : answerOf(d) === 'number' ? String(Math.floor(me() * 50)) : pick(me, TEST_TEXT.filter(x => x !== ob.ans)); } else ob.value = pick(me, ['1', '0', 'NA', 'NR'].filter(x => x !== ob.value)); };
            if (me() < 0.04) other();                                      // this inspector saw it differently (a conflict when combined)
            if (o0 && (o0.value || o0.ans) && before === ob.value + '|' + ob.ans) other();   // "Change some": always a real change
            if (me() < 0.15) ob.notes = pick(me, TEST_NOTES);
            ob.updatedAt = obsTime(); ob.inspector = ini;
            if (o0 && before !== ob.value + '|' + ob.ans) changed++;
            obsOut.push(ob); recorded++;
            todo.push({ unit: u.label, comp, item: n, defectId: id, weight: ob.value === '1' ? 3 : ob.value === '0' ? 0.6 : isTyped(d) ? 0.5 : 0.1 });
          }
        }
        if (me() < 0.1) { const gid = generalId(comp), g = await ensureObs(u.label, gid); g.notes = pick(me, TEST_NOTES); g.updatedAt = obsTime(); g.inspector = ini; obsOut.push(g); }
      }
      if (obsOut.length > 400) { const d = await db(), t = d.transaction('obs', 'readwrite'); obsOut.splice(0).forEach(x => t.objectStore('obs').put(x)); await txDone(t); }
      show(`Recording results… ${recorded.toLocaleString()}`, 0.05);
    }
    { const d = await db(), t = d.transaction('obs', 'readwrite'); obsOut.splice(0).forEach(x => t.objectStore('obs').put(x)); await txDone(t); }
    await saveProject();
    // 2. photos: mostly of defective conditions, some general, about 1 in 10 left unlinked, a few linked to two conditions
    const total = todo.reduce((a, x) => a + x.weight, 0);
    const choose = () => { let r = me() * total; for (const x of todo) { r -= x.weight; if (r <= 0) return x; } return todo[todo.length - 1]; };
    const st = p.state, keep = { unit: st.unit, component: st.component, item: { ...(st.item || {}) } };
    const order = [];
    for (let i = 0; i < o.photos && todo.length; i++) order.push(choose());
    const rank = new Map(places.map((x, i) => [x.u.label, i]));
    order.sort((a, b) => rank.get(a.unit) - rank.get(b.unit) || p.components.indexOf(a.comp) - p.components.indexOf(b.comp));   // taken unit by unit, like on site
    for (const x of order) {
      if (stop) break;
      st.unit = x.unit; st.component = x.comp; if (x.item) { st.item = st.item || {}; st.item[itemsKey(x.unit, x.comp)] = x.item; }
      const d = defectById(x.defectId), r = me();
      const kind = r < 0.1 ? 'unlinked' : r < 0.2 ? 'general' : 'linked';
      const t = tick(), geo = { lat: TEST_SITE.lat + (rank.get(x.unit) % 20) * 0.00012 + (me() - 0.5) * 0.00004, lon: TEST_SITE.lon + Math.floor(rank.get(x.unit) / 20) * 0.0003 + (me() - 0.5) * 0.00004, alt: 520 + me() * 6, acc: 4 + me() * 20, t };
      const f = await testPhotoFile(!!o.big, ['TEST PHOTO · ' + ini, `${kindWord(x.unit)} ${x.unit} · ${x.comp}${x.item ? ' ' + x.item : ''}`, kind === 'linked' ? `${d.code || ''} ${d.label}`.trim() : kind === 'general' ? 'General photo' : 'Not linked', new Date(t).toLocaleString()], (p.components.indexOf(x.comp) * 47) % 360, t, geo);
      const linkTo = kind === 'linked' ? x.defectId : kind === 'general' ? itemCid(generalId(x.comp), x.item) : null;
      const added = await addPhotos([f], linkTo, { quiet: true });
      if (added[0] && kind === 'linked' && me() < 0.08) { const other = todo.find(y => y.unit === x.unit && y.comp === x.comp && y.defectId !== x.defectId); if (other) await linkPhoto(added[0], other.defectId, null); }
      made += added.length;
      const el = (Date.now() - t0) / 1000, rate = made / Math.max(1, el);
      show(`Photo ${made.toLocaleString()} of ${order.length.toLocaleString()} · about ${Math.max(0, Math.round((order.length - made) / Math.max(rate, 0.01)))} s left`, 0.1 + 0.9 * made / order.length);
      if (made % 25 === 0) await sleep(0);
    }
    st.unit = keep.unit || st.unit; st.component = keep.component || st.component; st.item = keep.item; await saveProject();
  } catch (e) {
    alertSheet('Test data stopped', String(e && e.message || e));
  } finally {
    ov.remove();
    await activate(S.project); render(); setTimeout(crcIdle, 2000);
  }
  alertSheet(stop ? 'Stopped' : 'Test data added', `Test phone ${TEST_PHONE} (${S.settings.initials}): ${recorded.toLocaleString()} results recorded${changed ? `, ${changed} of them changed` : ''}, ${made.toLocaleString()} photos added in ${Math.round((Date.now() - t0) / 1000)} s.\n\nNext: Export (spreadsheet + photos), save the ZIPs to Files, then combine them on the PC.`);
}

/* ================= Boot ================= */
$('#cam-input').addEventListener('change', onFilesChosen);
$('#lib-input').addEventListener('change', onFilesChosen);
$('#xls-input').addEventListener('change', e => { const f = e.target.files && e.target.files[0]; if (f) importProjectFile(f); });

const BOOT_AT = Date.now();
// Anything that a reload would lose or interrupt.
function appBusy() {
  return !!(document.querySelector('.scrim, .busy, .cam') || pendingCapture || (batch && batch.photos && batch.photos.length) ||
    (typeof CAM !== 'undefined' && (CAM.el || CAM.rec)) || document.hidden || noteTimers.size ||
    (document.activeElement && /TEXTAREA|INPUT|SELECT/.test(document.activeElement.tagName)));
}
function showUpdateBanner() {
  if (document.getElementById('upd')) return;
  const b = document.createElement('button'); b.id = 'upd'; b.className = 'upd-banner';
  b.innerHTML = '<b>Update ready</b> — tap to restart';
  b.onclick = async () => {
    if (document.querySelector('.scrim, .busy, .cam') || pendingCapture || (batch && batch.photos && batch.photos.length)) { toast('Finish what you’re doing first, then tap again'); return; }
    await flushNotes(); location.reload();
  };
  document.body.appendChild(b);
}
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').then(reg => {
      reg.addEventListener('updatefound', () => {
        const w = reg.installing;
        w && w.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) toast('Updating…'); });
      });
      reg.update().catch(() => {});
    }).catch(() => {});
    // When a new version takes over, reload once so it's used straight away (skipped mid-task).
    let hadController = !!navigator.serviceWorker.controller, reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController) { hadController = true; return; }
      if (reloaded) return;
      // Reload by itself only in the first moments after the app opens, when nothing can be in progress.
      // Any later: show "Update ready — tap to restart" and let the user choose the moment.
      if (Date.now() - BOOT_AT < 5000 && !appBusy()) { reloaded = true; location.reload(); return; }
      showUpdateBanner();
    });
  });
}

/* ================= Screen zoom lock =================
   On (default): pinch and double-tap don't zoom the screen. Off: normal iPhone zooming.
   The built-in camera's own pinch-to-zoom is separate and always works. */
function zoomLocked() { return document.documentElement.classList.contains('zoom-locked'); }
function applyZoomLock(on = S.settings.lockZoom !== false) {
  document.documentElement.classList.toggle('zoom-locked', on);
  const m = document.querySelector('meta[name="viewport"]');
  // maximum-scale=1 also snaps the screen back if it was zoomed when the lock is switched on
  if (m) m.setAttribute('content', on
    ? 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover'
    : 'width=device-width, initial-scale=1, viewport-fit=cover');
}
// the camera and the photo viewer handle pinch themselves, so the screen zoom lock leaves them alone
const outsideCamera = e => !(e.target && e.target.closest && e.target.closest('.cam, .viewer-wrap'));
// iOS ignores user-scalable=no for pinch, so block the pinch gesture itself while locked
['gesturestart', 'gesturechange'].forEach(t => document.addEventListener(t, e => { if (zoomLocked() && outsideCamera(e)) e.preventDefault(); }, { passive: false }));
document.addEventListener('touchmove', e => { if (zoomLocked() && e.touches && e.touches.length > 1 && outsideCamera(e)) e.preventDefault(); }, { passive: false });
applyZoomLock(true);   // locked from the first moment; the saved choice is applied once settings load

// A second tap on a panel button within ~0.6 s is ignored (stops double-saves, double-creates, double-deletes).
const lastTapAt = new WeakMap();
document.addEventListener('click', e => {
  const b = e.target.closest && e.target.closest('.sheet .btn, .sheet .mini');
  if (!b || b.closest('.stepper')) return;
  const t = lastTapAt.get(b), now = Date.now();
  if (t && now - t < 600) { e.stopImmediatePropagation(); e.preventDefault(); return; }
  lastTapAt.set(b, now);
}, true);

// Opened in a Safari tab instead of from the Home Screen: its data is kept separately, so say so.
const isStandalone = () => navigator.standalone === true || (window.matchMedia && matchMedia('(display-mode: standalone)').matches);
function showBrowserBanner() {
  if (isStandalone() || document.getElementById('in-browser')) return;
  const b = document.createElement('div'); b.id = 'in-browser'; b.className = 'browser-banner'; b.setAttribute('role', 'note');
  b.textContent = 'You’re in Safari, not the Site Defects app — data here is separate.';
  // 1.10.13: choose the Home Screen icon before adding the app to the Home Screen
  const ic = document.createElement('button'); ic.type = 'button'; ic.className = 'bb-icon'; ic.onclick = openIconPicker;
  ic.innerHTML = `<img alt="" src="${iconFile(chosenIcon())}"> Choose Home Screen icon ›`;
  b.appendChild(document.createElement('br')); b.appendChild(ic);
  document.body.prepend(b); document.documentElement.classList.add('in-browser');
  const fit = () => document.documentElement.style.setProperty('--bb-h', b.offsetHeight + 'px');
  fit(); addEventListener('resize', fit);
}
// Home Screen icon choice (1.10.13). iPhone saves a web app's icon once, when it's added to the Home Screen,
// from the page's apple-touch-icon link at that moment. So the choice is made in the Safari tab, before
// Share → Add to Home Screen, and only changes the link. Each design has its own file names: Safari
// remembers icons by file name. The choice is remembered in this Safari tab only (a convenience).
// 1.10.14: four backgrounds × two marks (SGH logo, clipboard & camera) = 8 icons. id = '<mark>-<background>'.
const ICON_BGS = [['gradient', 'Green gradient'], ['charcoal', 'Charcoal'], ['pattern', 'Gradient with pattern'], ['mint', 'Pattern with mint glow']];
const ICON_MARKS = [['sgh', 'SGH logo'], ['clip', 'Clipboard & camera']];
const HOME_ICONS = ICON_MARKS.flatMap(([m, mn]) => ICON_BGS.map(([b, bn]) => ({ id: `${m}-${b}`, mark: m, markName: mn, name: bn })));
const iconFile = id => `icon-${id}-180.png`;
function chosenIcon() {
  let v = null; try { v = localStorage.getItem('sd-home-icon'); } catch (_) {}
  if (v && !v.includes('-')) v = 'sgh-' + v;   // choices saved by 1.10.13
  return HOME_ICONS.some(x => x.id === v) ? v : 'sgh-gradient';
}
function applyHomeIcon(id) {
  const href = iconFile(id);
  let l = document.querySelector('link[rel="apple-touch-icon"]');
  if (!l) { l = document.createElement('link'); l.rel = 'apple-touch-icon'; document.head.appendChild(l); }
  l.setAttribute('href', href); l.setAttribute('sizes', '180x180');
  const f = document.querySelector('link[rel="icon"]'); if (f) f.setAttribute('href', href);
  const bi = document.querySelector('.bb-icon img'); if (bi) bi.src = href;
}
function openIconPicker() {
  const cur = chosenIcon();
  openSheet({
    title: 'Home Screen icon',
    body: `<p class="note">Pick an icon, then tap <b>Share</b> (the square with an arrow) → <b>Add to Home Screen</b>. The preview there shows the icon you picked.</p>
      ${ICON_MARKS.map(([m, mn]) => `<h3 class="icon-pick-h">${esc(mn)}</h3><div class="icon-pick">${HOME_ICONS.filter(x => x.mark === m).map(x => `<button type="button" data-icon="${x.id}" aria-pressed="${x.id === cur}"><img alt="" src="${iconFile(x.id)}"><span>${esc(x.name)}</span></button>`).join('')}</div>`).join('')}
      <p class="note">The icon is fixed once the app is on the Home Screen. To change it later the app has to be removed and added again, and <b>removing it deletes every project and photo on the phone</b>, so only do that after everything is exported and combined.</p>`,
    mount(el, close) {
      el.querySelectorAll('[data-icon]').forEach(btn => btn.onclick = () => {
        const id = btn.dataset.icon;
        try { localStorage.setItem('sd-home-icon', id); } catch (_) {}
        applyHomeIcon(id);
        el.querySelectorAll('[data-icon]').forEach(o => o.setAttribute('aria-pressed', String(o === btn)));
        toast('Icon chosen. Now tap Share → Add to Home Screen');
        setTimeout(close, 500);
      });
    }
  });
}
if (!isStandalone()) applyHomeIcon(chosenIcon());
showBrowserBanner();

// Photos 2+ days old that Check exports hasn't confirmed yet: remind once a day, so they're exported before the phone fills up.
async function unconfirmedReminder() {
  const today = dateKey(Date.now());
  if (S.settings.unconfWarnDay === today) return;
  const sod = new Date(); sod.setHours(0, 0, 0, 0);
  const cutoff = sod.getTime() - 2 * 86400000 + 86400000;   // taken before yesterday
  const old = (await getAll('photos')).filter(p => !p.removed && !isConfirmed(p) && p.takenAt < cutoff);
  if (!old.length) return;
  S.settings.unconfWarnDay = today; await saveSettings();
  const bytes = old.reduce((s, p) => s + (p.size || 0), 0);
  const first = new Date(Math.min(...old.map(p => p.takenAt)));
  alertSheet('Photos not checked yet', `${old.length} photo${old.length > 1 ? 's' : ''} (${mb(bytes)}), the oldest from ${first.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${old.length > 1 ? 'haven’t' : 'hasn’t'} been found in a saved ZIP yet, so ${old.length > 1 ? 'they’re' : 'it’s'} still taking space on this phone.\n\nExport them, then run Check exports (Export screen) on the saved ZIPs. Photos are only cleared after they’ve been checked.`);
}
loadAll().then(() => { applyZoomLock(); render(); refreshStorage(); setTimeout(crcIdle, 8000); setTimeout(() => autoClean().then(() => unconfirmedReminder()).catch(() => {}), 1500); }).catch(e => { document.getElementById('app').innerHTML = '<div class="welcome"><h1>Storage unavailable</h1><p>' + esc(e.message || e) + '</p><p>Private Browsing blocks storage. Open the app from your Home Screen or a normal Safari tab.</p></div>'; });
