/* Site Defects – Report page (PC, 1.20.0). Reads a combined project folder and makes two files in it:
   - "<project> Report Draft <date>.docx": each defect with its body photos, locations and counts, then the photo album.
   - "<project> Photo Matrix <date>.xlsx": every supporting photo, units down the side and defects across the top (11x17).
   The results come from the same code as the combined spreadsheet, so the counts are the same numbers.
   Never changes or replaces anything that's already in the folder, and nothing is uploaded anywhere. */
'use strict';
const $ = s => document.querySelector(s);
const E = { dir: null, away: '', photos: null, M: null, X: null, office: null, cols: [], plan: null, combinedAt: 0 };
const say = (t, cls) => { const el = $('#msg'); el.textContent = t; el.className = cls || ''; };
const plural = (n, w) => `${n.toLocaleString('en-US')} ${w}${n === 1 ? '' : 's'}`;
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* ---------------- reading the project ---------------- */
async function openProject(dir) {
  say('Reading the project…');
  const { keep } = pickSheets(await listSheets(dir)), sheets = keep.filter(s => s.data);
  if (!sheets.length) throw new Error('No inspector spreadsheets in that folder. Choose the project folder itself, the one named “… Inspection”, after running Combine.');
  const newest = [...sheets].sort((a, b) => b.at - a.at)[0], combined = `${safeName(newest.data.project.number)} Combined Defects.xlsx`;
  const office = officeState(await readReviewEvents(dir)), res = await previousResolutions(dir, combined);
  const M = buildCombinedModel(sheets, res, Date.now(), office), X = modelIndex(M), f = await fileIfExists(dir, combined);
  // the counts are the ones on the COUNTS sheet of the combined spreadsheet: worked out by the same code
  const cols = matrixSheet(M, X, new Map()).mx.cols;
  const apart = sheets.find(s => s.data.photoDir);
  Object.assign(E, { dir, away: apart ? apart.data.photoDir : '', photos: null, M, X, office, cols, combinedAt: f ? f.lastModified : 0 });
  E.newestInput = Math.max(newest.at, ...[...office.rev.values()].map(r => r.t), ...[...office.move.values()].map(m => m.t));
}

