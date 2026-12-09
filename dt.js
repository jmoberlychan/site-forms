/* Site Defects — Destructive testing (1.19.0)
   A separate part of the app for water testing windows, sliding glass doors and entry doors. Kept apart from the visual
   inspection (VI) on purpose:
   - its own screens, in their own colours, with a "DESTRUCTIVE TESTING" band, so it can't be mistaken for VI;
   - its own data (stored under "dt|<project id>" in the meta store; VI results are never read or changed);
   - its own spreadsheet in the export ("<Project#> <date> <Initials> DT Water Tests.xlsx"), beside the VI one;
   - its own photo folders: Photos/DT/<Unit>/<Opening>/<Step>/. Photos share the inspector's daily numbering, so
     every photo of the day is accounted for, and they go through the same export, Check exports and Combine steps.
   Set up from the same project Excel as VI, on extra sheets whose names start with "DT":
   - DT Plan: one row per test location (unit + test type), with the statistician's random order of openings
     across the row (columns headed 1, 2, 3…). On site the inspector walks that order: test the opening, or record
     why not (not accessible, not testable, doesn't exist) with a photo, and move to the next.
   - DT Settings (optional): design and historic test pressures and the default durations. */
'use strict';

const DT_TYPES = {
  window: { name: 'Window water test', short: 'Window', item: 'Window', chamber: true, sillPan: false, vi: /window/i },
  sgd: { name: 'Sliding glass door water test', short: 'SGD', item: 'SGD', chamber: true, sillPan: true, vi: /sliding|\bsgd\b|slider/i },
  door: { name: 'Entry door water test', short: 'Entry door', item: 'Entry Door', chamber: false, sillPan: true, vi: /entry/i },
};
const DT_SKIP = { access: 'Not accessible', testable: 'Not testable', missing: 'Doesn’t exist' };
const DT_SRC = ['Product', 'Surround', 'Both', 'Undetermined'];
const DT_DEF = { dp: '', hist: '', rack: '', head: '', sillMin: '15', cycMin: '15' };
const DT_SET_LABEL = { dp: 'Design test pressure (psf)', hist: 'Historic test pressure (psf)', rack: 'Spray rack pressure (psi)', head: 'Sill track head (in. of water)', sillMin: 'Sill track test duration (min)', cycMin: 'Spray cycle duration (min)' };
const DT = { rec: null, saveT: null, showAll: new Set() };

