/* Site Defects – the front sheets and finishing of the combined spreadsheet (Combine page only, 1.20.0).
   - SUMMARY: every unit and the activities done there. DATA SET: units down the side, defects across the top grouped
     by component, with the proof photo's number in the cell. (The layout follows the firm's testing summaries.)
   - Office review results in the detail sheets, and tidy headings on all of them.
   - finishWorkbook(): frozen headings, live cell colours and print settings, which the spreadsheet library can't write.
   - Photo viewer pages: a defect proven by several photos opens a small local page with all of them. */
'use strict';
const FONT = 'Arial';
const line = (style, rgb) => ({ style, color: { rgb } });
const GRID = { top: line('thin', 'BFC7C3'), bottom: line('thin', 'BFC7C3'), left: line('thin', 'BFC7C3'), right: line('thin', 'BFC7C3') };
const SX = {
  title: { font: { name: FONT, sz: 14, bold: true } },
  sub: { font: { name: FONT, sz: 9, color: { rgb: '5C6964' } } },
  head: { font: { name: FONT, sz: 9, bold: true, color: { rgb: 'FFFFFF' } }, fill: { patternType: 'solid', fgColor: { rgb: '33413B' } }, alignment: { wrapText: true, vertical: 'center', horizontal: 'center' }, border: GRID },
  cell: { font: { name: FONT, sz: 9 }, alignment: { vertical: 'center', wrapText: true }, border: GRID },
  mid: { font: { name: FONT, sz: 9 }, alignment: { vertical: 'center', horizontal: 'center', wrapText: true }, border: GRID },
  total: { font: { name: FONT, sz: 9, bold: true }, fill: { patternType: 'solid', fgColor: { rgb: 'E7ECE9' } }, alignment: { vertical: 'center', horizontal: 'center' }, border: GRID },
  office: { patternType: 'solid', fgColor: { rgb: 'DDEBF7' } },
};
const with_ = (s, o) => ({ ...s, ...o });
const dotDate = t => { const d = new Date(t), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}.${p(d.getMonth() + 1)}.${p(d.getDate())}`; };
const dateSpan = ts => { if (!ts.length) return ''; let a = Infinity, b = -Infinity; for (const t of ts) { if (t < a) a = t; if (t > b) b = t; } const x = dotDate(a), y = dotDate(b); return x === y ? x : `${x} – ${y}`; };

/* ---------------- shared lookups ---------------- */
function modelIndex(M) {
  const p = M.project, bSet = new Set(p.bldgComps || []), byB = p.roofBy === 'building', mSet = new Set(p.multiComps || []);
  const defMap = new Map(p.defects.map(d => [d.id, d]));
  const typed = d => !!(d.answer && d.answer !== 'result');
  const isB = u => u.kind === 'building';
  const sched = u => u.sched != null && u.sched !== '' && Number.isFinite(+u.sched) ? +u.sched : Infinity;
  const pos = new Map(p.units.map((u, i) => [u.label, i]));
  const inOrder = [...p.units].sort((a, b) => (isB(a) - isB(b)) || (sched(a) === sched(b) ? 0 : sched(a) - sched(b)) || pos.get(a.label) - pos.get(b.label));   // visit order, then the setup file's
  const obsAt = new Map(), byUnit = new Map();
  for (const o of M.obs) {
    if (!byUnit.has(o.unit)) byUnit.set(o.unit, []); byUnit.get(o.unit).push(o);
    if (o.general) continue;
    const { base } = splitCid(o.defectId), k = o.unit + '|' + base; if (!obsAt.has(k)) obsAt.set(k, []); obsAt.get(k).push(o);
  }
  for (const L of obsAt.values()) L.sort((a, b) => (splitCid(a.defectId).n || 0) - (splitCid(b.defectId).n || 0));
  const itemName = (unit, comp, n) => ((p.inst[unit + '|' + comp] || []).find(x => x.n === n) || { label: `${comp} ${n}` }).label;
  const appliesTo = (u, c) => byB ? bSet.has(c) === isB(u) : !isB(u);
  return { p, bSet, mSet, defMap, typed, isB, inOrder, obsAt, byUnit, itemName, appliesTo };
}
// One unit + condition, whatever the number of items: the result shown in the matrix, its photos, and the detail.
function cellFor(X, unit, d) {
  const L = X.obsAt.get(unit + '|' + d.id) || [];
  if (!L.length) return null;
  const bad = L.filter(o => o.value === '1'), un = L.filter(o => o.conflict === 'Unresolved');
  const value = bad.length ? '1' : un.length ? '' : L.some(o => o.value === '0') ? '0' : L.some(o => o.value === 'NR') ? 'NR' : (L.find(o => o.value) || { value: '' }).value;
  const seen = new Set(), photos = [];
  for (const o of bad) for (const ph of o.photos) if (!seen.has(ph.name)) { seen.add(ph.name); photos.push({ ...ph, item: itemOfObs(X, o, d) }); }
  return { L, value, photos, conflict: un.length > 0, office: L.some(o => o.office && o.office.applied) };
}
const visitOf = u => u.sched != null && u.sched !== '' ? (u.schedLabel && u.schedLabel !== 'added' ? u.schedLabel : 'Scheduled') : '';
const itemOfObs = (X, o, d) => { const n = splitCid(o.defectId).n; return n ? X.itemName(o.unit, d.component, n) : ''; };
const shortNo = name => name.replace(/^.*\//, '').replace(/\.[^.]+$/, '');
const twoLines = name => { const s = /^[\d.\s-]+$/.test(shortNo(name)) ? name.replace(/^.*\//, '') : shortNo(name), m = s.match(/^(.*\d{4}-\d{2}-\d{2}) (.+)$/); return m ? m[1] + '\n' + m[2] : s; };

/* ---------------- photo viewer pages ---------------- */
const PV_DIR = 'Photo viewer';
const pageName = (unit, d) => `${folderNameC(unit)} ${folderNameC(d.code || d.label)} ${hash32(unit + '|' + d.id)}.html`;
function hash32(s) { let h = 2166136261 >>> 0; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return h.toString(36); }
const escH = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function viewerPage(p, unit, d, cell) {
  const data = { photos: cell.photos.filter(x => x.path).map(x => ({ n: x.name, src: '../' + encodeURI(x.path).replace(/#/g, '%23'), item: x.item, v: /\.(mov|mp4|m4v)$/i.test(x.name) })) };
  const notes = cell.L.filter(o => (o.notes || '').trim()).map(o => o.notes.trim()).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escH(unit)} · ${escH(d.code || '')} ${escH(d.label)}</title><link rel="stylesheet" href="viewer.css"></head><body>
<header><b>${escH(unit)}</b> · ${escH(d.component)}<h1>${escH(d.code || '')} ${escH(d.label)}</h1><p>${escH(p.number)} ${escH(p.name)} · <span id="n"></span></p>${notes ? `<p class="notes">${escH(notes)}</p>` : ''}</header>
<main id="m"></main><nav id="s"></nav><script>const D=${JSON.stringify(data).replace(/</g, '\\u003c')};</script><script src="viewer.js"></script></body></html>`;
}
const VIEWER_CSS = `*{box-sizing:border-box}body{margin:0;height:100vh;display:flex;flex-direction:column;background:#15201c;color:#e8eeeb;font:15px/1.4 "Segoe UI",Arial,sans-serif}header{padding:10px 18px}h1{font-size:19px;margin:2px 0}p{margin:0;color:#b9c4bf;font-size:13px}.notes{white-space:pre-line;color:#ffe699;margin-top:4px}main{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;gap:10px;padding:0 10px}main img,main video{max-width:calc(100% - 120px);max-height:100%;object-fit:contain}button{background:#2b3a34;color:#fff;border:0;border-radius:8px;font-size:26px;width:46px;height:70px;cursor:pointer}button:disabled{opacity:.25}nav{display:flex;gap:6px;padding:10px 18px;overflow-x:auto;flex:none}nav a{flex:none;text-align:center;font-size:12px;color:#b9c4bf;cursor:pointer;border:2px solid transparent;border-radius:6px;padding:3px}nav a.on{border-color:#7bd89b;color:#fff}nav img{height:74px;display:block;border-radius:4px}#n a{color:#9ec1ff}`;
const VIEWER_JS = `var i=0,P=D.photos,m=document.getElementById('m'),s=document.getElementById('s'),n=document.getElementById('n');
function show(k){i=Math.max(0,Math.min(P.length-1,k));var p=P[i];m.innerHTML='';
var a=document.createElement('button');a.textContent='\\u2039';a.disabled=i===0;a.onclick=function(){show(i-1)};m.appendChild(a);
var e=document.createElement(p.v?'video':'img');e.src=p.src;if(p.v)e.controls=true;m.appendChild(e);
var b=document.createElement('button');b.textContent='\\u203a';b.disabled=i===P.length-1;b.onclick=function(){show(i+1)};m.appendChild(b);
n.textContent=(i+1)+' of '+P.length+' \\u00b7 '+(p.item?p.item+' \\u00b7 ':'')+p.n+' \\u00b7 ';var f=document.createElement('a');f.href=p.src;f.target='_blank';f.textContent='open full size';n.appendChild(f);
[].forEach.call(s.children,function(x,j){x.className=j===i?'on':''});}
P.forEach(function(p,j){var a=document.createElement('a'),g=document.createElement('img');if(!p.v)g.src=p.src;g.loading='lazy';a.appendChild(g);a.appendChild(document.createTextNode(p.item||(j+1)));a.onclick=function(){show(j)};s.appendChild(a)});
document.addEventListener('keydown',function(e){if(e.key==='ArrowLeft')show(i-1);if(e.key==='ArrowRight')show(i+1)});show(0);`;