/* ---------------- what goes where ---------------- */
const isPicture = n => !/\.(mov|mp4|m4v|hei[cf])$/i.test(n);   // by what it isn't: photo names from a matrix often have no extension
const photoRef = name => { const m = shortNo(name).match(/(\d{4}-\d{2}-\d{2}) (\S+) (\S+)$/); return m ? `${m[1]} ${m[2]} ${m[3]}` : shortNo(name); };
function placeOf(unit) {
  const u = E.M.project.units.find(x => x.label === unit) || { label: unit, desc: '' };
  const l = E.X.isB(u) || /^(unit|bldg|building)\b/i.test(unit) ? unit : `Unit ${unit}`;
  return { long: u.desc ? `${u.desc} – ${l}` : l, short: u.desc ? `${l}, ${u.desc}` : l };
}
function makePlan({ fill, target }) {
  const { M, X, office } = E, off = id => (office.pursue.get(id) || {}).v === 'no';
  const all = E.cols.filter(c => c.bad), secs = all.filter(c => !off(c.d.id)).map(c => ({ ...c, id: c.d.id, body: [], album: [], units: [] }));
  const secOf = new Map(secs.map(s => [s.id, s])), proves = new Map();   // photo -> the report's conditions it proves
  for (const s of secs) for (const u of X.inOrder) {
    const x = X.appliesTo(u, s.d.component) ? cellFor(X, u.label, s.d) : null; if (!x || x.value !== '1') continue;
    s.units.push({ u, x, items: x.L.filter(o => o.value === '1').map(o => itemOfObs(X, o, s.d)).filter(Boolean) });
    for (const ph of x.photos) { if (!proves.has(ph.name)) proves.set(ph.name, []); if (!proves.get(ph.name).includes(s)) proves.get(ph.name).push(s); }
  }
  const byName = new Map(M.photos.map(p => [p.name, p])), used = new Set(), general = [], skipped = [];
  const order = new Map(X.inOrder.map((u, i) => [u.label, i])), sorted = L => L.sort((a, b) => (order.get(a.unit) ?? 1e9) - (order.get(b.unit) ?? 1e9) || (a.name < b.name ? -1 : 1));
  for (const [name, on] of office.pick) {
    if (!on) continue;
    const ph = byName.get(name), s = (proves.get(name) || [])[0];
    if (!ph || ph.dt) { skipped.push(`${name}: not in the project’s spreadsheets`); continue; }
    if (ph.lost) { skipped.push(`${name}: named in the matrix, but its file was never found`); continue; }
    if (!isPicture(name)) { skipped.push(`${name}: a video or HEIC file, which can’t go in the document`); continue; }
    if (s) { s[on].push(ph); used.add(name); continue; }
    const ids = (ph.defectIds || []).map(id => splitCid(id).base);
    if (ids.some(id => office.pursue.has(id) && off(id))) { skipped.push(`${name}: its condition is marked not worth pursuing`); continue; }
    if ((ph.rejected || []).length) { skipped.push(`${name}: the review says it doesn’t support its condition`); continue; }
    general.push(ph); used.add(name);
  }
  const picked = used.size; let added = 0;
  if (fill) {
    // photos nobody picked, best first: confirmed ones, then scheduled units, then visit order
    const pool = new Map(secs.map(s => [s, s.units.flatMap(({ u, x }) => x.photos.filter(p => isPicture(p.name)).map((p, i) => ({ p: byName.get(p.name) || p, rank: (p.confirmed ? 0 : 4) + (visitOf(u) ? 0 : 2) + (i ? 1 : 0) }))).filter(({ p }) => p.path || p.file).sort((a, b) => a.rank - b.rank).map(x => x.p)]));
    const nextOf = s => { const L = pool.get(s); while (L.length) { const p = L.shift(); if (!used.has(p.name)) return p; } return null; };
    for (const s of secs) if (!s.body.length) { const p = nextOf(s); if (p) { s.body.push(p); used.add(p.name); added++; } }
    for (let more = true; more && used.size < target;) { more = false; for (const s of secs) { if (used.size >= target) break; const p = nextOf(s); if (p) { s.album.push(p); used.add(p.name); added++; more = true; } } }
  }
  for (const s of secs) { sorted(s.body); sorted(s.album); }
  sorted(general);
  // album order follows the report; one number per photo, and every condition it proves can refer to it
  const album = [...secs.flatMap(s => s.album.map(ph => ({ ph, s }))), ...general.map(ph => ({ ph, s: null }))];
  secs.forEach(s => { s.refs = album.map((a, i) => (proves.get(a.ph.name) || []).includes(s) ? i + 1 : 0).filter(Boolean); });
  return { secs, album, skipped, picked, added, body: secs.reduce((n, s) => n + s.body.length, 0), dropped: all.filter(c => off(c.d.id)) };
}
function openItems() {
  const { M, X, office } = E, D = E.plan, L = [], defect = o => { const d = X.defMap.get(splitCid(o.defectId).base); return d ? `${d.code ? d.code + ' ' : ''}${d.label}` : o.defectId; };
  const list = (title, rows, why) => { if (rows.length) L.push({ title: `${title}: ${rows.length.toLocaleString('en-US')}`, why, rows }); };
  const inReport = o => D.secs.some(s => s.id === splitCid(o.defectId).base);
  if (!E.combinedAt || E.combinedAt < E.newestInput) L.push({ title: 'Run Combine first', why: 'There are newer results or review decisions than the combined spreadsheet. The report would use them, so its counts could differ from the spreadsheet until Combine has run.', rows: [] });
  list('Conflicts not resolved', M.conflicts.filter(c => c.status === 'Unresolved').map(c => `${c.unit} · ${defect(c)}: ${c.entries.map(e => `${e.by} ${e.v}`).join(', ')}`), 'These results are blank, so they aren’t in any count.');
  list('Photos filed in two places', M.photoConflicts.map(c => c.name), 'The office moved them and a later export disagrees: see the Conflicts sheet.');
  list('Defects with no supporting photo', M.obs.filter(o => !o.general && o.value === '1' && !o.photos.length && inReport(o)).map(o => { const it = itemOfObs(X, o, X.defMap.get(splitCid(o.defectId).base)); return `${o.unit}${it ? ' · ' + it : ''} · ${defect(o)}`; }), 'They’re in the counts. Add a photo, or change the result in the review.');
  const nc = D.secs.map(s => [s, s.bad - s.noPh - s.yes]).filter(([, n]) => n);
  if (nc.length) L.push({ title: `Defective units whose photo hasn’t been checked: ${nc.reduce((n, [, k]) => n + k, 0).toLocaleString('en-US')}`, why: 'Nobody has said yet, in the photo viewer, whether the photo supports the count.', rows: nc.map(([s, n]) => `${s.d.code || ''} ${s.d.label}: ${plural(n, 'unit')}`) });
  list('Open questions from the review', M.obs.filter(o => o.office && o.office.question).map(o => `${o.unit} · ${defect(o)}: ${o.office.question.text.replace(/^Question: /, '')}`), '');
  list('Corrections not finished', [...office.fix.values()].filter(f => f.st !== 'closed').map(f => `${f.to || ''}: ${f.p || String(f.key || '').replace('|', ' · ')} ${f.text || ''}`), 'Asked for in the photo viewer and not closed yet.');
  list('Conditions left out of the report', D.dropped.map(c => `${c.d.code || ''} ${c.d.label}: defective at ${c.bad} of ${c.seen}`), 'Marked not worth pursuing in the review. They stay in the combined spreadsheet.');
  list('Picked photos left out', D.skipped, '');
  return L;
}

