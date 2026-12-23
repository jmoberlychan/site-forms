/* Site Defects – reading a combined project folder (shared by the Combine page and the Report page, 1.20.0).
   Turns everyone's newest spreadsheets, the resolutions typed on the Conflicts sheet and the office review
   (Review\<initials>.json) into one set of results, so the combined spreadsheet and the report always agree.
   Needs sheets.js and photo-meta.js. Only reads: nothing in here writes, moves or deletes a file. */
'use strict';
const RESULTS = ['1', '0', 'NA', 'NR'];
const GENERAL_ID = '_general';
const safeName = s => String(s).replace(/[\\/:*?"<>|#%]+/g, '-').replace(/\s+/g, ' ').trim().replace(/^\.+/, '') || 'Unnamed';
function folderNameC(x) {
  let n = safeName(x).replace(/[\u0000-\u001f\u007f]/g, '');
  if (n.length > 40) n = n.slice(0, 40);
  n = n.replace(/[. ]+$/, '');
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(n)) n = '_' + n;
  return n || 'Unnamed';
}

/* ---------------- files ---------------- */
async function fileIfExists(dir, name) { try { return await (await dir.getFileHandle(name)).getFile(); } catch (_) { return null; } }
// Only the hidden data sheet is read (1.20.0): the rest of an inspector's spreadsheet isn't needed, and reading it took
// most of the time.
async function sheetInfo(blobOrFile) {
  try { return { data: readDataSheet(XLSX.read(await blobOrFile.arrayBuffer(), { type: 'array', sheets: [DATA_SHEET] })) }; } catch (_) { return { data: null }; }
}
const isCombinedName = n => / (Combined Defects|Photo Matrix)( \(\d+\))?\.xlsx$/i.test(n);
const isSheetName = n => /\.xlsx$/i.test(n) && !/^~\$/.test(n) && !isCombinedName(n) && /Defects/i.test(n);
function initialsFromName(n) {
  let m = n.match(/^.+ \d{4}-\d{2}-\d{2} ([A-Za-z0-9]+) Defects(?: \(\d+\))?\.xlsx$/i); if (m) return m[1].toUpperCase();
  m = n.match(/_Defects_(?:([A-Za-z0-9]+)_)?\d{8}-\d{4,6}/i); return m ? (m[1] || '').toUpperCase() : '';
}
// every inspector's VI spreadsheet in the project folder
async function listSheets(projDir) {
  const list = [];
  for await (const [name, h] of projDir.entries()) {
    if (h.kind !== 'file' || !isSheetName(name)) continue;
    const f = await h.getFile(), d0 = (await sheetInfo(f)).data, d = d0 && d0.type === 'site-defects-inspector' ? d0 : null;
    list.push({ name, data: d, by: d ? d.inspector : initialsFromName(name), at: d ? d.exportedAt : f.lastModified });
  }
  return list;
}

/* ---------------- which spreadsheets count ----------------
   Each export holds everything on that phone, so an inspector's newest spreadsheet replaces their older ones. That's only
   true if the newer one carries on from the older one. If the project was deleted and set up again on the phone, or two
   people use the same initials, the "newest" spreadsheet knows nothing about the earlier results, and keeping only it
   would silently lose them. So (1.20.0) an older spreadsheet is replaced only when the newer one carries on from it;
   otherwise both are used. */
const logKey = e => [e.at, e.unit, e.defectId, e.item, e.change, e.new].join('|');
function carriesOn(newer, older) {
  if (!newer.data || !older.data) return true;
  if (newer.data.source === 'matrix' && older.data.source === 'matrix') return true;   // set up again from an updated matrix
  const L = older.data.log || [];
  if (!L.length) { const have = new Set((newer.data.obs || []).map(o => o.unit + '|' + o.defectId)); return (older.data.obs || []).every(o => have.has(o.unit + '|' + o.defectId)); }
  const have = new Set((newer.data.log || []).map(logKey));
  return L.some(e => have.has(logKey(e)));
}
function pickSheets(list) {
  const groups = new Map();
  for (const s of list) { const k = (s.by || '?').toUpperCase(); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(s); }
  const keep = [], old = [], apart = [];
  for (const g of groups.values()) {
    g.sort((a, b) => b.at - a.at);
    const mine = [g[0]]; keep.push(g[0]);
    for (const s of g.slice(1)) {
      if (mine.some(n => carriesOn(n, s))) old.push(s);
      else { mine.push(s); keep.push(s); apart.push(s); }
    }
  }
  // the same phone with its initials changed: the newer spreadsheet already holds everything in the older one
  const renamed = [];
  for (const s of [...keep]) {
    const L = s.data && s.data.log || []; if (!L.length) continue;
    const by = keep.find(n => n !== s && n.at > s.at && n.data && (n.data.log || []).length >= L.length && (() => { const h = new Set(n.data.log.map(logKey)); return L.every(e => h.has(logKey(e))); })());
    if (by) { keep.splice(keep.indexOf(s), 1); renamed.push({ sheet: s, by }); }
  }
  return { keep, old, apart, renamed };
}

/* ---------------- the office review ----------------
   Review\<initials>.json: one file per reviewer, only ever added to. All of them are replayed in time order. */
async function readReviewEvents(projDir) {
  const events = [];
  let rd = null; try { rd = await projDir.getDirectoryHandle('Review'); } catch (_) { return events; }
  for await (const [n, h] of rd.entries()) {
    if (h.kind !== 'file' || !/\.json$/i.test(n) || n === 'roles.json') continue;
    try { const j = JSON.parse(await (await h.getFile()).text()); if (j && j.type === 'site-defects-review') events.push(...(j.events || [])); } catch (_) {}
  }
  return events;
}
function officeState(events) {
  const st = { rev: new Map(), move: new Map(), rep: new Map(), pick: new Map(), cap: new Map(), sup: new Map(), pursue: new Map(), fix: new Map(), any: false };
  const flagged = new Set();
  const blank = () => ({ status: 'todo', value: null, fv: null, by: '', t: 0, notes: [] });
  for (const e of [...events].sort((a, b) => a.t - b.t || (a.by < b.by ? -1 : a.by > b.by ? 1 : 0))) {
    if (e.k === 'rev') {
      let r = st.rev.get(e.key); if (!r) st.rev.set(e.key, r = blank());
      const fv = e.fv != null ? String(e.fv) : null;
      if (e.a === 'accept') Object.assign(r, { status: 'ok', value: null, fv, by: e.by, t: e.t });
      else if (e.a === 'change') Object.assign(r, { status: 'chg', value: String(e.v), fv, by: e.by, t: e.t, vBy: e.by, vT: e.t });
      else if (e.a === 'question') r.q = { by: e.by, t: e.t, text: e.text || '' };       // a changed result stays changed
      else if (e.a === 'reset') Object.assign(r, blank(), { notes: r.notes });
      if (e.a !== 'question' && e.a !== 'note') r.q = null;
      if (e.text) r.notes.push({ by: e.by, t: e.t, text: e.text });
      st.any = true;
    } else if (e.k === 'move') { st.move.set(e.p, e); st.any = true; }
    else if (e.k === 'rep') st.rep.set(e.key, e.p || null);
    else if (e.k === 'pick') { st.pick.set(e.p, e.on === 'body' ? 'body' : e.on ? 'album' : ''); flagged.delete(e.p); }
    else if (e.k === 'cmt' && e.flag === 'Use in report') { st.pick.set(e.p, 'album'); flagged.add(e.p); }   // reviews made before 1.20.0
    else if (e.k === 'unflag') { if (flagged.delete(e.p)) st.pick.set(e.p, ''); }
    else if (e.k === 'sup') { st.sup.set(e.key + '\u0001' + e.p, e.v ? e : null); st.any = true; }   // does the photo prove the condition?
    else if (e.k === 'pursue') st.pursue.set(e.id, { v: e.v || '', text: e.text || '', by: e.by });
    else if (e.k === 'fix') st.fix.set(e.id, { ...e, st: 'open' });                    // a correction asked of the photo-taker
    else if (e.k === 'fixst') { const f = st.fix.get(e.id); if (f) f.st = e.st; }
    else if (e.k === 'cap') st.cap.set(e.p, e.text || '');
  }
  return st;
}
// the move that applies to a photo now, or null (never moved, or the move was undone)
const activeMove = (office, name) => { const m = office && office.move.get(name); return m && !m.undo ? m : null; };

/* ---------------- resolutions typed on the Conflicts sheet of the last combined spreadsheet ---------------- */
async function previousResolutions(projDir, combinedName) {
  const map = new Map();
  const f = await fileIfExists(projDir, combinedName); if (!f) return map;
  let ws = null; try { ws = XLSX.read(await f.arrayBuffer(), { type: 'array', sheets: ['Conflicts'] }).Sheets.Conflicts; } catch (_) {}
  if (!ws) return map;
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '' });
  const h = rows[0] || [], ri = h.indexOf('Resolved result'), ki = h.indexOf('Key'), si = h.indexOf('Signature');
  if (ri < 0 || ki < 0) return map;
  for (const r of rows.slice(1)) {
    const key = String(r[ki] || ''); if (!key) continue;
    let res = String(r[ri] ?? '').trim().toUpperCase();
    if (res === '1.0') res = '1'; if (res === '0.0') res = '0';
    map.set(key, { res: RESULTS.includes(res) ? res : '', raw: String(r[ri] ?? '').trim(), sig: String(r[si] || '') });
  }
  return map;
}