/* ---------------- building the two sheets ---------------- */
// a grid of cells written straight into a sheet (values, styles, links and notes together)
function grid() {
  const ws = {}; let R = 0, C = 0;
  const put = (r, c, v, s, o) => {
    const cell = v && typeof v === 'object' && v.t ? { ...v } : typeof v === 'number' ? { t: 'n', v } : { t: 's', v: v == null ? '' : capText(String(v)) };
    cell.s = s; if (o && o.link) cell.l = { Target: linkTarget(o.link), Tooltip: tipList([o.tip || 'Open photo']) };
    if (o && o.note) { cell.c = [{ a: 'Site Defects', t: String(o.note).slice(0, 1500) }]; cell.c.hidden = true; }
    ws[XLSX.utils.encode_cell({ r, c })] = cell; if (r > R) R = r; if (c > C) C = c;
  };
  return { ws, put, done: () => { ws['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: R, c: C } }); return ws; } };
}
// medium black lines round a block of cells, keeping the thin lines inside
function box(ws, r0, c0, r1, c1) {
  const M = line('medium', '000000');
  for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) {
    if (r > r0 && r < r1 && c > c0 && c < c1) continue;
    const a = XLSX.utils.encode_cell({ r, c }), x = ws[a] || (ws[a] = { t: 's', v: '', s: {} });
    const b = { ...((x.s && x.s.border) || {}) };
    if (r === r0) b.top = M; if (r === r1) b.bottom = M; if (c === c0) b.left = M; if (c === c1) b.right = M;
    x.s = { ...(x.s || {}), border: b };
  }
}
const linesFor = (text, wch) => String(text).split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length * 1.12 / wch)), 0);