/* ---------------- setup sheets ---------------- */
const isDtSheetName = n => /^\s*dt(\b|_)|destructive/i.test(String(n || ''));
function dtTypeOf(t) {
  const s = String(t || '').trim().toLowerCase();
  if (!s) return 'window';
  if (/sgd|sliding|slider/.test(s)) return 'sgd';
  if (/door/.test(s)) return 'door';
  if (/^w\b|^wwt|window/.test(s)) return 'window';
  return null;
}
const dtNorm = v => String(v ?? '').trim().toLowerCase().replace(/[\s_]+/g, ' ');
// Reads the DT sheets of a setup workbook. Returns null when there are none (the project has no destructive testing).
function dtParse(wb) {
  const names = wb.SheetNames.filter(isDtSheetName);
  if (!names.length) return null;
  const settings = {}, locs = [], warnings = [], seen = new Map();
  const ord = /^(?:#\s*|no\.?\s*|order\s*#?\s*|random\s*#?\s*|selection\s*#?\s*|sel\s*#?\s*|pick\s*#?\s*|rank\s*#?\s*)?(\d{1,3})$/;
  for (const name of names) {
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: '', raw: false, blankrows: false });
    // settings: "Design test pressure (psf) | 3.0" rows, on any DT sheet
    for (const r of rows) {
      const k = dtNorm(r[0]), v = String(r[1] ?? '').trim();
      if (!k || !v || !/^-?\d*\.?\d+$/.test(v.replace(/\s*(psf|psi|in\.?|min|minutes)$/i, ''))) continue;
      const num = v.replace(/\s*(psf|psi|in\.?|min|minutes)$/i, '');
      if (/design/.test(k) || /^dp\b/.test(k)) settings.dp = num;
      else if (/historic/.test(k)) settings.hist = num;
      else if (/sill/.test(k) && /(min|duration|time)/.test(k)) settings.sillMin = num;   // before "rack": "sill tRACK"
      else if (/head|water column/.test(k)) settings.head = num;
      else if (/\b(spray )?rack\b|nozzle/.test(k) && !/sill/.test(k)) settings.rack = num;
      else if (/(cycle|spray|test)/.test(k) && /(min|duration|time)/.test(k)) settings.cycMin = num;
    }
    // the plan: a header row with a Unit column
    let h = -1;
    for (let r = 0; r < Math.min(rows.length, 8); r++) if ((rows[r] || []).some(c => /^(unit|units|unit #|unit no\.?|unit number|unit address|address)$/.test(dtNorm(c)))) { h = r; break; }
    if (h < 0) continue;
    const head = rows[h].map(dtNorm), col = {};
    const find = re => head.findIndex(c => re.test(c));
    col.unit = find(/^(unit|units|unit #|unit no\.?|unit number|unit address)$/); if (col.unit < 0) col.unit = find(/^address$/);
    col.type = find(/^(test|test type|type|dt type|opening|opening type|component|product)$/);
    col.id = find(/^(test id|test #|test no\.?|id|dt id|dt #|dt no\.?|location id|dt location)$/);
    col.want = find(/^(to test|# to test|number to test|openings to test|qty|quantity|count|tests|# of tests|number of tests)$/);
    col.vi = find(/^(vi component|pre-?test vi|pre-?test vi component|vi form)$/);
    col.notes = find(/^(notes?|comments?|description|location notes)$/);
    const used = new Set(Object.values(col).filter(i => i >= 0));
    const orderCols = head.map((c, i) => ({ i, m: ord.exec(c) })).filter(x => x.m && !used.has(x.i)).sort((a, b) => +a.m[1] - +b.m[1]).map(x => x.i);
    rows.slice(h + 1).forEach((r, ri) => {
      const unit = String(r[col.unit] ?? '').trim(); if (!unit) return;
      const cell = k => col[k] >= 0 ? String(r[col[k]] ?? '').trim() : '';
      const typeText = cell('type'), type = dtTypeOf(typeText);
      if (!type) { warnings.push(`${name} row ${h + ri + 2}: test type “${typeText}” isn’t a window, sliding glass door or entry door, so the row was skipped.`); return; }
      const order = [];
      for (const c of orderCols) { const v = String(r[c] ?? '').trim(); if (v !== '' && !order.includes(v)) order.push(v); }
      const testId = cell('id');
      let id = 'L' + shortHash(unit + '|' + type + '|' + testId);
      const n = (seen.get(id) || 0) + 1; seen.set(id, n); if (n > 1) id += '-' + n;
      const want = Math.max(1, parseInt(cell('want'), 10) || 1);
      locs.push({ id, testId, unit, type, item: type === 'door' && /patio/i.test(typeText) ? 'Patio Door' : '', want, order, viComp: cell('vi'), notes: cell('notes') });
    });
  }
  return { locs, settings, warnings };
}
function dtBlank(pid) { return { k: 'dt|' + pid, v: 1, setup: { at: 0, locs: [], settings: { ...DT_DEF } }, extra: [], picks: {}, tests: {}, state: { on: false, view: 'list' } }; }
function dtFix(rec, pid) {
  const b = dtBlank(pid);
  for (const k of Object.keys(b)) if (rec[k] == null) rec[k] = b[k];
  rec.setup.settings = { ...DT_DEF, ...(rec.setup.settings || {}) };
  rec.setup.locs = rec.setup.locs || [];
  return rec;
}
// Importing the setup file again replaces the plan. Locations with anything recorded that aren't in the new plan are kept.
async function dtImport(pid, parsed) {
  if (!parsed) return;
  const rec = dtFix((await get('meta', 'dt|' + pid)) || dtBlank(pid), pid);
  const photos = await byProject('photos', pid);
  const used = id => (rec.picks[id] || []).length || Object.values(rec.tests).some(t => t.loc === id) || photos.some(p => p.dt && p.dt.loc === id);
  const fresh = new Set(parsed.locs.map(l => l.id));
  const kept = rec.setup.locs.filter(l => !fresh.has(l.id) && used(l.id)).map(l => ({ ...l, orphan: true }));
  rec.setup = { at: Date.now(), locs: parsed.locs, settings: { ...DT_DEF, ...rec.setup.settings, ...parsed.settings } };
  rec.extra = [...rec.extra.filter(l => !fresh.has(l.id)), ...kept];
  await put('meta', rec);
  if (DT.rec && DT.rec.k === rec.k) DT.rec = rec;
}
async function dtLoad(pid) {
  clearTimeout(DT.saveT); DT.saveT = null;
  DT.rec = pid ? dtFix((await get('meta', 'dt|' + pid)) || dtBlank(pid), pid) : null;
}
async function dtSave() { clearTimeout(DT.saveT); DT.saveT = null; if (DT.rec) await put('meta', DT.rec); }
function dtSaveSoon() { clearTimeout(DT.saveT); DT.saveT = setTimeout(dtSave, 400); }
document.addEventListener('visibilitychange', () => { if (document.hidden && DT.saveT) dtSave(); });

/* ---------------- lookups ---------------- */
const dtLocs = () => DT.rec ? [...DT.rec.setup.locs, ...DT.rec.extra] : [];
const dtLoc = id => dtLocs().find(l => l.id === id);
const dtTests = () => DT.rec ? Object.values(DT.rec.tests).sort((a, b) => a.at - b.at) : [];
const dtTest = id => DT.rec && DT.rec.tests[id];
const dtSet = () => (DT.rec && DT.rec.setup.settings) || DT_DEF;
const dtType = t => DT_TYPES[t] || DT_TYPES.window;
const dtItem = loc => (loc && loc.item) || dtType(loc && loc.type).item;
const dtOpeningLabel = (loc, opening) => (dtItem(loc) + (String(opening ?? '').trim() !== '' ? ' ' + String(opening).trim() : '')).trim();
const dtPicks = loc => (DT.rec.picks[loc.id] = DT.rec.picks[loc.id] || []);
function dtHas() { return !!DT.rec && (dtLocs().length > 0 || dtTests().length > 0); }
function dtIsOn() { return !!(S.project && DT.rec && DT.rec.state && DT.rec.state.on); }
function dtUnitDesc(u) { const e = S.project && S.project.units.find(x => x.label === u); return e ? e.desc || '' : ''; }
// The random order, walked: which entries are decided, how many are tested, and which opening is next.
function dtWalk(loc) {
  const picks = dtPicks(loc), byI = new Map();
  for (const p of picks) if (p.i != null) byI.set(p.i, p);
  const tested = picks.filter(p => p.d === 'tested').length;
  let next = -1; for (let i = 0; i < loc.order.length; i++) if (!byI.has(i)) { next = i; break; }
  return { picks, byI, tested, next, done: tested >= loc.want };
}
function dtStepName(test, s) {
  if (s === 'pre') return 'Pre-test VI';
  if (s === 'sill') return 'Sill track test';
  if (s === 'gen') return 'General';
  const m = /^c(\d+)$/.exec(s || ''); if (m) return (test && test.type === 'door' ? 'Water test ' : 'Spray cycle ') + m[1];
  return 'Not tested';
}
const dtNum = v => { const x = parseMeasure(v); return x == null ? null : x; };
function dtDpKind(dp) {
  const v = dtNum(dp), s = dtSet(); if (v == null) return '';
  if (v === 0) return 'static';
  if (s.dp !== '' && dtNum(s.dp) === v) return 'design pressure';
  if (s.hist !== '' && dtNum(s.hist) === v) return 'historic pressure';
  return '';
}
function dtCycleLabel(test, i) {
  const c = test.cycles[i]; if (!c) return '';
  const n = (test.type === 'door' ? 'Water test ' : 'Cycle ') + (i + 1);
  if (test.type === 'door') return n + (c.method ? ' · ' + c.method : '');
  const k = dtDpKind(c.dp);
  return n + (String(c.dp ?? '').trim() !== '' ? ` · ${c.dp} psf${k ? ' (' + k + ')' : ''}` : '');
}
const dtPhotosWhere = fn => S.photos.filter(p => p.dt && fn(p.dt));

/* ---------------- photo tags and paths ----------------
   A DT photo carries p.dt = { loc, t (test id), pk (skip id), s (step), f (folder), sf (step folder) }.
   Its sorted copy goes to Photos/DT/<Unit>/<f>/<sf>/ (dtPathOf in app.js reads only the photo itself). */
function dtTagFor(step, { loc, test, pick }) {
  const tg = { loc: loc.id, s: step };
  if (test) { tg.t = test.id; tg.f = test.label; tg.sf = dtStepName(test, step); }
  else if (pick) { tg.pk = pick.id; tg.f = dtOpeningLabel(loc, pick.opening) + ' (not tested)'; tg.sf = ''; tg.s = 'skip'; }
  else { tg.f = dtType(loc.type).short + ' tests - general'; tg.sf = ''; tg.s = 'gen'; }
  const p = S.project;
  const what = test ? `${test.label} | ${tg.sf}` : pick ? `${tg.f} | ${DT_SKIP[pick.d] || ''}` : 'General';
  return { unit: loc.unit, comp: 'DT: ' + dtType(loc.type).name, tag: tg,
    desc: `${p.number}${p.name ? ' ' + p.name : ''} | DESTRUCTIVE TESTING | Unit ${loc.unit} | ${dtType(loc.type).name} | ${what} | Inspector ${S.settings.initials}` };
}
function dtPhotoLabel(p) {
  const t = p.dt; if (!t) return '';
  const test = t.t && dtTest(t.t), loc = dtLoc(t.loc);
  if (test) { const m = /^c(\d+)$/.exec(t.s || ''); return `DT · ${test.label} · ${m ? dtCycleLabel(test, +m[1] - 1) : dtStepName(test, t.s)}`; }
  if (t.pk && loc) { const pk = (DT.rec.picks[loc.id] || []).find(x => x.id === t.pk); return `DT · ${t.f}${pk ? ' · ' + (DT_SKIP[pk.d] || '') : ''}`; }
  return `DT · ${t.f || 'General'}`;
}
let dtLastShot = null;
function dtShoot(step, ctx2, library) {
  if (!S.project) return;
  if (storageBlocked()) return;
  const t = dtTagFor(step, ctx2);
  dtLastShot = { step, ctx2 };
  pendingCapture = { defectId: null, dt: t, library: !!library }; geoStart();
  const inp = $(library ? '#lib-input' : '#cam-input'); inp.value = ''; watchPicker(inp); inp.click();
}
// Called by onFilesChosen (app.js) once DT photos are stored.
function dtAfterPhotos(added, pc) {
  render(); document.dispatchEvent(new Event('dtphotos'));
  const n = added.length, where = pc.dt.tag.f + (pc.dt.tag.sf ? ' · ' + pc.dt.tag.sf : '');
  if (pc.library) { toast(`${n} photo${n > 1 ? 's' : ''} added: ${where}`); return; }
  const shot = dtLastShot;
  openSheet({
    title: 'Photo saved', modal: true,
    body: `<div class="preview-strip">${added.map(p => thumbHTML(p, { badge: '#' + p.seq })).join('')}</div><p class="note">Filed under <b>${esc(where)}</b> (destructive testing).</p>`,
    foot: `<button class="btn ghost" data-close>Done</button><button class="btn" id="dt-again">Take another</button>`,
    mount(el, close) { $('#dt-again', el).onclick = () => { close(); if (shot) dtShoot(shot.step, shot.ctx2); }; }
  });
}
async function dtRetag(p, step, ctx2) {
  if (p.removed) { alertSheet('Can’t move this photo', 'It has already been exported, checked and cleared from the phone, so its copy on the PC stays where it was exported. Move that copy on the PC.'); return false; }
  const t = dtTagFor(step, ctx2);
  p.dt = t.tag; p.component = t.comp; p.unit = t.unit;
  syncExport(p); await savePhotoMeta(p);
  return true;
}

/* ---------------- entering and leaving ---------------- */
async function dtEnter(view) {
  if (!DT.rec) return;
  DT.rec.state.on = true;
  if (view) Object.assign(DT.rec.state, view);
  await dtSave(); window.scrollTo(0, 0); render();
}
async function dtLeave() { if (!DT.rec) return; DT.rec.state.on = false; await dtSave(); window.scrollTo(0, 0); render(); }
async function dtGo(view) { Object.assign(DT.rec.state, view); await dtSave(); window.scrollTo(0, 0); render(); }

/* ---------------- screens ---------------- */
function dtRender(app) {
  document.documentElement.classList.add('dt-mode');
  const st = DT.rec.state, p = S.project;
  let loc = st.loc && dtLoc(st.loc), test = st.test && dtTest(st.test);
  if (st.view === 'test' && !test) st.view = loc ? 'loc' : 'list';
  if (st.view === 'loc' && !loc) st.view = 'list';
  if (st.view === 'test') loc = dtLoc(test.loc);
  const y = window.scrollY;
  let crumb = '', body = '';
  if (st.view === 'list') { crumb = `<div class="dt-title"><b>Water tests</b><span>${dtLocs().length} test location${dtLocs().length === 1 ? '' : 's'} · ${dtTests().length} tested</span></div>`; body = dtListHTML(); }
  else if (st.view === 'loc') { crumb = `<button class="dt-back" data-go="list">‹ All locations</button><div class="dt-title"><b>Unit ${esc(loc.unit)}</b><span>${esc(dtType(loc.type).name)}${loc.testId ? ' · ' + esc(loc.testId) : ''}</span></div>`; body = dtLocHTML(loc); }
  else { crumb = `<button class="dt-back" data-go="loc" data-loc="${esc(loc ? loc.id : '')}">‹ Unit ${esc(test.unit)} · ${esc(dtType(test.type).short)} selection</button><div class="dt-title"><b>${esc(test.label)}</b><span>Unit ${esc(test.unit)} · ${esc(dtType(test.type).name)}${test.orderNo ? ' · random pick #' + test.orderNo : ''}${test.done ? ' · complete' : ''}</span></div>`; body = dtTestHTML(test, loc); }
  const step = st.view === 'test' ? (st.step || 'gen') : null;
  app.innerHTML = `<div id="dt">
    <header class="tag dt-tag">${testBandHTML()}
      <div class="dt-band" role="note"><span>DESTRUCTIVE TESTING</span><span>not visual inspection</span></div>
      <div class="tag-top"><span class="proj">${esc(p.number)}${p.name ? ' · ' + esc(p.name) : ''} · ${esc(S.settings.initials)}</span>
        <button class="icon-btn" id="dt-menu" aria-label="Destructive testing menu">☰</button></div>
      <div class="dt-crumb">${crumb}</div>
    </header>
    <main id="dt-main">${body}</main>
    <nav class="bar dt-bar">
      ${step ? `<div class="bar-top"><span class="dt-step-now">Photos go to: <b>${esc(dtStepName(test, step))}</b></span><button class="lib-btn" id="dt-lib">＋ Library</button></div>` : ''}
      <button class="side" id="dt-vi">‹ Visual inspection</button>
      ${step ? `<button class="shutter" id="dt-shoot" aria-label="Take photo for ${esc(dtStepName(test, step))}"><span>Photo</span></button>` : '<span></span>'}
      <button class="side" id="dt-export">Export</button>
    </nav></div>`;
  window.scrollTo(0, y);
  const root = $('#dt');
  hydrateThumbs(root);
  $('#dt-vi').onclick = dtLeave;
  $('#dt-export').onclick = async () => { await dtSave(); openExport(); };
  $('#dt-menu').onclick = dtMenu;
  if (step) { $('#dt-shoot').onclick = () => dtShoot(step, { loc, test }); $('#dt-lib').onclick = () => dtShoot(step, { loc, test }, true); }
  root.addEventListener('click', e => dtClick(e, { loc, test }));
  root.addEventListener('input', e => dtInput(e, test));
  root.addEventListener('change', e => { if (e.target.closest('[data-rr]')) { dtSave(); render(); } });
}

function dtStatus(loc) {
  const w = dtWalk(loc), skips = w.picks.filter(p => p.d !== 'tested').length;
  const tests = dtTests().filter(t => t.loc === loc.id), open = tests.filter(t => !t.done).length;
  if (!w.picks.length && !tests.length) return { txt: loc.order.length ? `Not started · ${loc.order.length} in the random order` : 'Not started', cls: '' };
  return { txt: `${w.tested} of ${loc.want} tested${skips ? ` · ${skips} skipped` : ''}${open ? ` · ${open} in progress` : ''}`, cls: w.done && !open ? 'done' : 'go' };
}
function dtListHTML() {
  const locs = dtLocs();
  if (!locs.length) return `<div class="empty"><h2>No test locations yet</h2><p>Add a <b>DT Plan</b> sheet to the project’s setup Excel (the template has an example) and import it again, or add a location here.</p>
    <div class="stack" style="max-width:320px;margin:16px auto 0"><button class="btn" data-act="add-loc">+ Add test location</button><button class="btn ghost" data-act="demo">Try the demo project</button><button class="btn ghost" data-act="tpl">Get the Excel template</button></div></div>`;
  const units = [];
  for (const l of locs) { let u = units.find(x => x.unit === l.unit); if (!u) units.push(u = { unit: l.unit, locs: [] }); u.locs.push(l); }
  return units.map(u => `<section class="dt-card"><h3 class="dt-h">Unit ${esc(u.unit)}${dtUnitDesc(u.unit) ? ` <span class="sub">${esc(dtUnitDesc(u.unit))}</span>` : ''}</h3>
      <ul class="list">${u.locs.map(l => { const s = dtStatus(l); return `<li><button data-loc-open="${esc(l.id)}"><span>${esc(dtType(l.type).name)}${l.testId ? ` <span class="dt-id">${esc(l.testId)}</span>` : ''}${l.added ? ' <span class="added">Added on site</span>' : ''}${l.orphan ? ' <span class="added">No longer in the import file</span>' : ''}<span class="sub">${esc(s.txt)}</span></span><span class="meta ${s.cls === 'done' ? 'done' : ''}">${s.cls === 'done' ? '✓' : '›'}</span></button></li>`; }).join('')}</ul></section>`).join('')
    + `<div class="stack" style="margin-top:6px"><button class="btn ghost" data-act="add-loc">+ Add test location</button></div>`;
}
function dtPickRowHTML(loc, p, n) {
  const ph = dtPhotosWhere(t => t.pk === p.id).length;
  if (p.d === 'tested') { const t = dtTest(p.tid); return `<li><button data-test-open="${esc(p.tid || '')}"><span><b>#${n}</b> ${esc(dtOpeningLabel(loc, p.opening))}<span class="sub">${t && t.done ? 'Tested · complete' : 'Tested · in progress'}${p.manual ? ' · not from the random order' : ''}</span></span><span class="meta done">Open ›</span></button></li>`; }
  const needPh = p.d !== 'missing' && !ph;
  return `<li><button data-pick-open="${esc(p.id)}"><span><b>#${n}</b> ${esc(dtOpeningLabel(loc, p.opening))} · <span class="dt-skip">${esc(DT_SKIP[p.d])}</span><span class="sub">${p.note ? esc(p.note) : '<i>No reason written</i>'} · ${ph ? `📷 ${ph}` : needPh ? '<b class="dt-warn">no photo</b>' : 'no photo'}</span></span><span class="meta">Edit ›</span></button></li>`;
}
function dtLocHTML(loc) {
  const w = dtWalk(loc), item = dtItem(loc).toLowerCase();
  const rows = [];   // { html, later }: "later" ones (still to come) are shortened to the next few
  loc.order.forEach((op, i) => {
    const p = w.byI.get(i);
    if (p) { rows.push({ html: dtPickRowHTML(loc, p, i + 1) }); return; }
    if (i === w.next && !w.done) {
      rows.push({ html: `<li class="dt-cand"><div class="dt-cand-h"><b>#${i + 1}</b> Go to <b>${esc(dtOpeningLabel(loc, op))}</b></div>
        <div class="dt-cand-acts"><button class="btn" data-decide="tested" data-i="${i}">Test it</button>
        <button class="btn ghost" data-decide="access" data-i="${i}">Not accessible</button><button class="btn ghost" data-decide="testable" data-i="${i}">Not testable</button><button class="btn ghost" data-decide="missing" data-i="${i}">Doesn’t exist</button></div></li>` });
      return;
    }
    rows.push({ later: true, html: `<li class="dt-later"><span><b>#${i + 1}</b> ${esc(dtOpeningLabel(loc, op))}</span><span class="meta">${w.done ? 'Not needed' : 'Later'}</span></li>` });
  });
  const showAll = DT.showAll.has(loc.id);
  let laterShown = 0, hidden = 0;
  const shown = rows.filter(r => { if (!r.later) return true; if (showAll || laterShown < 3) { laterShown++; return true; } hidden++; return false; }).map(r => r.html);
  const manual = w.picks.filter(p => p.i == null);
  const tests = dtTests().filter(t => t.loc === loc.id);
  return `${loc.notes ? `<p class="note dt-locnote">${esc(loc.notes)}</p>` : ''}
    <section class="dt-card"><h3 class="dt-h">Random selection<span class="sub">${w.tested} of ${loc.want} ${item}${loc.want > 1 ? 's' : ''} tested${w.done ? ' · selection complete ✓' : ''}</span></h3>
    ${loc.order.length ? `<p class="note">Go to each ${esc(item)} in this order. If it can be tested, test it. If not, record why (with a photo) and go to the next one.</p>
      <ul class="list dt-walk">${shown.join('')}</ul>
      ${hidden ? `<button class="chip" data-act="show-all">Show the other ${hidden} in the order</button>` : showAll && rows.filter(r => r.later).length > 3 ? `<button class="chip" data-act="show-less">Show fewer</button>` : ''}
      ${w.done && w.next >= 0 ? `<p class="note" style="margin-top:10px">Enough ${esc(item)}s are tested. To test more, <button class="linkish" data-act="more">go on to #${w.next + 1} (${esc(dtOpeningLabel(loc, loc.order[w.next]))})</button>.</p>` : ''}
      ${!w.done && w.next < 0 ? `<p class="dt-warn">Every ${esc(item)} in the random order has been tried and only ${w.tested} of ${loc.want} could be tested. Note it, or test one that isn’t on the list (below).</p>` : ''}`
    : `<p class="note">No random order for this location${loc.type === 'door' ? ' (usually there’s only the one door)' : ''}. Test the ${esc(item)} below.</p>`}
    ${manual.length ? `<div class="list-h">${loc.order.length ? 'Not from the random order' : 'Tested'}</div><ul class="list dt-walk">${manual.map(p => dtPickRowHTML(loc, p, '–')).join('')}</ul>` : ''}
    <div class="d-actions"><button class="chip" data-act="manual">${loc.order.length ? 'Test one not on the list…' : `+ Test ${loc.type === 'door' ? 'the door' : 'an ' + esc(item)}`}</button><button class="chip" data-act="loc-photo">📷 General photo${(n => n ? ' · ' + n : '')(dtPhotosWhere(t => t.loc === loc.id && !t.t && !t.pk).length)}</button></div>
    ${dtThumbsHTML(dtPhotosWhere(t => t.loc === loc.id && !t.t && !t.pk))}
    </section>
    ${tests.length ? `<section class="dt-card"><h3 class="dt-h">Tests here</h3><ul class="list">${tests.map(t => `<li><button data-test-open="${esc(t.id)}"><span>${esc(t.label)}<span class="sub">${t.done ? 'Complete' : 'In progress'} · ${esc(fmtTime(t.at))} · ${esc(t.by)}</span></span><span class="meta ${t.done ? 'done' : ''}">${t.done ? '✓' : '›'}</span></button></li>`).join('')}</ul></section>` : ''}`;
}
function dtThumbsHTML(ps) { return ps.length ? `<div class="thumbs">${ps.map(p => thumbHTML(p, { badge: '#' + p.seq })).join('')}</div>` : ''; }
const dtSeg = (path, cur, opts, cls = '') => `<div class="dt-seg ${cls}" role="group">${opts.map(([v, l]) => `<button data-set="${esc(path)}" data-v="${esc(v)}" aria-pressed="${String(cur ?? '') === v}">${l}</button>`).join('')}</div>`;
const dtField = (path, label, val, { hint = '', num = false, rr = false, ph = '' } = {}) => `<div class="field"><label>${label}</label><input data-f="${esc(path)}" value="${esc(val ?? '')}" ${num ? 'inputmode="decimal"' : ''} ${rr ? 'data-rr="1"' : ''} placeholder="${esc(ph)}" autocomplete="off">${hint ? `<span class="hint">${hint}</span>` : ''}</div>`;
const dtNotes = (path, val, ph) => `<textarea class="notes" data-f="${esc(path)}" placeholder="${esc(ph)}">${esc(val || '')}</textarea>`;
function dtSecHead(test, step, title, sub) {
  const n = dtPhotosWhere(t => t.t === test.id && t.s === step).length;
  const cur = (DT.rec.state.step || 'gen') === step;
  return `<div class="dt-sec-h"><h3>${title}${sub ? `<span class="sub">${sub}</span>` : ''}</h3><button class="chip${n ? ' has' : ''}${cur ? ' cur' : ''}" data-shoot="${step}">📷${n ? ' ' + n : ''}</button></div>`;
}
function dtSecPhotos(test, step) { return dtThumbsHTML(dtPhotosWhere(t => t.t === test.id && t.s === step)); }
function dtViComp(test, loc) {
  const p = S.project, want = (loc && loc.viComp) || '';
  if (want) { const c = p.components.find(x => x.toLowerCase() === want.toLowerCase()); if (c) return c; }
  return p.components.find(c => dtType(test.type).vi.test(c)) || '';
}
function dtTestHTML(test, loc) {
  const T = dtType(test.type), s = dtSet();
  const comp = dtViComp(test, loc), conds = comp ? defectsFor(comp) : [];
  const pre = test.pre || {};
  const preDone = conds.filter(d => pre[d.id] && (pre[d.id].v || String(pre[d.id].ans || '').trim())).length;
  const condHTML = d => {
    const o = pre[d.id] || {}, a = answerOf(d);
    let ctl;
    if (a === 'result') ctl = `<div class="results">${RESULTS.map(r => `<button class="res" data-r="${r}" data-set="pre.${esc(d.id)}.v" data-v="${r}" aria-pressed="${o.v === r}">${r}</button>`).join('')}</div>`;
    else if (a === 'choice') ctl = `<div class="choices">${[...d.choices, 'NA', 'NR'].map(c => `<button class="res ch" data-set="pre.${esc(d.id)}.ans" data-v="${esc(c)}" aria-pressed="${o.ans === c}">${esc(c)}</button>`).join('')}</div>`;
    else ctl = `<input class="ans-in" data-f="pre.${esc(d.id)}.ans" value="${esc(o.ans || '')}" placeholder="${a === 'number' ? 'Number' + (d.units ? ' (' + esc(d.units) + ')' : '') : 'Type the answer'}" ${a === 'number' ? 'inputmode="decimal"' : ''} autocomplete="off">`;
    const dv = o.v || (String(o.ans || '').trim() ? 'ans' : '');
    return `<div class="defect dt-pre" data-v="${dv}"><h4 class="d-title">${d.code ? `<span class="code">${esc(d.code)}</span>` : ''}${esc(d.label)}</h4>${ctl}</div>`;
  };
  const sill = test.sill || {};
  const cyc = (c, i) => {
    const first = i === 0, last = i === test.cycles.length - 1, step = 'c' + (i + 1);
    const nph = dtPhotosWhere(t => t.t === test.id && t.s === step).length;
    const dpChips = [['0', '0 (static)'], ...(s.dp !== '' ? [[String(s.dp), `${esc(s.dp)} DP`]] : []), ...(s.hist !== '' && s.hist !== s.dp ? [[String(s.hist), `${esc(s.hist)} historic`]] : [])];
    return `<div class="dt-cycle${c.leak === 'Y' ? ' leak' : c.leak === 'N' ? ' dry' : ''}">
      ${dtSecHead(test, step, esc(dtCycleLabel(test, i)), '')}
      ${T.chamber ? (first ? `<p class="note dt-fixed">Chamber pressure: <b>0 psf</b> (the first cycle is always static)</p>`
        : `<div class="field"><label>Chamber pressure difference (psf)</label>${dtSeg(`cycles.${i}.dp`, c.dp, dpChips.filter(x => x[0] !== '0'))}<input data-f="cycles.${i}.dp" data-rr="1" value="${esc(c.dp ?? '')}" inputmode="decimal" placeholder="Or type it, e.g. 4.1" autocomplete="off" style="margin-top:6px"></div>`)
        : `<div class="field"><label>Method</label>${dtSeg(`cycles.${i}.method`, c.method, [['Spray rack', 'Spray rack'], ['Nozzle', 'Nozzle (AAMA 501.2)']])}</div>`}
      <div class="dt-2">${dtField(`cycles.${i}.rack`, test.type === 'door' && c.method === 'Nozzle' ? 'Nozzle pressure (psi)' : 'Spray rack pressure (psi)', c.rack, { num: true })}${dtField(`cycles.${i}.min`, 'Duration (min)', c.min, { num: true })}</div>
      <div class="field"><label>Leak?</label>${dtSeg(`cycles.${i}.leak`, c.leak, [['N', 'No leak'], ['Y', 'Leak']], 'yn leak')}</div>
      ${c.leak === 'Y' ? `<div class="field"><label>Leak related to</label>${dtSeg(`cycles.${i}.src`, c.src, DT_SRC.map(x => [x, x]))}</div>
        ${dtField(`cycles.${i}.where`, 'Where is it leaking?', c.where, { ph: 'e.g. interior sill, left corner; through frame joint' })}` : ''}
      ${dtNotes(`cycles.${i}.notes`, c.notes, 'Notes for this ' + (test.type === 'door' ? 'test' : 'cycle'))}
      ${dtSecPhotos(test, step)}
      ${!first && last && !nph ? `<button class="chip dt-del" data-act="del-cycle">Remove this ${test.type === 'door' ? 'test' : 'cycle'}</button>` : ''}
    </div>`;
  };
  return `
    <section class="dt-card dt-sec">${dtSecHead(test, 'pre', 'Pre-test visual inspection', comp ? `Same conditions as the VI ${esc(comp)} form · ${preDone} of ${conds.length} recorded · kept with this test, not in the VI results` : 'No matching VI component in the Defects sheet: use notes and photos')}
      ${conds.map(condHTML).join('')}
      ${dtNotes('preNotes', test.preNotes, 'Pre-test notes (condition of the opening and surrounds before testing)')}
      ${dtSecPhotos(test, 'pre')}</section>
    ${T.chamber ? `<section class="dt-card dt-sec">${dtSecHead(test, 'sill', 'Sill track test', 'Usually done first, on its own')}
      <div class="field"><label>Sill track test done?</label>${dtSeg('sill.done', sill.done, [['Y', 'Yes'], ['N', 'No']], 'yn')}</div>
      ${sill.done === 'Y' ? `<div class="dt-2">${dtField('sill.head', 'Water head (in.)', sill.head, { num: true, hint: 'Filled up to' })}${dtField('sill.min', 'Duration (min)', sill.min, { num: true, hint: 'Usually about 15' })}</div>
        <div class="field"><label>Result</label>${dtSeg('sill.result', sill.result, [['No leak', 'No leak'], ['Leak', 'Leak']], 'yn')}</div>
        ${sill.result === 'Leak' ? dtField('sill.where', 'Where is it leaking?', sill.where, { ph: 'e.g. sill corners, weep, interior finish' }) : ''}` : ''}
      ${dtNotes('sill.notes', sill.notes, 'Sill track notes')}
      ${dtSecPhotos(test, 'sill')}</section>` : ''}
    <section class="dt-card dt-sec"><div class="dt-sec-h"><h3>${test.type === 'door' ? 'Water test' : 'Spray rack cycles'}<span class="sub">${test.type === 'door' ? 'No chamber: spray rack or nozzle, usually 15 minutes' : 'Cycle 1 at 0 psf, then add cycles at the pressures you run'}</span></h3></div>
      ${test.cycles.map(cyc).join('')}
      <button class="btn ghost" data-act="add-cycle" style="width:100%">+ Add ${test.type === 'door' ? 'another test' : 'cycle ' + (test.cycles.length + 1)}</button></section>
    ${T.sillPan ? `<section class="dt-card dt-sec"><div class="dt-sec-h"><h3>Sill pan<span class="sub">1 = defective: no sill pan seen · 0 = sill pan seen</span></h3></div>
      <div class="results">${RESULTS.map(r => `<button class="res" data-r="${r}" data-set="sillPan" data-v="${r}" aria-pressed="${test.sillPan === r}">${r}</button>`).join('')}</div></section>` : ''}
    <section class="dt-card dt-sec">${dtSecHead(test, 'gen', 'General notes & photos', 'Overview, set-up, anything unexpected')}
      ${dtNotes('notes', test.notes, 'What you found, set-up, anything unexpected')}
      ${dtSecPhotos(test, 'gen')}</section>
    <div class="stack" style="margin:8px 0 20px">${test.done ? `<p class="note" style="text-align:center">Marked complete ${esc(fmtTime(test.done))}.</p><button class="btn ghost" data-act="reopen">Reopen this test</button>` : `<button class="btn" data-act="complete">Test complete</button>`}
      <button class="btn ghost dt-del" data-act="del-test">Delete this test…</button></div>`;
}

/* ---------------- editing ---------------- */
function dtSetPath(obj, path, v) {
  const ks = path.split('.'); let o = obj;
  for (let i = 0; i < ks.length - 1; i++) { const k = ks[i]; if (o[k] == null || typeof o[k] !== 'object') o[k] = {}; o = o[k]; }
  o[ks[ks.length - 1]] = v;
}
function dtGetPath(obj, path) { return path.split('.').reduce((o, k) => o == null ? undefined : o[k], obj); }
function dtInput(e, test) {
  const f = e.target.closest('[data-f]'); if (!f || !test) return;
  dtSetPath(test, f.dataset.f, f.value); test.updatedAt = Date.now(); dtSaveSoon();
}
function dtNewCycle(test, i) {
  const s = dtSet();
  return { dp: i === 0 && test.type !== 'door' ? '0' : '', rack: s.rack, min: s.cycMin, leak: '', src: '', where: '', notes: '', method: test.type === 'door' ? 'Spray rack' : '' };
}
function dtNewTest(loc, opening, i, manual) {
  const s = dtSet(), id = uid();
  let label = dtOpeningLabel(loc, opening);
  const same = dtTests().filter(t => t.unit === loc.unit && (t.label === label || t.label.startsWith(label + ' (')));
  if (same.length) label += ` (${same.length + 1})`;
  const t = { id, loc: loc.id, unit: loc.unit, type: loc.type, opening: String(opening ?? ''), label, orderNo: i != null ? i + 1 : null, manual: !!manual,
    at: Date.now(), by: S.settings.initials, pre: {}, preNotes: '', sill: { done: '', head: s.head, min: s.sillMin, result: '', where: '', notes: '' },
    cycles: [], sillPan: '', notes: '', done: 0 };
  t.cycles.push(dtNewCycle(t, 0));
  DT.rec.tests[id] = t;
  return t;
}
async function dtDecide(loc, i, d, opening, manual) {
  const pick = { id: uid(), i: manual ? null : i, opening: String(opening ?? ''), d, note: '', at: Date.now(), by: S.settings.initials };
  if (manual && loc.order.length) pick.manual = true;
  if (d === 'tested') { const t = dtNewTest(loc, opening, manual ? null : i, !!pick.manual); pick.tid = t.id; dtPicks(loc).push(pick); DT.rec.state.step = 'pre'; await dtGo({ view: 'test', test: t.id, loc: loc.id }); return; }
  dtPicks(loc).push(pick); await dtSave(); render();
  dtPickSheet(loc, pick, true);
}
function dtPickSheet(loc, pick, fresh) {
  const photos = () => dtPhotosWhere(t => t.pk === pick.id);
  const draw = el => {
    const ps = photos();
    $('#pk-ph', el).innerHTML = ps.length ? dtThumbsHTML(ps) : `<p class="note">${pick.d === 'missing' ? 'A photo is optional here.' : '<b class="dt-warn">Take a photo showing why.</b>'}</p>`;
    hydrateThumbs(el);
  };
  let onPh = null;
  openSheet({
    title: `${dtOpeningLabel(loc, pick.opening)}: not tested`,
    body: `<div class="field"><label>Why not?</label>${dtSeg('d', pick.d, Object.entries(DT_SKIP))}</div>
      <div class="field"><label for="pk-note">Reason / notes</label><textarea id="pk-note" class="notes" style="margin-top:0" placeholder="${pick.d === 'missing' ? `e.g. unit only has ${Math.max(0, (parseInt(pick.opening, 10) || 1) - 1)} ${esc(dtItem(loc).toLowerCase())}s` : 'e.g. furniture blocking, occupant refused, fixed glazing behind security bars'}">${esc(pick.note)}</textarea></div>
      <div class="d-actions"><button class="chip" id="pk-cam">📷 Photo</button><button class="chip" id="pk-lib">＋ Library</button></div>
      <div id="pk-ph"></div>
      <p class="note" style="margin-top:12px">Recorded ${esc(fmtTime(pick.at))} by ${esc(pick.by)}. ${fresh ? 'The next opening in the order is ready on the screen behind.' : ''}</p>`,
    foot: `<button class="btn ghost dt-del" id="pk-undo">Undo</button><button class="btn" data-close>Save</button>`,
    mount(el, close) {
      draw(el);
      const save = () => { pick.note = $('#pk-note', el).value; dtSaveSoon(); };
      $('#pk-note', el).addEventListener('input', save);
      el.addEventListener('click', e => {
        const b = e.target.closest('[data-set="d"]');
        if (b) { pick.d = b.dataset.v; el.querySelectorAll('[data-set="d"]').forEach(x => x.setAttribute('aria-pressed', x.dataset.v === pick.d)); dtSaveSoon(); draw(el); return; }
        const th = e.target.closest('[data-photo]'); if (th) { const ids = photos().map(p => p.id); previewPhotos(ids, ids.indexOf(th.dataset.photo)); }
      });
      $('#pk-cam', el).onclick = () => { save(); dtShoot('skip', { loc, pick }); };
      $('#pk-lib', el).onclick = () => { save(); dtShoot('skip', { loc, pick }, true); };
      $('#pk-undo', el).onclick = async () => {
        if (photos().length) { alertSheet('Can’t undo', 'This decision has photos, and photos are never deleted. Change the reason instead, or explain in the notes.'); return; }
        if (!await confirmSheet('Undo this decision?', `${dtOpeningLabel(loc, pick.opening)} goes back to not decided.`, 'Undo')) return;
        DT.rec.picks[loc.id] = dtPicks(loc).filter(x => x !== pick); close(); await dtSave(); render();
      };
      onPh = () => draw(el); document.addEventListener('dtphotos', onPh);
    },
    onClose() { if (onPh) document.removeEventListener('dtphotos', onPh); pick.note = pick.note || ''; dtSave(); render(); }
  });
}
function dtManualSheet(loc) {
  const item = dtItem(loc);
  openSheet({
    title: loc.order.length ? `Test a ${item.toLowerCase()} not on the list` : `Test ${loc.type === 'door' ? 'the door' : 'a ' + item.toLowerCase()}`,
    body: `<div class="field"><label for="mn-op">${esc(item)} number or name</label><input id="mn-op" autocomplete="off" placeholder="${loc.type === 'door' ? 'Leave blank for the only door' : 'e.g. 7'}"></div>
      ${loc.order.length ? '<p class="note">It’s recorded as not coming from the random order.</p>' : ''}`,
    foot: `<button class="btn ghost" data-close>Cancel</button><button class="btn" id="mn-go">Start test</button>`,
    mount(el, close) {
      const go = () => { const v = $('#mn-op', el).value.trim(); if (!v && loc.type !== 'door') { toast(`Enter the ${item.toLowerCase()} number`); return; } close(); dtDecide(loc, null, 'tested', v, true); };
      $('#mn-go', el).onclick = go; $('#mn-op', el).onkeydown = e => { if (e.key === 'Enter') go(); };
      setTimeout(() => $('#mn-op', el).focus(), 300);
    }
  });
}
function dtAddLocSheet() {
  const units = unitsInOrder('unit').map(u => u.label);
  let type = 'window';
  openSheet({
    title: 'Add test location',
    body: `<div class="field"><label for="al-unit">Unit</label><input id="al-unit" list="al-units" autocomplete="off" placeholder="Unit"><datalist id="al-units">${units.map(u => `<option value="${esc(u)}">`).join('')}</datalist></div>
      <div class="field"><label>Test</label>${dtSeg('type', type, Object.entries(DT_TYPES).map(([k, v]) => [k, esc(v.name.replace(' water test', ''))]))}</div>
      <div class="field"><label for="al-order">Random order (optional)</label><input id="al-order" autocomplete="off" placeholder="e.g. 15, 23, 4, 9"><span class="hint">The opening numbers in the order to try them, separated by commas. Leave blank to pick openings yourself.</span></div>
      <div class="field"><label for="al-id">Test ID (optional)</label><input id="al-id" autocomplete="off" placeholder="e.g. WT-12"></div>`,
    foot: `<button class="btn ghost" data-close>Cancel</button><button class="btn" id="al-go">Add</button>`,
    mount(el, close) {
      el.addEventListener('click', e => { const b = e.target.closest('[data-set="type"]'); if (b) { type = b.dataset.v; el.querySelectorAll('[data-set="type"]').forEach(x => x.setAttribute('aria-pressed', x.dataset.v === type)); } });
      $('#al-go', el).onclick = async () => {
        const unit = $('#al-unit', el).value.trim(); if (!unit) { toast('Enter the unit'); return; }
        const testId = $('#al-id', el).value.trim();
        const order = []; for (const x of $('#al-order', el).value.split(/[,;\s]+/)) { const v = x.trim(); if (v !== '' && !order.includes(v)) order.push(v); }
        let id = 'L' + shortHash(unit + '|' + type + '|' + testId + '|' + Date.now());
        const loc = { id, testId, unit, type, item: '', want: 1, order, viComp: '', notes: '', added: true };
        DT.rec.extra.push(loc); close(); await dtGo({ view: 'loc', loc: id });
      };
      setTimeout(() => $('#al-unit', el).focus(), 300);
    }
  });
}
function dtSettingsSheet() {
  const s = dtSet();
  openSheet({
    title: 'Test pressures & defaults',
    body: `${Object.keys(DT_DEF).map(k => `<div class="field"><label for="ds-${k}">${esc(DT_SET_LABEL[k])}</label><input id="ds-${k}" data-k="${k}" inputmode="decimal" value="${esc(s[k] || '')}" autocomplete="off"></div>`).join('')}
      <p class="note">These come from the <b>DT Settings</b> sheet of the setup Excel. Changes here are saved on this phone and used for new tests and cycles. The pressures appear as quick buttons on each cycle.</p>`,
    foot: `<button class="btn ghost" data-close>Cancel</button><button class="btn" id="ds-go">Save</button>`,
    mount(el, close) {
      $('#ds-go', el).onclick = async () => { el.querySelectorAll('[data-k]').forEach(i => { DT.rec.setup.settings[i.dataset.k] = i.value.trim(); }); close(); await dtSave(); render(); };
    }
  });
}
function dtPhotoSheet(p, ctx2) {
  const { loc, test } = ctx2;
  const steps = test ? ['pre', ...(dtType(test.type).chamber ? ['sill'] : []), ...test.cycles.map((c, i) => 'c' + (i + 1)), 'gen'] : [];
  const sameIds = dtPhotosWhere(t => t.t === (p.dt.t || undefined) && t.s === p.dt.s && t.pk === p.dt.pk && t.loc === p.dt.loc).map(x => x.id);
  openSheet({
    title: p.name,
    body: `<div class="preview-strip">${thumbHTML(p, { badge: '#' + p.seq, zoom: true })}</div>
      <p class="note">${esc(dtPhotoLabel(p))} · ${esc(fmtTime(p.takenAt))} · ${esc(p.initials)}</p>
      <button class="btn ghost" id="ph-view" style="width:100%;margin-top:8px">View full screen</button>
      ${test ? `<div class="section-h">Move to another step of this test</div><ul class="list">${steps.filter(s => s !== p.dt.s).map(s => `<li><button data-mv="${s}"><span>${esc(s.startsWith('c') ? dtCycleLabel(test, +s.slice(1) - 1) : dtStepName(test, s))}</span><span class="meta">›</span></button></li>`).join('')}</ul>` : ''}`,
    foot: `<button class="btn" data-close>Done</button>`,
    mount(el, close) {
      $('#ph-view', el).onclick = () => previewPhotos(sameIds, Math.max(0, sameIds.indexOf(p.id)));
      el.addEventListener('click', async e => {
        if (e.target.closest('.preview-strip [data-photo]')) { previewPhotos(sameIds, Math.max(0, sameIds.indexOf(p.id))); return; }
        const b = e.target.closest('[data-mv]'); if (!b) return;
        if (await dtRetag(p, b.dataset.mv, { loc, test })) { close(); toast('Moved to ' + dtStepName(test, b.dataset.mv)); render(); }
      });
    }
  });
}
function dtMenu() {
  openSheet({
    title: 'Destructive testing',
    body: `<ul class="list">
      <li><button id="dm-vi"><span>Back to visual inspection<span class="sub">The VI forms. Nothing recorded here goes into the VI results.</span></span><span class="meta">›</span></button></li>
      <li><button id="dm-list"><span>All test locations<span class="sub">${dtLocs().length} location${dtLocs().length === 1 ? '' : 's'} · ${dtTests().length} test${dtTests().length === 1 ? '' : 's'}</span></span><span class="meta">›</span></button></li>
      <li><button id="dm-add"><span>Add a test location<span class="sub">A unit and test that aren’t in the DT Plan sheet</span></span><span class="meta">›</span></button></li>
      <li><button id="dm-set"><span>Test pressures &amp; defaults<span class="sub">${esc(['dp', 'hist'].filter(k => dtSet()[k] !== '').map(k => DT_SET_LABEL[k].replace(/ \(psf\)/, '') + ' ' + dtSet()[k] + ' psf').join(' · ') || 'Not set')}</span></span><span class="meta">›</span></button></li>
      <li><button id="dm-export"><span>Export spreadsheets &amp; photos<span class="sub">The DT spreadsheet goes in the same export as the VI one</span></span><span class="meta">›</span></button></li>
      <li><button id="dm-demo"><span>Try the demo project<span class="sub">A made-up project with a DT plan and one finished window test to look at. Your projects aren’t touched.</span></span><span class="meta">›</span></button></li>
      <li><button id="dm-main"><span>Main menu<span class="sub">Projects, settings, storage</span></span><span class="meta">›</span></button></li>
    </ul>`,
    mount(el, close) {
      $('#dm-vi', el).onclick = () => { close(); dtLeave(); };
      $('#dm-list', el).onclick = () => { close(); dtGo({ view: 'list' }); };
      $('#dm-add', el).onclick = () => { close(); dtAddLocSheet(); };
      $('#dm-set', el).onclick = () => { close(); dtSettingsSheet(); };
      $('#dm-export', el).onclick = async () => { close(); await dtSave(); openExport(); };
      $('#dm-main', el).onclick = () => { close(); openMenu(); };
      $('#dm-demo', el).onclick = () => { close(); loadDemo({ dt: true }); };
    }
  });
}
async function dtClick(e, { loc, test }) {
  const t = e.target;
  const go = t.closest('[data-go]'); if (go) { dtGo(go.dataset.go === 'loc' ? { view: 'loc', loc: go.dataset.loc } : { view: 'list' }); return; }
  const lo = t.closest('[data-loc-open]'); if (lo) { dtGo({ view: 'loc', loc: lo.dataset.locOpen }); return; }
  const to = t.closest('[data-test-open]'); if (to) { const x = dtTest(to.dataset.testOpen); if (x) { DT.rec.state.step = DT.rec.state.test === x.id ? DT.rec.state.step : 'pre'; dtGo({ view: 'test', test: x.id, loc: x.loc }); } return; }
  const po = t.closest('[data-pick-open]'); if (po && loc) { const pk = dtPicks(loc).find(x => x.id === po.dataset.pickOpen); if (pk) dtPickSheet(loc, pk, false); return; }
  const dc = t.closest('[data-decide]'); if (dc && loc) { const i = +dc.dataset.i; if (dtWalk(loc).byI.has(i)) return; dtDecide(loc, i, dc.dataset.decide, loc.order[i]); return; }
  const ph = t.closest('[data-photo]'); if (ph) { const p = photoById(ph.dataset.photo); if (p && p.dt) { if (t.closest('[data-zoom]')) { previewPhotos([p.id]); return; } dtPhotoSheet(p, { loc: dtLoc(p.dt.loc) || loc, test: p.dt.t ? dtTest(p.dt.t) : null }); } return; }
  const sh = t.closest('[data-shoot]'); if (sh && test) { DT.rec.state.step = sh.dataset.shoot; dtSaveSoon(); dtShoot(sh.dataset.shoot, { loc, test }); setTimeout(render, 600); return; }
  const set = t.closest('[data-set]');
  if (set && test) {
    const path = set.dataset.set, v = set.dataset.v;
    dtSetPath(test, path, dtGetPath(test, path) === v ? '' : v);   // tap the chosen one again to clear it
    const m = /^cycles\.(\d+)\./.exec(path); if (m) DT.rec.state.step = 'c' + (+m[1] + 1);
    else if (/^sill\./.test(path)) DT.rec.state.step = 'sill';
    else if (/^pre\./.test(path)) DT.rec.state.step = 'pre';
    test.updatedAt = Date.now(); await dtSave(); render(); return;
  }
  const act = t.closest('[data-act]'); if (!act) return;
  const a = act.dataset.act;
  if (a === 'add-loc') dtAddLocSheet();
  else if (a === 'tpl') downloadTemplate();
  else if (a === 'demo') loadDemo({ dt: true });
  else if (a === 'show-all') { DT.showAll.add(loc.id); render(); }
  else if (a === 'show-less') { DT.showAll.delete(loc.id); render(); }
  else if (a === 'manual') dtManualSheet(loc);
  else if (a === 'more') { const w = dtWalk(loc); if (w.next >= 0) dtDecide(loc, w.next, 'tested', loc.order[w.next]); }
  else if (a === 'loc-photo') dtShoot('gen', { loc });
  else if (a === 'add-cycle') { test.cycles.push(dtNewCycle(test, test.cycles.length)); DT.rec.state.step = 'c' + test.cycles.length; await dtSave(); render(); setTimeout(() => { const all = document.querySelectorAll('.dt-cycle'); const l = all[all.length - 1]; if (l) l.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 50); }
  else if (a === 'del-cycle') { if (await confirmSheet('Remove this cycle?', `${dtCycleLabel(test, test.cycles.length - 1)} and what’s typed in it are removed.`, 'Remove', true)) { test.cycles.pop(); DT.rec.state.step = 'c' + test.cycles.length; await dtSave(); render(); } }
  else if (a === 'complete') {
    const miss = [];
    const T = dtType(test.type);
    if (T.chamber && !test.sill.done) miss.push('whether the sill track test was done');
    test.cycles.forEach((c, i) => { if (!c.leak) miss.push(`the result of ${dtCycleLabel(test, i)}`); });
    if (T.sillPan && !test.sillPan) miss.push('the sill pan');
    if (!dtPhotosWhere(x => x.t === test.id).length) miss.push('any photos');
    if (miss.length && !await confirmSheet('Mark complete anyway?', 'Not recorded yet:\n• ' + miss.join('\n• '), 'Mark complete')) return;
    test.done = Date.now(); await dtSave(); toast('Test marked complete'); dtGo({ view: 'loc', loc: test.loc });
  }
  else if (a === 'reopen') { test.done = 0; await dtSave(); render(); }
  else if (a === 'del-test') {
    if (dtPhotosWhere(x => x.t === test.id).length) { alertSheet('Can’t delete this test', 'It has photos, and photos are never deleted. If it was started on the wrong opening, write that in the general notes.'); return; }
    if (!await confirmSheet('Delete this test?', `${test.label} and everything typed in it are removed, and the opening goes back to not decided in the random order.`, 'Delete test', true)) return;
    delete DT.rec.tests[test.id];
    for (const k of Object.keys(DT.rec.picks)) DT.rec.picks[k] = DT.rec.picks[k].filter(p => p.tid !== test.id);
    await dtSave(); dtGo({ view: 'loc', loc: test.loc });
  }
}

/* ---------------- export: the DT spreadsheet ---------------- */
function dtExportName() { return `${safeName(S.project.number)} ${isoDay(Date.now())} ${safeName(S.settings.initials || 'XX')} DT Water Tests.xlsx`; }
function dtExportSummary() {
  if (!dtHas()) return '';
  const ts = dtTests(), ph = S.photos.filter(p => p.dt).length;
  return `<p class="note dt-xnote"><b>Destructive testing:</b> ${ts.length} test${ts.length === 1 ? '' : 's'} (${ts.filter(t => t.done).length} complete) · ${ph} DT photo${ph === 1 ? '' : 's'}. With a spreadsheet export, its own spreadsheet (<b>… DT Water Tests.xlsx</b>) goes beside the VI one; DT photos go in <b>Photos / DT / Unit / Opening</b>.</p>`;
}
async function dtWorkbookBlob() {
  await dtSave();
  const p = S.project, now = Date.now(), by = S.settings.initials || '';
  const wb = XLSX.utils.book_new();
  const link = ph => hyperlink(ph.name, photoPath(ph));
  const addr = u => dtUnitDesc(u);
  const tests = dtTests();
  const leakTxt = v => v === 'Y' ? 'Leak' : v === 'N' ? 'No leak' : '';
  const sheet = (rows, cols, name) => { const ws = XLSX.utils.aoa_to_sheet(capCells(rows), { cellDates: true, dateNF: 'yyyy-mm-dd hh:mm' }); ws['!cols'] = cols.map(w => ({ wch: w })); ws['!autofilter'] = { ref: `A1:${colName(rows[0].length - 1)}${Math.max(rows.length, 2)}` }; XLSX.utils.book_append_sheet(wb, ws, name); };
  const n = v => { const x = dtNum(v); return x == null ? (v || '') : x; };
  const folder = t => `Photos/DT/${folderName(t.unit)}/${folderName(t.label)}`;
  // Water Tests: one row per test
  const wt = [['Unit', 'Address', 'Test type', 'Opening', 'Test location ID', 'Random pick #', 'Inspector', 'Started', 'Completed', 'Pre-test VI', 'Sill track test done', 'Sill head (in.)', 'Sill duration (min)', 'Sill result', 'Sill leak location', 'Cycles run', 'Highest psf with no leak', 'First leak at (psf)', 'Leak related to', 'Leak locations', 'Sill pan', 'Notes', 'Photos', 'Photo folder']];
  for (const t of tests) {
    const loc = dtLoc(t.loc) || {}, comp = dtViComp(t, loc), conds = comp ? defectsFor(comp) : [];
    const pre = conds.map(d => { const o = (t.pre || {})[d.id] || {}; const v = o.v || o.ans || ''; return v ? `${d.code || d.label}: ${v}` : ''; }).filter(Boolean).join('; ');
    const done = t.cycles.filter(c => c.leak);
    const dry = done.filter(c => c.leak === 'N').map(c => dtNum(c.dp)).filter(x => x != null);
    const wet = done.filter(c => c.leak === 'Y');
    const T = dtType(t.type);
    wt.push([t.unit, addr(t.unit), T.name, t.label, loc.testId || '', t.orderNo || (t.manual ? 'not on list' : ''), t.by, new Date(t.at), t.done ? new Date(t.done) : '', pre,
      T.chamber ? ({ Y: 'Yes', N: 'No' }[t.sill.done] || '') : 'n/a', T.chamber && t.sill.done === 'Y' ? n(t.sill.head) : '', T.chamber && t.sill.done === 'Y' ? n(t.sill.min) : '', T.chamber && t.sill.done === 'Y' ? t.sill.result : '', T.chamber && t.sill.result === 'Leak' ? t.sill.where : '',
      t.cycles.length, T.chamber && dry.length ? Math.max(...dry) : '', T.chamber && wet.length ? (wet.map(c => dtNum(c.dp)).find(x => x != null) ?? '') : (wet.length ? 'Leak' : ''), [...new Set(wet.map(c => c.src).filter(Boolean))].join(', '),
      wet.map(c => c.where).filter(Boolean).join('; '), T.sillPan ? t.sillPan : 'n/a', [t.preNotes, t.sill.notes, t.notes].filter(x => x && x.trim()).join('\n'), dtPhotosWhere(x => x.t === t.id).length, { t: 's', v: folder(t), l: { Target: linkTarget(folder(t) + '/'), Tooltip: 'Open folder' } }]);
  }
  sheet(wt, [10, 24, 26, 14, 12, 9, 9, 17, 17, 40, 10, 9, 9, 10, 26, 7, 11, 11, 16, 30, 8, 40, 7, 34], 'Water Tests');
  // Spray Cycles: one row per cycle, with photo links
  const cyc = [], maxPh = Math.max(1, ...tests.flatMap(t => t.cycles.map((c, i) => dtPhotosWhere(x => x.t === t.id && x.s === 'c' + (i + 1)).length)));
  cyc.push(['Unit', 'Opening', 'Test type', 'Cycle', 'Method', 'Chamber pressure (psf)', 'Pressure', 'Rack / nozzle pressure (psi)', 'Duration (min)', 'Result', 'Leak related to', 'Leak location', 'Notes', 'Photos', ...Array.from({ length: maxPh }, (_, k) => 'Photo ' + (k + 1))]);
  for (const t of tests) t.cycles.forEach((c, i) => {
    const ps = dtPhotosWhere(x => x.t === t.id && x.s === 'c' + (i + 1));
    cyc.push([t.unit, t.label, dtType(t.type).name, i + 1, t.type === 'door' ? (c.method || '') : 'Spray rack', t.type === 'door' ? 'n/a' : n(c.dp), t.type === 'door' ? '' : dtDpKind(c.dp), n(c.rack), n(c.min), leakTxt(c.leak), c.leak === 'Y' ? c.src : '', c.leak === 'Y' ? c.where : '', c.notes || '', ps.length, ...ps.map(link)]);
  });
  sheet(cyc, [10, 14, 26, 6, 11, 12, 16, 12, 9, 9, 14, 30, 40, 7, ...Array.from({ length: maxPh }, () => 30)], 'Spray Cycles');
  // Random Selection: every entry of every random order, and what was decided
  const rs = [['Unit', 'Test type', 'Test location ID', 'To test', 'Order #', 'Opening', 'Decision', 'Reason / notes', 'Photos', 'Decided', 'Inspector', 'Photo 1', 'Photo 2', 'Photo 3']];
  for (const loc of dtLocs()) {
    const w = dtWalk(loc), T = dtType(loc.type);
    const row = (no, op, pk) => {
      const ps = pk ? dtPhotosWhere(x => x.pk === pk.id) : [];
      const dec = !pk ? (w.done ? 'Not needed' : 'Not reached yet') : pk.d === 'tested' ? 'Tested' : DT_SKIP[pk.d];
      rs.push([loc.unit, T.name, loc.testId || '', loc.want, no, dtOpeningLabel(loc, op), dec, pk ? (pk.d === 'tested' ? (dtTest(pk.tid) ? (dtTest(pk.tid).done ? 'Test complete' : 'Test in progress') : '') : pk.note) : '', ps.length, pk ? new Date(pk.at) : '', pk ? pk.by : '', ...ps.slice(0, 3).map(link)]);
    };
    loc.order.forEach((op, i) => row(i + 1, op, w.byI.get(i)));
    for (const pk of w.picks.filter(x => x.i == null)) row('not on list', pk.opening, pk);
  }
  sheet(rs, [10, 26, 12, 7, 9, 14, 14, 40, 7, 17, 9, 30, 30, 30], 'Random Selection');
  // Pre-test VI: kept here, apart from the VI results
  const pv = [['Unit', 'Opening', 'Test type', 'VI component', 'Code', 'Condition', 'Result / answer']];
  for (const t of tests) {
    const comp = dtViComp(t, dtLoc(t.loc)), conds = comp ? defectsFor(comp) : [];
    for (const d of conds) { const o = (t.pre || {})[d.id] || {}; const v = o.v || o.ans || ''; pv.push([t.unit, t.label, dtType(t.type).name, comp, d.code || '', d.label, v === '1' ? 1 : v === '0' ? 0 : v]); }
    if (t.preNotes && t.preNotes.trim()) pv.push([t.unit, t.label, dtType(t.type).name, comp, '', 'Pre-test notes', t.preNotes.trim()]);
  }
  sheet(pv, [10, 14, 26, 18, 8, 50, 14], 'Pre-test VI');
  // DT Photo Log
  const pl = [['Photo / video', 'Unit', 'Filed under', 'Step', 'Taken', 'Inspector', 'Folder', 'Original file name', 'Latitude', 'Longitude']];
  for (const ph of S.photos.filter(x => x.dt).sort((a, b) => (a.shotAt || a.takenAt) - (b.shotAt || b.takenAt))) {
    pl.push([link(ph), ph.unit, ph.dt.f || '', dtPhotoLabel(ph).split(' · ').slice(2).join(' · ') || (ph.dt.pk ? 'Why not tested' : 'General'), new Date(ph.shotAt || ph.takenAt), ph.initials || '', photoPath(ph).replace(/\/[^/]+$/, ''), origNameOf(ph), ph.geo ? +ph.geo.lat.toFixed(7) : '', ph.geo ? +ph.geo.lon.toFixed(7) : '']);
  }
  sheet(pl, [30, 10, 24, 28, 17, 9, 40, 26, 12, 13], 'DT Photo Log');
  const s = dtSet();
  const about = [['Project number', p.number], ['Project name', p.name || ''], ['Exported', new Date(now)], ['Exported by', by], ['Tests', tests.length], ['Test locations', dtLocs().length], [],
    ['Test settings'], ...Object.keys(DT_DEF).map(k => [DT_SET_LABEL[k], s[k] || '']), [],
    ['How to read this workbook'],
    ['Destructive testing', 'Recorded in the Destructive Testing part of the Site Defects app. It is kept apart from the visual inspection: nothing here is in the Defects spreadsheet, and the pre-test visual inspection results are only here.'],
    ['Water Tests', 'One row per opening tested: the pre-test VI in short, the sill track test, a summary of the spray cycles (highest pressure with no leak, first pressure with a leak), the sill pan and the notes.'],
    ['Spray Cycles', 'One row per cycle (or per water test, for entry doors), with links to its photos.'],
    ['Random Selection', 'Every opening of every random order, in order, with what was decided: tested, not accessible, not testable or doesn’t exist, with the reason and photos. Openings after the last one needed show “Not needed”.'],
    ['Pre-test VI', 'The visual inspection done before each test, on the same conditions as the VI form for that component.'],
    ['DT Photo Log', 'Every destructive testing photo. Sorted copies are in Photos / DT / Unit / Opening / Step.'],
    ['Sill pan', '1 = defective (no sill pan seen), 0 = sill pan seen, NA = doesn’t apply, NR = not able to be recorded, as in the VI.'],
    ['Pressures', 'Chamber pressure difference in psf (0 = static). “Design pressure” and “historic pressure” are the pressures in the test settings above.'],
    ['Photo links', 'Links are relative. Keep this file next to the Photos folder, as exported.']];
  const wsA = XLSX.utils.aoa_to_sheet(capCells(about), { cellDates: true, dateNF: 'yyyy-mm-dd hh:mm' }); wsA['!cols'] = [{ wch: 30 }, { wch: 100 }];
  XLSX.utils.book_append_sheet(wb, wsA, 'About');
  addDataSheet(wb, { type: 'site-defects-dt', v: 1, app: APP_VERSION, exportedAt: now, inspector: by, project: { number: p.number, name: p.name || '' },
    dt: { setup: DT.rec.setup, extra: DT.rec.extra, picks: DT.rec.picks, tests: DT.rec.tests },
    photos: S.photos.filter(x => x.dt).map(x => ({ name: x.name, path: photoPath(x), unit: x.unit, dt: x.dt, takenAt: x.takenAt, initials: x.initials })) });
  const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array', compression: true });
  return new Blob([out], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

/* ---------------- template sheets ---------------- */
function dtTemplateSheets(wb) {
  const plan = XLSX.utils.aoa_to_sheet([
    ['Test ID', 'Unit', 'Test type', 'To test', 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    ['WT-1', '201', 'Window', 1, 7, 2, 11, 0, 5, 9, 3, 12, 1, 8, 4, 10],
    ['WT-2', '102', 'Window', 1, 3, 9, 1, 12, 6, 0, 10, 4, 8, 2, 11, 5],
    ['ST-1', '201', 'Sliding glass door', 1, 2, 1],
    ['DT-1', '203', 'Entry door', 1],
    [],
    ['One row per test location: the unit and the test (Window, Sliding glass door or Entry door). Columns 1, 2, 3… are the random order of openings from the statistician’s matrix: on site the app goes through them in that order.'],
    ['To test: how many openings of that kind to test at the unit (usually 1). Optional columns: VI component (which VI form to use for the pre-test visual inspection, if the name doesn’t say), Notes.'],
    ['Sheets whose names start with “DT” are only used for destructive testing: the visual inspection ignores them.'],
  ]);
  plan['!cols'] = [{ wch: 8 }, { wch: 8 }, { wch: 18 }, { wch: 8 }, ...Array.from({ length: 12 }, () => ({ wch: 5 }))];
  const set = XLSX.utils.aoa_to_sheet([
    ['Setting', 'Value'], [DT_SET_LABEL.dp, '3.0'], [DT_SET_LABEL.hist, '5.0'], [DT_SET_LABEL.rack, ''], [DT_SET_LABEL.head, ''], [DT_SET_LABEL.sillMin, '15'], [DT_SET_LABEL.cycMin, '15'], [],
    ['The pressures appear as quick buttons on each spray cycle (the first cycle is always 0 psf). Everything can be changed on site.']]);
  set['!cols'] = [{ wch: 32 }, { wch: 10 }];
  XLSX.utils.book_append_sheet(wb, plan, 'DT Plan');
  XLSX.utils.book_append_sheet(wb, set, 'DT Settings');
}

// The import panel's line about the DT sheets (app.js confirmImport).
function dtImportNote(parsed) {
  const d = parsed && parsed.dt; if (!d) return '';
  const n = d.locs.length, by = {};
  for (const l of d.locs) by[l.type] = (by[l.type] || 0) + 1;
  const units = new Set(parsed.units.map(u => u.label));
  const odd = [...new Set(d.locs.map(l => l.unit).filter(u => !units.has(u)))];
  const s = { ...DT_DEF, ...d.settings };
  return `<div class="dt-imp"><b>Destructive testing</b> (DT sheets): ${n ? `${n} test location${n > 1 ? 's' : ''} (${Object.entries(by).map(([k, c]) => `${c} ${DT_TYPES[k].name.replace(' water test', '').toLowerCase()}`).join(', ')}), ${d.locs.filter(l => l.order.length).length} with a random order` : 'no test locations'}${s.dp || s.hist ? ` · test pressures ${[s.dp && s.dp + ' psf design', s.hist && s.hist + ' psf historic'].filter(Boolean).join(', ')}` : ''}.
    ${odd.length ? `<br><span class="warn">Not in the Units sheet: ${esc(odd.slice(0, 8).join(', '))}${odd.length > 8 ? ` and ${odd.length - 8} more` : ''}. They’re still listed for DT.</span>` : ''}
    ${d.warnings.length ? `<br><span class="warn">${d.warnings.slice(0, 5).map(esc).join('<br>')}${d.warnings.length > 5 ? `<br>…and ${d.warnings.length - 5} more` : ''}</span>` : ''}
    <br><span class="sub">Kept apart from the visual inspection: Menu → Destructive testing.</span></div>`;
}

// The demo project (Try a demo project, or ☰ → Try the demo project in DT): the template's DT plan, plus one finished
// window test at Unit 102 (WT-2) so there's something to look at and export. Added only if the demo has no tests yet.
async function dtSeedDemo(pid, open) {
  const rec = dtFix((await get('meta', 'dt|' + pid)) || dtBlank(pid), pid);
  const loc = rec.setup.locs.find(l => l.testId === 'WT-2');
  if (loc && !Object.keys(rec.tests).length) {
    const now = Date.now(), by = S.settings.initials || 'XX', s = rec.setup.settings;
    const t = { id: uid(), loc: loc.id, unit: loc.unit, type: 'window', opening: loc.order[1], label: dtOpeningLabel(loc, loc.order[1]), orderNo: 2, manual: false,
      at: now - 50 * 60000, by, pre: {}, preNotes: 'Sealant at the head joint weathered and cracked. Interior sill finish stained at the left corner.',
      sill: { done: 'Y', head: '1.5', min: s.sillMin || '15', result: 'No leak', where: '', notes: '' },
      cycles: [
        { dp: '0', rack: s.rack, min: s.cycMin || '15', leak: 'N', src: '', where: '', notes: '', method: '' },
        { dp: s.dp || '3.0', rack: s.rack, min: s.cycMin || '15', leak: 'Y', src: 'Product', where: 'Interior sill, left corner, through the frame corner joint', notes: 'First water at about 6 minutes.', method: '' }],
      sillPan: '', notes: 'Demo test: made-up results.', done: now - 5 * 60000 };
    rec.picks[loc.id] = [
      { id: uid(), i: 0, opening: loc.order[0], d: 'access', note: 'Demo: bookcase built in across the window', at: now - 55 * 60000, by },
      { id: uid(), i: 1, opening: loc.order[1], d: 'tested', note: '', at: t.at, by, tid: t.id }];
    rec.tests[t.id] = t;
  }
  if (open) rec.state = { on: true, view: 'list' };
  await put('meta', rec);
}