/* ---------------- everyone's results as one ---------------- */
function buildCombinedModel(sheets, resolutions, now, office) {
  office = office || officeState([]);
  const srcs = [...sheets].sort((a, b) => b.data.exportedAt - a.data.exportedAt);   // newest first: its lists are the base
  const base = srcs[0].data.project;
  const units = base.units.map(u => ({ ...u })), unitSet = new Set(units.map(u => u.label));
  const defects = base.defects.map(d => ({ ...d })), defMap = new Map(defects.map(d => [d.id, d]));
  const components = [...base.components];
  const bldgComps = [...(base.bldgComps || [])];                     // 1.9.0: components recorded at buildings
  const multiComps = [...(base.multiComps || [])];                   // 1.10.0: one form per item (windows, doors)
  // items (Window 1, 2…) at each unit: matched across inspectors by unit and number; the newest export's names win
  const inst = {};
  for (const s of [...srcs].reverse()) for (const [k, list] of Object.entries(s.data.project.inst || {})) {
    const m = new Map((inst[k] || []).map(x => [x.n, x])); for (const it of list) m.set(it.n, { n: it.n, label: it.label }); inst[k] = [...m.values()].sort((a, b) => a.n - b.n);
  }
  for (const s of srcs.slice(1)) {
    for (const c of s.data.project.bldgComps || []) if (!bldgComps.includes(c)) bldgComps.push(c);
    for (const c of s.data.project.multiComps || []) if (!multiComps.includes(c)) multiComps.push(c);
    for (const u of s.data.project.units) if (!unitSet.has(u.label)) { units.push({ ...u }); unitSet.add(u.label); }
    for (const d of s.data.project.defects) if (!defMap.has(d.id)) { const c = { ...d }; defects.push(c); defMap.set(d.id, c); }
    for (const c of s.data.project.components) if (!components.includes(c)) components.push(c);
  }
  const compOfId = id => { const b = splitCid(id).base; return b.startsWith(GENERAL_ID) ? b.split('::')[1] || '' : (defMap.get(b) || {}).component || ''; };

  // the photos: the newest record of each, then the office's moves (1.20.0)
  // (a photo matrix can name photos that were never found: their path is empty, and they can't support anything)
  const unfound = (s, ph) => s.data.source === 'matrix' && !ph.path;
  const photoBy = new Map();
  for (const s of srcs) for (const ph of s.data.photos) if (!photoBy.has(ph.name)) photoBy.set(ph.name, { ...ph, ...(s.data.photoDir ? { away: s.data.photoDir } : {}), ...(unfound(s, ph) ? { lost: true } : {}) });
  const photoConflicts = [], officeLog = [], sorted = a => [...(a || [])].sort().join(' ');
  const movedAway = new Map();   // photo name -> the move that applies
  for (const [name, m] of office.move) {
    const ph = photoBy.get(name); if (!ph || m.undo) continue;
    const field = { unit: ph.unit, ids: ph.defectIds || [], path: ph.path };
    const same = (a, b) => a && b && String(a.unit) === String(b.unit) && sorted(a.ids) === sorted(b.ids);
    if (m.was && !same(field, m.was) && !same(field, m)) photoConflicts.push({ name, field, move: m });
    movedAway.set(name, m);
    Object.assign(ph, { unit: m.unit, defectIds: [...(m.ids || [])], path: m.to || ph.path, component: m.comp || compOfId((m.ids || [])[0] || '') || '', office: true });
    if (ph.path) delete ph.lost;
    if (field.unit !== m.unit) ph.movedFrom = field.unit;
  }
  // a project set up from a matrix can keep its photos in another folder (photoDir), which a spreadsheet here can't link to:
  // their place in that folder is kept as file, and with no path nothing is linked
  for (const ph of photoBy.values()) if (ph.away) { ph.file = ph.path; ph.path = ''; }
  const refOf = name => { const p = photoBy.get(name); return p ? { name: p.name, path: p.path, ...(p.lost ? { lost: true } : {}) } : null; };

  // every inspector's entries per unit + condition
  const per = new Map();
  const slot = (unit, defectId, component, general) => { const k = unit + '|' + defectId; if (!per.has(k)) per.set(k, { unit, defectId, component, general, entries: [] }); return per.get(k); };
  for (const s of srcs) for (const o of s.data.obs) {
    const photos = (o.photos || []).filter(ph => !movedAway.has(ph.name)).map(ph => refOf(ph.name) || { ...ph, ...(unfound(s, ph) ? { lost: true } : {}), ...(s.data.photoDir ? { path: '' } : {}) });
    if (!(o.value || (o.notes && o.notes.trim()) || (o.photos || []).length)) continue;
    const x = slot(o.unit, o.defectId, o.component, o.general), at = o.updatedAt || s.data.exportedAt;
    // two spreadsheets from the same inspector (see pickSheets): the entry changed last counts, with both sets of photos and notes
    const mine = x.entries.find(e => e.by === s.data.inspector);
    if (!mine) { x.entries.push({ by: s.data.inspector, v: o.value || '', n: o.notes || '', photos, at }); continue; }
    if (o.value && (!mine.v || at > mine.at)) mine.v = o.value;
    if (o.notes && o.notes.trim() && !mine.n.includes(o.notes.trim())) mine.n = mine.n.trim() ? mine.n + '\n' + o.notes : o.notes;
    mine.photos = [...mine.photos, ...photos]; mine.at = Math.max(mine.at, at);
  }
  const officePhotos = new Map();   // "unit|condition" -> photos the office linked there
  for (const [name, m] of movedAway) for (const id of m.ids || []) {
    const k = m.unit + '|' + id; slot(m.unit, id, compOfId(id), id.startsWith(GENERAL_ID));
    if (!officePhotos.has(k)) officePhotos.set(k, []); officePhotos.get(k).push(refOf(name));
  }
  for (const [k, r] of office.rev) if (r.value != null) { const i = k.indexOf('|'), id = k.slice(i + 1); if (defMap.has(splitCid(id).base)) slot(k.slice(0, i), id, compOfId(id), false); }

  const obs = [], conflicts = [];
  for (const [k, x] of per) {
    const e = x.entries.sort((a, b) => a.by.localeCompare(b.by));
    const withV = e.filter(z => z.v), vals = [...new Set(withV.map(z => z.v))];
    const seen = new Set(), photos = [];
    for (const ph of [...e.flatMap(z => z.photos), ...(officePhotos.get(k) || [])]) if (ph && !seen.has(ph.name)) { seen.add(ph.name); photos.push(ph); }
    // photos the office says don't support this condition no longer count as its proof
    // (a "yes" confirms the count; a photo nobody has judged yet still counts, but as not checked)
    const verdict = ph => PhotoMeta.supportOf(office, k, ph.name);
    const rejected = photos.filter(ph => verdict(ph) === 'no');
    for (const ph of rejected) { const p = photoBy.get(ph.name); if (p) (p.rejected = p.rejected || []).push(x.defectId); }
    const lost = photos.filter(ph => ph.lost && verdict(ph) !== 'no');
    const good = photos.filter(ph => !ph.lost && verdict(ph) !== 'no').map(ph => verdict(ph) === 'yes' ? { ...ph, confirmed: true } : ph);
    photos.splice(0, photos.length, ...good.filter(ph => ph.confirmed), ...good.filter(ph => !ph.confirmed));
    // the photo chosen for this condition comes first: it's the one the matrices show and the report uses
    const rep = office.rep.get(k), ri = rep ? photos.findIndex(p => p.name === rep) : -1;
    if (ri > 0) photos.unshift(...photos.splice(ri, 1));
    const notes = e.filter(z => z.n && z.n.trim()).map(z => e.length > 1 || srcs.length > 1 ? `${z.by}: ${z.n.trim()}` : z.n.trim()).join('\n');
    const latest = [...e].sort((a, b) => b.at - a.at)[0] || { by: '', at: 0 };
    let value = vals[0] || '', conflict = null, officeInfo = null;
    const d = defMap.get(splitCid(x.defectId).base);
    const r = office.rev.get(k), cur = [...vals].sort().join('|');
    let parties = withV;
    if (r) {
      officeInfo = { status: r.status, by: r.by, t: r.t, from: cur, to: r.value, notes: r.notes, question: r.q || null };
      const since = r.fv != null ? cur !== r.fv : withV.some(z => z.at > r.t);   // has the field changed it since the office decided?
      if (r.value != null) {
        if (since && cur !== r.value) parties = [...withV, { by: `Office (${r.vBy})`, v: r.value, at: r.vT }];
        else { value = r.value; parties = null; officeInfo.applied = true; }
      } else if (r.status === 'ok' && since) officeInfo.status = 'again';
      if (officeInfo.applied && cur !== r.value) officeLog.push({ at: r.vT, by: `${r.vBy} (office)`, unit: x.unit, defectId: x.defectId, component: x.component, code: d ? d.code || '' : '', label: d ? d.label : x.defectId, item: 'Result', change: cur ? 'Changed' : 'Added', old: cur.replace(/\|/g, ' / '), new: r.value });
    }
    const pv = parties ? [...new Set(parties.map(z => z.v))] : [];
    // a disagreement: between inspectors, or between the office and a later export. Also when the office's change was to a
    // result the inspectors have since taken away.
    const clash = parties && (pv.length > 1 || (parties !== withV && !withV.length));
    if (clash) {
      const sig = parties.map(z => z.by + '=' + z.v).join(';');
      const prev = resolutions.get(k);
      let note = '';
      // 1.10.0: a typed answer (number, text, choice) is resolved by typing the right answer; numbers in any format
      const ty = d && d.answer && d.answer !== 'result' ? d.answer : null;
      let pres = prev ? prev.res : '';
      if (prev && ty && prev.raw) { const up = prev.raw.toUpperCase(); pres = up === 'NA' || up === 'NR' ? up : ty === 'number' ? (parseMeasure(prev.raw) != null ? String(parseMeasure(prev.raw)) : '') : prev.raw; }
      if (prev && pres && prev.sig === sig) { value = pres; conflict = 'Resolved'; }
      else {
        value = ''; conflict = 'Unresolved';
        if (prev && pres && prev.sig !== sig) note = `Was resolved as ${pres}, but the results have changed since. Check again.`;
        else if (prev && prev.raw && !pres) note = ty === 'number' ? `“${prev.raw}” isn’t a number.` : `“${prev.raw}” isn’t a valid result: use 1, 0, NA or NR.`;
        else if (parties !== withV) note = `The office changed this to ${r.value}, and a later export from the field says something else.`;
      }
      conflicts.push({ status: conflict, key: k, sig, unit: x.unit, defectId: x.defectId, component: d ? d.component : x.component, code: d ? d.code : '', label: d ? d.label : x.defectId,
        entries: parties, resolved: conflict === 'Resolved' ? value : '', note: [note, ...e.filter(z => z.n && z.n.trim()).map(z => `${z.by}: ${z.n.trim()}`)].filter(Boolean).join('\n'),
        photoNames: photos.map(p => p.name).join(', ') });
    }
    if (!value && !conflict && !notes && !photos.length && !rejected.length && !lost.length && !officeInfo) continue;            // its only photos were moved elsewhere
    obs.push({ unit: x.unit, defectId: x.defectId, component: x.component, general: x.general, value, notes, photos, rejected, lost, conflict, office: officeInfo, parties: clash ? parties : null,
      recordedBy: withV.map(z => `${z.by}: ${z.v}`).join('; '), inspector: latest.by, inspectors: [...new Set(e.map(z => z.by))], updatedAt: latest.at });
  }
  for (const [name, m] of movedAway) {
    const from = m.was && m.was.path ? m.was.path : '', what = p => String(p || '').replace(/^Photos\//, '').replace(/\/[^/]+$/, '').replace(/\//g, '\\');
    officeLog.push({ at: m.t, by: `${m.by} (office)`, unit: m.unit, defectId: '', component: m.comp || '', code: '', label: name, item: 'Photo', change: from && what(from) !== what(m.to) ? 'Moved' : 'Relinked', old: what(from), new: what(m.to) });
  }
  const uIdx = new Map(units.map((u, i) => [u.label, i])), dIdx = new Map(defects.map((d, i) => [d.id, i]));
  conflicts.sort((a, b) => (a.status === b.status ? 0 : a.status === 'Unresolved' ? -1 : 1) || (uIdx.get(a.unit) ?? 1e9) - (uIdx.get(b.unit) ?? 1e9) || (dIdx.get(splitCid(a.defectId).base) ?? 1e9) - (dIdx.get(splitCid(b.defectId).base) ?? 1e9) || (splitCid(a.defectId).n || 0) - (splitCid(b.defectId).n || 0));
  // two spreadsheets from one phone hold the same change-log entries: list each once
  const seenLog = new Set(), changeLog = [...officeLog];
  for (const s of srcs) for (const e of s.data.log || []) { const key = s.data.inspector + '|' + logKey(e); if (!seenLog.has(key)) { seenLog.add(key); changeLog.push(e); } }
  const inspectors = [...new Set(srcs.map(s => s.data.inspector))].sort();
  return {
    project: { number: base.number, name: base.name, units, components, defects, roofBy: base.roofBy || 'unit', bldgComps, multiComps, inst },
    obs, photos: [...photoBy.values()], changeLog, conflicts, photoConflicts,
    meta: { combined: true, exportedAt: now, inspectors, reviewed: office.any, sources: srcs.map(s => ({ by: s.data.inspector, file: s.name, at: s.data.exportedAt })) },
  };
}