// The approved layout (Dec 2 2026): colours, borders and wording follow the example workbook it was approved from.
const TS = (() => {
  const font = o => ({ name: FONT, sz: 10, ...o }), al = (h, o) => ({ horizontal: h, vertical: 'center', wrapText: true, ...o }), fill = rgb => ({ patternType: 'solid', fgColor: { rgb } }), T = line('thin', 'A6A6A6'), border = { top: T, bottom: T, left: T, right: T };
  const f9 = o => ({ font: font({ sz: 9, ...o }), alignment: al('center'), border });
  return { fill, border, title: { font: font({ sz: 14, bold: true, color: { rgb: '1F5C4A' } }) }, sub: { font: font({ sz: 9, italic: true, color: { rgb: '595959' } }) },
    band: { font: font({ bold: true, color: { rgb: 'FFFFFF' } }), fill: fill('1F5C4A'), alignment: al('center'), border }, head: { font: font({ bold: true, color: { rgb: 'FFFFFF' } }), fill: fill('2E3B36'), alignment: al('center'), border },
    mid: { font: font(), alignment: al('center'), border }, left: { font: font(), alignment: al('left'), border }, bold: { font: font({ bold: true }), alignment: al('center'), border }, total: { font: font({ bold: true }), fill: fill('DDEFE7'), alignment: al('center'), border },
    side: { font: font({ bold: true }), alignment: { horizontal: 'right', vertical: 'center' } }, soft: { font: font({ bold: true, color: { rgb: '595959' } }), alignment: { horizontal: 'right', vertical: 'bottom' } },
    cell: f9(), link: f9({ bold: true, underline: true, color: { rgb: '9C0006' } }), none: { ...f9(), fill: fill('F7F7F7') }, zebra: 'F3F8F6' };
})();
const HUES = ['B4CCE4', 'C6E0B4', 'F8CBAD', 'FFE699', 'D9C3EA', 'BDD7EE', 'F0B8B8', 'C9E3D8', 'F4B183', 'D6DCE4', 'E2D3B5', 'CFE8E8'];   // one per component
// The columns that say which unit a row is. When units are named by their address, the street has its own column.
function unitColumns(X) {
  const named = X.p.units.filter(u => /^\d+[A-Z]?\s+[A-Za-z]/.test(u.label)).length > X.p.units.length / 2, added = u => u.added ? ' (added on site)' : '';
  const cols = named ? [['Unit Address', 22, u => u.label + added(u)], ['Street', 17, u => X.isB(u) ? '' : u.label.replace(/^\S+\s+/, '')]] : [['Unit', 13, u => u.label + added(u)], ['Address', 27, u => u.desc || '']];
  return { cols, note: u => named && u.desc && u.desc !== u.label ? u.desc : '', lines: u => Math.max(...cols.map(([, w, f]) => linesFor(f(u), w * 1.2))) };
}
// "unit|component" for everything done: a result, a note or a photo
function activity(M) {
  const did = new Set();
  for (const o of M.obs) if (o.value || o.conflict || (o.notes || '').trim() || o.photos.length) did.add(o.unit + '|' + o.component);
  for (const ph of M.photos) if (!ph.dt && ph.component) did.add(ph.unit + '|' + ph.component);
  return did;
}