/* ---------------- photos ---------------- */
// the file, wherever it is: by its recorded place, or by name if it has been moved since
let WHERE = null;
async function fileAt(dir, path) { const s = path.split('/'); let d = dir; for (const x of s.slice(0, -1)) d = await d.getDirectoryHandle(x); return (await d.getFileHandle(s[s.length - 1])).getFile(); }
// a page produced for litigation (a PDF named by its Bates number) holds the photo as an ordinary JPEG: the largest one on the page
async function pagePhoto(file) {
  const b = new Uint8Array(await file.arrayBuffer()), txt = new TextDecoder('latin1').decode(b); let best = null;
  for (const m of txt.matchAll(/\/DCTDecode/g)) {
    const s = txt.indexOf('stream', m.index), e = s < 0 ? -1 : txt.indexOf('endstream', s); if (e < 0 || txt.slice(m.index, s).includes('endobj')) continue;
    let i = s + 6; while (i < e && !(b[i] === 0xFF && b[i + 1] === 0xD8)) i++;
    if (i < e && (!best || e - i > best[1] - best[0])) best = [i, e];
  }
  return best && new Blob([b.subarray(best[0], best[1])], { type: 'image/jpeg' });
}
async function photoFile(ph) {
  if (ph.away) { try { const f = ph.file && await fileAt(E.photos, ph.file); return f && /\.pdf$/i.test(ph.file) ? await pagePhoto(f) : f; } catch (_) { return null; } }
  try { return await fileAt(E.dir, ph.path); } catch (_) {}
  if (!ph.path || !/^Photos\//.test(ph.path)) return null;   // not in the folder, or a project whose photos didn't come from the app
  if (!WHERE) { WHERE = new Map(); const walk = async d => { for await (const [n, h] of d.entries()) if (h.kind === 'directory') await walk(h); else WHERE.set(n, h); }; try { await walk(await E.dir.getDirectoryHandle('Photos')); } catch (_) {} }
  const h = WHERE.get(ph.name); return h ? h.getFile() : null;
}
// turned upright and made small enough for a document (print quality at the size it's shown)
async function picture(ph, longest) {
  const f = await photoFile(ph); if (!f || !f.size) return null;
  let bmp; try { bmp = await createImageBitmap(f, { imageOrientation: 'from-image' }); } catch (_) { return null; }
  const k = Math.min(1, longest / Math.max(bmp.width, bmp.height)), w = Math.round(bmp.width * k), h = Math.round(bmp.height * k), c = new OffscreenCanvas(w, h), g = c.getContext('2d');
  g.imageSmoothingQuality = 'high'; g.drawImage(bmp, 0, 0, w, h); bmp.close();
  return { blob: await c.convertToBlob({ type: 'image/jpeg', quality: .82 }), w, h };
}

/* ---------------- the Word draft ---------------- */
const pct = (a, b) => b ? Math.round(100 * a / b) + '%' : '0%';
const ranges = L => { const out = []; for (const n of L) { const l = out[out.length - 1]; if (l && n === l[1] + 1) l[1] = n; else out.push([n, n]); } return out; };
async function makeWord(opts, tick) {
  const { M } = E, P = E.plan, p = M.project, word = opts.random ? 'randomly selected' : 'scheduled';
  const D = Docx({ title: `${p.number} ${p.name || ''} – Visual inspection observations`, header: `${p.number}${p.name ? '  ' + p.name : ''}` }), missing = [];
  const todo = t => ({ t, todo: true }), cap = (ph, s) => E.office.cap.get(ph.name) || (s ? s.d.label : ph.component || '');
  // pictures are prepared a few at a time, ahead of being placed
  const jobs = new Map(), wanted = [...P.secs.flatMap(s => s.body.map(ph => [ph, 1400])), ...P.album.map(a => [a.ph, 1600])];
  let next = 0, done = 0;
  await Promise.all(Array.from({ length: 4 }, async () => { while (next < wanted.length) { const [ph, px] = wanted[next++]; jobs.set(ph.name, await picture(ph, px).catch(() => null)); tick(++done, wanted.length); } }));
  const place = (ph, w, h, s, o) => { const im = jobs.get(ph.name); if (im) D.image({ ...im, alt: `${cap(ph, s)}, ${placeOf(ph.unit).long}` }, w, h, o); else { missing.push(ph.name); D.p(todo(`[Photo not found in the ${E.away ? 'photo' : 'project'} folder: ${ph.name}]`), 'Picture', { keep: true, newPage: o && o.newPage }); } };

  D.p('Visual Inspection Observations', 'Title').p(`${p.number}${p.name ? '  ' + p.name : ''}`, 'Subtitle');
  D.p(todo('[Introduction: background, scope and dates of the inspections.]'));
  D.p(`The counts below are by unit: a unit is counted once for each condition, however many windows, doors or locations at that unit show it. “Observed” means the condition could be checked at that unit.`);
  let comp = null, fig = 0;
  for (const s of P.secs) {
    if (s.d.component !== comp) { comp = s.d.component; D.p(comp, 'Heading1'); }
    D.p(`${s.d.code ? s.d.code + '  ' : ''}${s.d.label}`, 'Heading2');
    D.p('Summary', 'Heading3').p(todo('[Describe the condition and why it matters.]'));
    for (const ph of s.body) { place(ph, 5.2, 3.7, s); fig++; D.p(['Figure ', D.number('Figure', fig, `fig_${fig}`), ` – ${photoRef(ph.name)}; ${placeOf(ph.unit).long} – ${cap(ph, s)}`], 'Caption'); }
    const byKind = E.X.isB(s.units.length ? s.units[0].u : {}) ? 'building' : 'unit', sch = s.units.filter(x => visitOf(x.u)), listed = s.seenS ? sch : s.units;
    D.p('Locations', 'Heading3');
    if (listed.length) { for (const { u, items } of listed) D.p(`${placeOf(u.label).short}${items.length ? ` (${items.join(', ')})` : ''}`, 'Locations'); }
    const oB = s.bad - s.badS, oS = s.seen - s.seenS, many = byKind + 's', of = (a, b, w) => `${a} of ${b} (${pct(a, b)}) ${w}`;
    D.p(!s.seenS ? `This condition exists at ${of(s.bad, s.seen, `${many} observed.`)}`
      : `${s.badS ? `This condition exists at ${of(s.badS, s.seenS, `${word} ${many} observed.`)}` : `This condition was not found at the ${s.seenS} ${word} ${many} observed.`}${oS ? ` ${s.badS || !oB ? 'It also exists' : 'It exists'} at ${of(oB, oS, `other ${many} observed`)}${oB ? `, which are listed in ${opts.appendix}` : ''}.` : ''}`, '', { gap: true });
    D.p('Resultant Damage', 'Heading3').p(todo('[Describe any damage.]'));
    D.p('Applicable Codes and Standards', 'Heading3').p(todo('[List the codes and standards.]'));
    if (s.refs.length) { const parts = ['Photos: ']; ranges(s.refs).forEach(([a, b], i) => { if (i) parts.push(', '); parts.push(D.field(`REF photo_${a} \\h`, a)); if (b > a) parts.push(' – ', D.field(`REF photo_${b} \\h`, b)); }); D.p(parts); }
  }
  if (P.album.length) {
    D.p('Illustrations', 'Heading1', { newPage: true, noNumber: true });
    P.album.forEach(({ ph, s }, i) => {
      place(ph, 6.5, 7.2, s, { newPage: i > 0 });
      D.p(['Photo ', D.number('Photo', i + 1, `photo_${i + 1}`), `: ${photoRef(ph.name)}; ${placeOf(ph.unit).long}`], 'Caption', { keep: true }).p(cap(ph, s), 'AlbumText');
    });
  }
  return { blob: await D.blob(), missing };
}

/* ---------------- the photo matrix ---------------- */
async function makeMatrix(opts) {
  const { M, X } = E, P = E.plan, p = M.project, G = grid(), { put } = G, merges = [], heights = [], groups = [];
  for (const s of P.secs) { const g = groups[groups.length - 1]; if (g && g.c === s.d.component) g.secs.push(s); else groups.push({ c: s.d.component, secs: [s] }); }
  const at = new Map(P.secs.map(s => [s, new Map(s.units.map(x => [x.u.label, x.x]))])), rows = X.inOrder.filter(u => P.secs.some(s => at.get(s).has(u.label)));
  const T = 6, R = T + 4, last = R + Math.max(rows.length, 1) - 1, GREY = with_(SX.mid, { fill: { patternType: 'solid', fgColor: { rgb: 'BFBFBF' } } });
  const plain = { font: { name: FONT, sz: 10, bold: true } }, d = new Date();
  put(1, 0, `Project No. ${p.number}${p.name ? '  ' + p.name : ''}`, plain); put(2, 0, 'Photo Matrix', { font: { name: FONT, sz: 14, bold: true } }); put(3, 0, d.toLocaleDateString('en-US', { day: 'numeric', month: 'long', year: 'numeric' }), plain); put(4, 0, opts.appendix.toUpperCase(), plain);
  if (P.secs.some(s => s.noPh)) put(4, 2, '1 = recorded on site without a photo', SX.sub);
  const head = with_(SX.head, {}), soft = with_(SX.total, { alignment: { ...SX.total.alignment, wrapText: true } });
  ['Unit', 'Address / description'].forEach((t, c) => { for (let r = T; r < R; r++) put(r, c, r === T ? t : '', head); merges.push({ s: { r: T, c }, e: { r: R - 1, c } }); });
  const tall = rows.map(() => 1), cols = [{ wch: 11 }, { wch: 26 }]; let c = 2, deep = 1;
  rows.forEach((u, i) => { put(R + i, 0, u.label, with_(SX.mid, { font: { ...SX.mid.font, bold: true } })); put(R + i, 1, u.desc || '', SX.cell); tall[i] = linesFor(u.desc || '', 26); });
  groups.forEach((g, gi) => {
    if (gi) { for (let r = T; r <= last; r++) put(r, c, '', GREY); cols.push({ wch: 1.5 }); c++; }
    g.from = c;
    for (const s of g.secs) {
      put(T, c, c === g.from ? g.c : '', head); put(T + 1, c, c === g.from ? `${g.c} VI` : '', soft); put(T + 2, c, s.d.code || '', soft); put(T + 3, c, s.d.label, with_(soft, { font: { ...SX.total.font, bold: false } })); deep = Math.max(deep, linesFor(s.d.label, 31));
      // every supporting photo, by its full number; 1 = recorded on site with no photo
      rows.forEach((u, i) => { const x = at.get(s).get(u.label); put(R + i, c, !x ? '' : x.photos.length ? x.photos.map(ph => shortNo(ph.name)).join('\n') : 1, SX.mid); if (x) tall[i] = Math.max(tall[i], x.photos.length); });
      cols.push({ wch: 31 }); c++;
    }
    g.to = c - 1;
    if (g.to > g.from) for (const r of [T, T + 1]) merges.push({ s: { r, c: g.from }, e: { r, c: g.to } });
  });
  rows.forEach((_, i) => { heights[R + i] = { hpt: Math.min(400, 12 * tall[i] + 4) }; }); heights[T + 3] = { hpt: 12 * deep + 6 }; heights[2] = { hpt: 20 };
  const ws = G.done();
  box(ws, T, 0, R - 1, 1); box(ws, R, 0, last, 1); for (const g of groups) { box(ws, T, g.from, R - 1, g.to); box(ws, R, g.from, last, g.to); }
  ws['!merges'] = merges; ws['!rows'] = heights; ws['!cols'] = cols;
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'Photo Matrix'); wb.Props = { Title: `${p.number} Photo Matrix`, Author: 'Site Defects' };
  return finishWorkbook(wb, { 'Photo Matrix': { freeze: [R, 2], print: { titles: [1, R - 1], cols: [0, 1], paper: 17, portrait: true, scale: 70 } } });
}