function unitsSheet(M, X) {
  const { p } = X, G = grid(), { put } = G, viPhotos = M.photos.filter(ph => !ph.dt), did = activity(M), UC = unitColumns(X), rows = X.inOrder, comps = p.components;
  const headOf = c => `${/^sliding glass door$/i.test(c) ? 'SGD' : c} VI`;
  const wins = comps.filter(c => X.mSet.has(c) && /window/i.test(c));
  const whoAt = new Map(), who = (u, i) => { if (!i) return; if (!whoAt.has(u)) whoAt.set(u, new Set()); whoAt.get(u).add(i); };
  for (const o of M.obs) (o.inspectors || []).forEach(i => who(o.unit, i));
  for (const ph of viPhotos) who(ph.unit, ph.initials);
  const lead = [['Ref #', 6.7], ...UC.cols, ['Visit', 19], ['Inspector', 11], ...(wins.length ? [['Windows', 9]] : [])];
  const cG = lead.length, c0 = cG + 1, cE = c0 + comps.length - 1, cAny = cE + 2, H = 5, R0_ = H + 1, last = R0_ + rows.length - 1, tr = last + 1, heights = [];
  put(0, 0, `${p.number}${p.name ? ' ' + p.name : ''} – Testing Summary`, TS.title); heights[0] = { hpt: 20 };
  put(1, 0, `Activities performed at each unit.  1 = activity performed;  blank = not performed.  Combined ${dotDate(M.meta.exportedAt)} from ${M.meta.inspectors.join(', ')}. Filled in from the app: do not edit by hand.`, TS.sub);
  lead.forEach(([t], c) => put(H, c, t, TS.head));
  // the days on site: when the photos were taken (results are often finished off later, in the office)
  const taken = viPhotos.map(ph => ph.shotAt || ph.takenAt).filter(Boolean), span = dateSpan(taken.length ? taken : M.obs.filter(o => o.updatedAt && o.inspector).map(o => o.updatedAt));
  comps.forEach((c, i) => { put(H - 1, c0 + i, i ? '' : `Visual Inspections (${span})`, TS.band); put(H, c0 + i, headOf(c), TS.head); });
  put(H, cAny, 'Any activity performed?', TS.head); heights[H] = { hpt: 42 };
  rows.forEach((u, i) => {
    const r = R0_ + i, z = s => i % 2 ? { ...s, fill: TS.fill(TS.zebra) } : s, note = UC.note(u); let c = 0;
    put(r, c++, i + 1, z(TS.mid)); UC.cols.forEach(([, , f], k) => put(r, c++, f(u), z(TS.left), k ? null : { note }));
    put(r, c++, visitOf(u), z(TS.mid)); put(r, c++, [...(whoAt.get(u.label) || [])].sort().join(', '), z(TS.mid));
    if (wins.length) put(r, c++, wins.reduce((n, w) => n + (p.inst[u.label + '|' + w] || []).length, 0) || '', z(TS.mid));
    let any = 0; comps.forEach((k, j) => { const v = did.has(u.label + '|' + k); if (v) any = 1; put(r, c0 + j, v ? 1 : '', z(TS.mid)); });
    put(r, cAny, { t: 'n', v: any, f: `IF(SUM(${colName(c0)}${r + 1}:${colName(cE)}${r + 1})>0,1,0)` }, z(TS.bold));
    if (UC.lines(u) > 1) heights[r] = { hpt: 13 * UC.lines(u) + 2 };
  });
  const sum = c => { const cl = colName(c); let v = 0; for (let r = R0_; r <= last; r++) { const x = G.ws[cl + (r + 1)]; if (x && x.t === 'n') v += x.v; } put(tr, c, { t: 'n', v, f: `SUM(${cl}${R0_ + 1}:${cl}${last + 1})` }, TS.total); };
  for (let c = 0; c < cG; c++) if (wins.length && c === cG - 1) sum(c); else put(tr, c, c === 1 ? 'TOTAL' : '', TS.total);
  for (let c = c0; c <= cE; c++) sum(c); sum(cAny);
  const ws = G.done(); box(ws, H - 1, c0, H - 1, cE);
  for (const [a, b] of [[0, cG - 1], [c0, cE], [cAny, cAny]]) { box(ws, H, a, H, b); box(ws, R0_, a, last, b); box(ws, tr, a, tr, b); }
  ws['!merges'] = cE > c0 ? [{ s: { r: H - 1, c: c0 }, e: { r: H - 1, c: cE } }] : []; ws['!rows'] = heights;
  ws['!cols'] = [...lead.map(([, w]) => ({ wch: w })), { wch: 1.3 }, ...comps.map(c => ({ wch: Math.min(25, Math.max(9, headOf(c).length + 3)) })), { wch: 1.3 }, { wch: 26 }];
  return { ws, fin: { freeze: [R0_, 2], print: { titles: [H - 1, H] }, cf: [{ ref: `${colName(c0)}${R0_ + 1}:${colName(cE)}${last + 1}`, rules: [['one', '=1']] }] } };
}