/* ---------------- saving and the page ---------------- */
// always a new file: a draft somebody has been working on is never replaced
async function saveNew(stem, ext, blob) {
  for (let k = 1; ; k++) {
    const name = `${stem}${k > 1 ? ` (${k})` : ''}.${ext}`;
    try { await E.dir.getFileHandle(name); continue; } catch (e) { if (e.name !== 'NotFoundError') throw e; }
    const h = await E.dir.getFileHandle(name, { create: true }), w = await h.createWritable();
    try { await w.write(blob); await w.close(); } catch (e) { try { await w.abort(); } catch (_) {} throw e; }
    if ((await h.getFile()).size !== blob.size) throw new Error('the file didn’t save completely');
    return name;
  }
}
const today = () => { const d = new Date(), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
const options = () => ({ fill: $('#fill').checked, target: Math.max(0, +$('#target').value || 0), random: $('#random').value === 'yes', appendix: ($('#appendix').value || 'Appendix F').trim() });
function show() {
  const P = E.plan = makePlan(options()), p = E.M.project, open = openItems();
  $('#project').innerHTML = `<b>${esc(p.number)} ${esc(p.name || '')}</b>: ${plural(P.secs.length, 'defect condition')} for the report. ${plural(P.body, 'photo')} in the body and ${plural(P.album.length, 'photo')} in the album, <b>${(P.body + P.album.length).toLocaleString('en-US')} in all</b>${P.added ? ` (${P.picked} picked in the photo viewer, ${P.added} suggested)` : ''}.`;
  $('#plan').innerHTML = `<table><thead><tr><th>Condition</th><th>Defective / observed</th><th>Body</th><th>Album</th><th>Photo confirmed</th><th>Not checked</th><th>No photo</th></tr></thead><tbody>${P.secs.map(s => `<tr><td><span>${esc(s.d.component)}</span> ${esc(s.d.code || '')} ${esc(s.d.label)}</td><td>${s.bad} / ${s.seen} (${pct(s.bad, s.seen)})</td><td${s.body.length ? '' : ' class="bad"'}>${s.body.length}</td><td>${s.album.length}</td><td>${s.yes}</td><td>${s.bad - s.noPh - s.yes}</td><td${s.noPh ? ' class="bad"' : ''}>${s.noPh}</td></tr>`).join('')}</tbody></table>`;
  $('#open').innerHTML = open.length ? open.map(o => `<details${o.rows.length ? '' : ' class="plain"'}><summary>${esc(o.title)}</summary>${o.why ? `<p>${esc(o.why)}</p>` : ''}${o.rows.length ? `<ul>${o.rows.slice(0, 300).map(r => `<li>${esc(r)}</li>`).join('')}${o.rows.length > 300 ? `<li>…and ${(o.rows.length - 300).toLocaleString('en-US')} more, in the combined spreadsheet</li>` : ''}</ul>` : ''}</details>`).join('') : '<p class="ok">Nothing open: every count has a checked photo and there are no conflicts.</p>';
  $('#photoRow').classList.toggle('hidden', !E.away);
  if (E.away) { $('#photoWas').textContent = E.away; $('#photoName').textContent = E.photos ? E.photos.name : 'Not chosen'; $('#photoName').classList.toggle('empty', !E.photos); }
  $('#ready').classList.remove('hidden');
}
let busy = false;
async function task(fn) {
  if (busy) return; busy = true; document.querySelectorAll('button').forEach(b => b.disabled = true);
  try { await fn(); } catch (e) { if (e.name !== 'AbortError') say(e.message || String(e), 'err'); else say(''); }
  finally { busy = false; document.querySelectorAll('button').forEach(b => b.disabled = false); }
}
const load = dir => task(async () => { WHERE = null; await openProject(dir); $('#name').textContent = dir.name; $('#name').classList.remove('empty'); $('#fill').checked = ![...E.office.pick.values()].some(Boolean); show(); say(''); });
if (!window.showDirectoryPicker) { $('#unsupported').classList.remove('hidden'); document.querySelectorAll('button').forEach(b => b.disabled = true); }
$('#pick').onclick = async () => { let d; try { d = await showDirectoryPicker({ id: 'sd-report', mode: 'readwrite' }); } catch (_) { return; } load(d); };
$('#pickPhotos').onclick = async () => {
  let d; try { d = await showDirectoryPicker({ id: 'photo-source', mode: 'read' }); } catch (_) { return; }
  task(() => usePhotos(d));
};
// the wrong folder is easy to pick, so a few of the project's photos must be in it
async function usePhotos(dir) {
  const some = E.M.photos.filter(ph => ph.away && ph.file), tries = some.filter((_, i) => i % Math.ceil(some.length / 20) === 0); let found = 0;
  for (const ph of tries) if (await fileAt(dir, ph.file).catch(() => null)) found++;
  if (some.length && !found) throw new Error(`This project’s photos aren’t in “${dir.name}”. Choose the folder it was set up with, “${E.away}”.`);
  E.photos = dir; show(); say('');
}
for (const id of ['fill', 'target', 'random', 'appendix']) $('#' + id).onchange = () => { if (E.M) show(); };
$('#word').onclick = () => task(async () => {
  if (E.away && !E.photos) throw new Error(`Choose the photo folder first, “${E.away}”, in step 1.`);
  const stem = safeName(E.M.project.number), r = await makeWord(options(), (a, b) => say(`Preparing photos: ${a} of ${b}`));
  say('Saving…'); const name = await saveNew(`${stem} Report Draft ${today()}`, 'docx', r.blob);
  say(`Saved “${name}” in the project folder.${r.missing.length ? ` ${plural(r.missing.length, 'photo')} couldn’t be read and ${r.missing.length === 1 ? 'is' : 'are'} marked in yellow.` : ''}`, r.missing.length ? 'warn' : 'ok');
});
$('#matrix').onclick = () => task(async () => { say('Building the photo matrix…'); const name = await saveNew(`${safeName(E.M.project.number)} Photo Matrix ${today()}`, 'xlsx', await makeMatrix(options())); say(`Saved “${name}” in the project folder.`, 'ok'); });