const MATRIX = 'DATA SET';   // the sheet's name in the firm's testing summaries
function matrixSheet(M, X, pages) {
  const { p } = X, G = grid(), { put } = G, merges = [], heights = [], did = activity(M), UC = unitColumns(X), ref = new Map(X.inOrder.map((u, i) => [u, i + 1]));
  const units = X.inOrder.filter(u => p.components.some(c => did.has(u.label + '|' + c))), groups = [];
  for (const c of p.components) { const ds = p.defects.filter(d => d.component === c && !X.typed(d)); if (ds.length) groups.push({ c, ds, hue: HUES[groups.length % HUES.length] }); }
  const lead = [['Ref #', 6.7], ...UC.cols, ['Visit', 25]], c0 = lead.length, cV = c0 - 1, W = 21.3;
  const B = 4, T = B + 3, HD = T + 3, R0_ = HD + 1, last = R0_ + Math.max(units.length, 1) - 1;   // component, code, defect; three totals; unit headings
  put(0, 0, `${p.number}${p.name ? ' ' + p.name : ''} – Defect Matrix`, TS.title); heights[0] = { hpt: 20 };
  put(1, 0, 'Units with any activity (from the SUMMARY).  Photo # (links to the photo) = defect observed;  1 = defect observed, no photo linked;  0 = no defect;  NA = condition does not exist;  NR = exists but not recordable.  Windows, doors and decks: any defective item makes the unit defective; hover for which items.', TS.sub);
  put(2, 0, `Yellow = the inspectors disagree and it isn’t settled yet.${M.meta.reviewed ? '  Blue outline = changed in the office review.' : ''}`, TS.sub);
  put(B + 1, cV, 'Code', TS.soft); put(B + 2, cV, 'Defect', TS.soft); ['Units defective', 'Units observed (1 + 0)', '% defective'].forEach((t, i) => put(T + i, cV, t, TS.side));
  lead.forEach(([t], c) => put(HD, c, t, TS.head));
  units.forEach((u, i) => {
    const r = R0_ + i, note = UC.note(u); let c = 0; put(r, c++, ref.get(u), TS.mid); UC.cols.forEach(([, , f], k) => put(r, c++, f(u), TS.left, k ? null : { note })); put(r, c, visitOf(u), TS.mid);
    heights[r] = { hpt: Math.max(30, 13 * UC.lines(u) + 4) };
  });
  // a cell with a photo number is any text other than NA or NR (projects that didn't use the app have other file names)
  const tally = (rg, vis) => { const on = vis ? `(LEN(${vis})>0)*` : ''; return {   // vis: only the units with a visit
    photo: `SUMPRODUCT(${on}ISTEXT(${rg})*(LEN(${rg})>0)*(${rg}<>"NA")*(${rg}<>"NR"))`, one: `SUMPRODUCT(${on}ISNUMBER(${rg})*(${rg}=1))`, zero: `SUMPRODUCT(${on}ISNUMBER(${rg})*(${rg}=0))` }; };
  let c = c0, tall = 2; const cols = [];
  for (const g of groups) {
    const hue = sz => ({ font: { name: FONT, sz, bold: true }, fill: TS.fill(g.hue), alignment: TS.mid.alignment, border: TS.border }), num = { ...TS.cell, fill: TS.fill('FFFFFF') };
    g.from = c;
    for (const d of g.ds) {
      const cl = colName(c), rg = `${cl}${R0_ + 1}:${cl}${last + 1}`; let bad = 0, seen = 0, badS = 0, seenS = 0, noPh = 0, yes = 0, conf = 0;
      units.forEach((u, i) => {
        const r = R0_ + i, x = X.appliesTo(u, d.component) ? cellFor(X, u.label, d) : null;
        const blank = did.has(u.label + '|' + d.component) ? TS.cell : TS.none;   // grey = that component wasn't inspected at the unit
        if (!x) { put(r, c, '', blank); return; }
        const note = cellNote(X, x, d), hit = x.value === '1' && x.photos.length;
        let s = hit ? TS.link : x.value === '' ? blank : TS.cell, o = { note };
        const v = hit ? twoLines(x.photos[0].name) : x.value === '1' ? 1 : x.value === '0' ? 0 : x.value, sc = visitOf(u) ? 1 : 0;
        if (x.value === '1') { bad++; seen++; badS += sc; seenS += sc; if (!x.photos.length) noPh++; else if (x.photos.some(ph => ph.confirmed)) yes++; } else if (x.value === '0') { seen++; seenS += sc; }
        if (x.conflict) conf++;
        if (hit && x.photos.filter(ph => ph.path).length > 1) { const f = pageName(u.label, d); pages.set(f, () => viewerPage(p, u.label, d, x)); o = { note, link: PV_DIR + '/' + f, tip: `Open all ${x.photos.length} photos` }; }
        else if (hit) o = { note, link: (x.photos.find(ph => ph.path) || {}).path, tip: x.photos[0].name };
        if (x.conflict) s = { ...s, fill: ST.conflict.fill, border: ST.conflict.border };
        else if (x.office) { const L = line('medium', '2F75B5'); s = { ...s, border: { top: L, bottom: L, left: L, right: L } }; }
        put(r, c, v, s, o);
      });
      put(B, c, c === g.from ? g.c.toUpperCase() : '', hue(10)); put(B + 1, c, d.code || '', hue(9));
      const label = d.label + (d.added ? ' (added on site)' : ''); put(B + 2, c, label, { ...hue(9), font: { name: FONT, sz: 9 } }); tall = Math.max(tall, linesFor(label, W));
      put(T, c, { t: 'n', v: bad, f: `${tally(rg).one}+${tally(rg).photo}` }, { ...TS.total, font: { name: FONT, sz: 9, bold: true } });
      put(T + 1, c, { t: 'n', v: seen, f: `${cl}${T + 1}+${tally(rg).zero}` }, num);
      put(T + 2, c, seen ? { t: 'n', v: bad / seen, f: `IF(${cl}${T + 2}=0,"",${cl}${T + 1}/${cl}${T + 2})`, z: '0%' } : { t: 's', v: '', f: `IF(${cl}${T + 2}=0,"",${cl}${T + 1}/${cl}${T + 2})`, z: '0%' }, num);
      put(HD, c, '', TS.head); cols.push({ d, cl, bad, seen, badS, seenS, noPh, yes, conf }); c++;
    }
    g.to = c - 1; if (g.to > g.from) merges.push({ s: { r: B, c: g.from }, e: { r: B, c: g.to } });
  }
  heights[B] = { hpt: 24 }; heights[B + 2] = { hpt: Math.max(40, 12 * Math.min(tall, 12) + 6) }; heights[HD] = { hpt: 18 };
  const ws = G.done(); box(ws, HD, 0, HD, c0 - 1); if (units.length) box(ws, R0_, 0, last, c0 - 1);
  for (const g of groups) { for (let r = B; r < T; r++) box(ws, r, g.from, r, g.to); box(ws, T, g.from, T + 2, g.to); box(ws, HD, g.from, HD, g.to); }
  if (units.length && c > c0) box(ws, R0_, c0, last, c - 1);
  ws['!merges'] = merges; ws['!rows'] = heights; ws['!cols'] = [...lead.map(([, w]) => ({ wch: w })), ...Array.from({ length: c - c0 }, () => ({ wch: W }))];
  return { ws, mx: { cols, vis: colName(cV), t: T, r0: R0_ + 1, r1: last + 1, tally }, fin: { freeze: [R0_, c0], print: { titles: [B, HD], cols: [0, 1], paper: 17 }, cf: c > c0 && units.length ? [{ ref: `${colName(c0)}${R0_ + 1}:${colName(c - 1)}${last + 1}`, rules: [['na', '="NA"'], ['nr', '="NR"'], ['bad', '=1'], ['ok', '=0'], ['bad', 'text']] }] : [] } };
}
// The hover note: who recorded what, each window or door, the other photos, and what the office decided.
// photos the matrix of a project names, when their files were never found
const notFound = o => (o.lost || []).length ? `The photo named in the matrix wasn’t found: ${o.lost.map(ph => shortNo(ph.name)).join(', ')}` : '';
function cellNote(X, x, d) {
  const out = x.photos.length > 1 ? [`${x.photos.length} photos prove this defect${x.photos.filter(ph => ph.path).length > 1 ? ': click to see them all' : ''}.`] : [], rest = [];
  for (const o of x.L) {
    const it = itemOfObs(X, o, d), n = (o.notes || '').trim(), says = (o.parties || []).map(z => `${z.by} ${z.v}`).join(', ');
    if (it) out.push(`${it}: ${o.value || (o.conflict ? 'conflict: ' + says : 'no result')}${o.value === '1' && o.photos.length ? `  (photo ${o.photos.map(ph => shortNo(ph.name).split(' ').pop()).join(', ')})` : ''}${n ? ' – ' + n : ''}`);
    else { if (o.conflict === 'Unresolved') out.push('Conflict: ' + says); if (n) rest.push('Notes: ' + n); }
    if (notFound(o)) rest.push(notFound(o));
    if (o.office && o.office.applied) rest.push(`${it ? it + ': o' : 'O'}ffice (${o.office.by}, ${dotDate(o.office.t)}): ${o.office.from || 'blank'} changed to ${o.office.to}`);
    if (o.office && o.office.question) rest.push(`Open question (${o.office.question.by}): ${o.office.question.text.replace(/^Question: /, '')}`);
  }
  return [...out, ...rest].join('\n');
}

/* ---------------- counts, and the defects no photo supports ----------------
   The numbers a report quotes: "exists at N of M units", for the units on the schedule and the others separately, each
   traceable to the photos in the defect matrix. Live formulas on the DATA SET sheet, so they can't drift from it. */
function countsSheet(M, X, mx) {
  const { p } = X, G = grid(), { put } = G, H = 3, R0_ = H + 2;
  put(0, 0, `${p.number}${p.name ? '  ' + p.name : ''}`, SX.title);
  put(1, 0, 'Counts by unit for each condition, taken from the DATA SET sheet. A unit counts once, however many windows, doors or photos. “Confirmed” = the office review says a photo proves it. “Scheduled” = units with an entry in the Visit column.', SX.sub);
  const groups = [['Condition', 0, 2], ['Scheduled units', 3, 5], ['Other units', 6, 8], ['All units', 9, 11], ['Defective units, by support', 12, 14], ['', 15, 15]];
  const heads = ['Component', 'Code', 'Condition', 'Defective', 'Observed', '%', 'Defective', 'Observed', '%', 'Defective', 'Observed', '%', 'Photo confirmed', 'Photo not checked yet', 'No supporting photo', 'Conflicts not resolved'];
  const merges = groups.filter(([, a, b]) => b > a).map(([, a, b]) => ({ s: { r: H, c: a }, e: { r: H, c: b } }));
  groups.forEach(([t, a, b]) => { for (let c = a; c <= b; c++) put(H, c, c === a ? t : '', SX.head); });
  const sub = with_(SX.total, { alignment: { ...SX.total.alignment, wrapText: true } }); heads.forEach((t, c) => put(H + 1, c, t, sub));
  const q = `'${MATRIX}'!`, heights = [{ hpt: 21 }]; heights[H + 1] = { hpt: 40 };
  mx.cols.forEach(({ d, cl, bad, seen, badS, seenS, noPh, yes, conf }, i) => {
    const r = R0_ + i, e = r + 1, rg = `${q}$${cl}$${mx.r0}:$${cl}$${mx.r1}`, vis = `${q}$${mx.vis}$${mx.r0}:$${mx.vis}$${mx.r1}`;
    const n = (c, v, f) => put(r, c, { t: 'n', v, f }, SX.mid);
    put(r, 0, d.component, SX.cell); put(r, 1, d.code || '', SX.mid); put(r, 2, d.label, SX.cell); heights[r] = { hpt: 12 * linesFor(d.label, 48) + 4 };
    n(3, badS, `${mx.tally(rg, vis).one}+${mx.tally(rg, vis).photo}`); n(4, seenS, `D${e}+${mx.tally(rg, vis).zero}`);
    n(6, bad - badS, `J${e}-D${e}`); n(7, seen - seenS, `K${e}-E${e}`);
    n(9, bad, `${q}${cl}${mx.t + 1}`); n(10, seen, `${q}${cl}${mx.t + 2}`);
    for (const [c, a, b, x, y] of [[5, 'D', 'E', badS, seenS], [8, 'G', 'H', bad - badS, seen - seenS], [11, 'J', 'K', bad, seen]]) put(r, c, { t: 'n', v: y ? x / y : 0, f: `IF(${b}${e}=0,0,${a}${e}/${b}${e})`, z: '0%' }, SX.mid);
    put(r, 12, yes, SX.mid); n(13, bad - noPh - yes, `${mx.tally(rg).photo}-M${e}`); n(14, noPh, mx.tally(rg).one); put(r, 15, conf, SX.mid);
  });
  const last = Math.max(R0_, R0_ + mx.cols.length - 1), ws = G.done();
  for (const [, a, b] of groups) { box(ws, H, a, H + 1, b); if (mx.cols.length) box(ws, R0_, a, last, b); }
  ws['!merges'] = merges; ws['!rows'] = heights; ws['!cols'] = [18, 8, 48, 10, 10, 7, 10, 10, 7, 10, 10, 7, 12, 12, 12, 13].map(w => ({ wch: w }));
  ws['!autofilter'] = { ref: `A${H + 2}:P${last + 1}` };
  return { ws, fin: { freeze: [R0_, 3], print: { titles: [H, H + 1] }, cf: mx.cols.length ? [{ ref: `O${R0_ + 1}:P${last + 1}`, rules: [['bad', '>0']] }] : [] } };
}
const whyNoPhoto = o => [(o.rejected || []).length ? `Office review: ${o.rejected.map(ph => shortNo(ph.name)).join(', ')} doesn’t support it` : '', notFound(o)].filter(Boolean).join('. ') || 'No photo linked';
function noPhotoSheet(M, X) {
  const rows = [['Unit', 'Address / description', 'Component', 'Item', 'Code', 'Condition', 'Recorded by', 'Notes', 'Why']], uPos = new Map(X.inOrder.map((u, i) => [u.label, i])), dPos = new Map(X.p.defects.map((d, i) => [d.id, i])), unit = new Map(X.p.units.map(u => [u.label, u]));
  const list = M.obs.filter(o => !o.general && o.value === '1' && !o.photos.length && X.defMap.has(splitCid(o.defectId).base))
    .sort((a, b) => (uPos.get(a.unit) ?? 1e9) - (uPos.get(b.unit) ?? 1e9) || (dPos.get(splitCid(a.defectId).base) ?? 0) - (dPos.get(splitCid(b.defectId).base) ?? 0));
  for (const o of list) {
    const d = X.defMap.get(splitCid(o.defectId).base), u = unit.get(o.unit) || {};
    rows.push([o.unit, u.desc || '', d.component, itemOfObs(X, o, d), d.code || '', d.label, o.recordedBy || (o.office ? 'Office' : ''), o.notes || '', whyNoPhoto(o)]);
  }
  if (!list.length) rows.push(['', 'Every defect recorded has a supporting photo.', '', '', '', '', '', '', '']);
  const ws = XLSX.utils.aoa_to_sheet(capCells(rows));
  ws['!cols'] = [13, 28, 18, 14, 8, 48, 14, 40, 34].map(w => ({ wch: w })); ws['!autofilter'] = { ref: `A1:I${Math.max(rows.length, 2)}` };
  for (let i = 1; i < rows.length; i++) styleRow(ws, i, 9, SX.cell);
  return { ws, n: list.length };
}

/* ---------------- the finished workbook ---------------- */
// Returns { wb, fin, pages }: the workbook, what finishWorkbook() still has to add per sheet, and the photo viewer pages.
function buildCombinedWorkbook(M) {
  const wb = buildWorkbookFromModel(M), X = modelIndex(M), pages = new Map(), fin = {};
  const rename = (a, b) => { const i = wb.SheetNames.indexOf(a); if (i < 0) return; wb.SheetNames[i] = b; wb.Sheets[b] = wb.Sheets[a]; delete wb.Sheets[a]; };
  rename('Summary', 'Totals by Condition');                             // the name is needed for the new front sheet
  const addFront = (name, x) => { wb.Sheets[name] = x.ws; wb.SheetNames.unshift(name); fin[name] = x.fin; };
  const mat = matrixSheet(M, X, pages), np = noPhotoSheet(M, X);
  wb.Sheets['Defects Without Photo'] = np.ws; wb.SheetNames.push('Defects Without Photo');
  addFront('COUNTS', countsSheet(M, X, mat.mx)); addFront('DATA SET', mat); addFront('SUMMARY', unitsSheet(M, X));
  const order = ['SUMMARY', 'DATA SET', 'COUNTS', 'Defects Without Photo', 'Conflicts', 'Totals by Condition'];
  wb.SheetNames = [...order.filter(n => wb.Sheets[n]), ...wb.SheetNames.filter(n => !order.includes(n))];
  // headings on the detail sheets
  for (const n of wb.SheetNames) {
    if (fin[n] || n === 'About') continue;
    const ws = wb.Sheets[n], isM = / Matrix$/.test(n), rg = XLSX.utils.decode_range(ws['!ref']), hr = isM ? 2 : 1;
    for (let r = 0; r < hr; r++) for (let c = 0; c <= rg.e.c; c++) { const a = XLSX.utils.encode_cell({ r, c }); if (!ws[a]) ws[a] = { t: 's', v: '' }; ws[a].s = SX.head; }
    ws['!rows'] = ws['!rows'] || [];
    let tall = 1; for (let c = 0; c <= rg.e.c; c++) { const w = ((ws['!cols'] || [])[c] || {}).wch || 9, x = ws[XLSX.utils.encode_cell({ r: hr - 1, c })]; tall = Math.max(tall, linesFor(x.v, w)); }
    ws['!rows'][hr - 1] = { hpt: 12 * Math.min(tall, 14) + 5 };
    fin[n] = { freeze: [hr, isM ? 1 : n === 'Observations' ? 2 : 0], print: { titles: [0, hr - 1] } };
  }
  // cells the office changed, on the unit and item matrices too
  const ob = wb.Sheets.Observations;
  if (ob && M.meta.reviewed) {
    const hdr = XLSX.utils.sheet_to_json(ob, { header: 1, range: 0 })[0], oc = hdr.indexOf('Office review'), rc = hdr.indexOf('Result / answer'), rg = XLSX.utils.decode_range(ob['!ref']);
    for (let r = 1; r <= rg.e.r; r++) { const x = ob[XLSX.utils.encode_cell({ r, c: oc })]; if (x && /^Changed/.test(x.v)) for (const c of [rc, oc]) { const a = XLSX.utils.encode_cell({ r, c }); if (!ob[a]) ob[a] = { t: 's', v: '' }; ob[a].s = { ...(ob[a].s || {}), fill: SX.office }; } }
  }
  wb.Props = { Title: `${M.project.number} Combined Defects`, Author: 'Site Defects' };
  return { wb, fin, pages, noPhoto: np.n };
}

// Adds what the spreadsheet library can't write: frozen headings, cell colours that follow the values, print settings.
const DXF = {
  bad: '<dxf><fill><patternFill><bgColor rgb="FFFFC7CE"/></patternFill></fill></dxf>',
  ok: '<dxf><font><color rgb="FF375623"/></font><fill><patternFill><bgColor rgb="FFE2EFDA"/></patternFill></fill></dxf>',
  na: '<dxf><font><color rgb="FFA6A6A6"/></font></dxf>',
  nr: '<dxf><font><color rgb="FFC65911"/></font><fill><patternFill><bgColor rgb="FFFCE4D6"/></patternFill></fill></dxf>',
  one: '<dxf><font><color rgb="FF1F5C4A"/></font><fill><patternFill><bgColor rgb="FFC6E0B4"/></patternFill></fill></dxf>',
};
const DXF_AT = Object.fromEntries(Object.keys(DXF).map((k, i) => [k, i]));
async function finishWorkbook(wb, fin) {
  // repeated headings when printing are named ranges, which the library does write
  wb.Workbook = wb.Workbook || {}; wb.Workbook.Names = wb.Workbook.Names || [];
  wb.SheetNames.forEach((n, i) => { const f = fin[n]; if (!f || !f.print) return; const q = `'${n.replace(/'/g, "''")}'!`, t = f.print.titles, c = f.print.cols;
    wb.Workbook.Names.push({ Name: '_xlnm.Print_Titles', Sheet: i, Ref: (c ? `${q}$${colName(c[0])}:$${colName(c[1])},` : '') + `${q}$${t[0] + 1}:$${t[1] + 1}` }); });
  const zip = await JSZip.loadAsync(XLSX.write(wb, { bookType: 'xlsx', type: 'array', compression: false }));
  const x = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  for (let i = 0; i < wb.SheetNames.length; i++) {
    const f = fin[wb.SheetNames[i]], path = `xl/worksheets/sheet${i + 1}.xml`; if (!f || !zip.file(path)) continue;
    let s = await zip.file(path).async('string');
    const [r, c] = f.freeze || [0, 0];
    if (r || c) {
      const tl = colName(c) + (r + 1), pane = r && c ? 'bottomRight' : r ? 'bottomLeft' : 'topRight';
      const view = `<sheetViews><sheetView${i === 0 ? ' tabSelected="1"' : ''} workbookViewId="0"${f.print && f.print.paper ? ' zoomScale="85"' : ''}><pane${c ? ` xSplit="${c}"` : ''}${r ? ` ySplit="${r}"` : ''} topLeftCell="${tl}" activePane="${pane}" state="frozen"/><selection pane="${pane}" activeCell="${tl}" sqref="${tl}"/></sheetView></sheetViews>`;
      s = /<sheetViews>[\s\S]*?<\/sheetViews>/.test(s) ? s.replace(/<sheetViews>[\s\S]*?<\/sheetViews>/, view) : s.replace(/(<dimension [^>]*\/>)/, '$1' + view);
    }
    if (f.cf && f.cf.length) {
      let pr = 1;
      const cf = f.cf.map(b => { const a = b.ref.split(':')[0]; return `<conditionalFormatting sqref="${b.ref}">` + b.rules.map(([k, op]) => { const fx = op === 'text' ? `AND(ISTEXT(${a}),LEN(${a})>0)` : /^[=>]\d/.test(op) ? `AND(ISNUMBER(${a}),${a}${op})` : `${a}${op}`; return `<cfRule type="expression" dxfId="${DXF_AT[k]}" priority="${pr++}" stopIfTrue="1"><formula>${x(fx)}</formula></cfRule>`; }).join('') + '</conditionalFormatting>'; }).join('');
      // after the merged cells, before links and page settings (the order the file format requires)
      const at = ['<dataValidations', '<hyperlinks', '<printOptions', '<pageMargins', '<pageSetup', '<headerFooter', '<ignoredErrors', '<drawing', '<legacyDrawing', '</worksheet>'].map(t => s.indexOf(t)).filter(j => j >= 0).sort((a, b) => a - b)[0];
      s = s.slice(0, at) + cf + s.slice(at);
    }
    if (f.print) {
      s = f.print.scale || /<sheetPr[\s>/]/.test(s) ? s : s.replace(/(<worksheet[^>]*>)/, '$1<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>');
      const setup = `<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.3" footer="0.3"/><pageSetup${f.print.paper ? ` paperSize="${f.print.paper}"` : ''} orientation="${f.print.portrait ? 'portrait' : 'landscape'}"${f.print.scale ? ` scale="${f.print.scale}"` : ` fitToWidth="${f.print.paper ? 0 : 1}" fitToHeight="0"`}/><headerFooter><oddFooter>&amp;L&amp;A&amp;RPage &amp;P of &amp;N</oddFooter></headerFooter>`;
      s = s.replace(/<pageMargins[^>]*\/>/, '');
      const at = ['<rowBreaks', '<ignoredErrors', '<drawing', '<legacyDrawing', '</worksheet>'].map(t => s.indexOf(t)).filter(j => j >= 0).sort((a, b) => a - b)[0];
      s = s.slice(0, at) + setup + s.slice(at);
    }
    zip.file(path, s);
  }
  let st = await zip.file('xl/styles.xml').async('string');
  const all = `<dxfs count="${Object.keys(DXF).length}">${Object.values(DXF).join('')}</dxfs>`;
  st = /<dxfs[^>]*\/>/.test(st) ? st.replace(/<dxfs[^>]*\/>/, all) : /<dxfs[\s\S]*?<\/dxfs>/.test(st) ? st.replace(/<dxfs[\s\S]*?<\/dxfs>/, all) : st.replace(/(<\/cellStyles>)/, '$1' + all);
  zip.file('xl/styles.xml', st);
  return zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 5 }, mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}
