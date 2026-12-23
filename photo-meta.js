/* Site Defects – review metadata in the sorted photos (shared by the Photo Review page and the Combine page).
   Ratings, categories and comments from the review log are written into each sorted photo's XMP block, which
   Windows (File Explorer, Photos), Lightroom and Bridge read: star rating (xmp:Rating and MicrosoftPhoto:Rating)
   and tags (dc:subject). Comments go in the project's own field. Only the photo's XMP block changes: the picture
   data is copied byte for byte, and nothing else in the file is touched.
   Photos in Unsorted (Original names and Renamed) are never written to.
   Because the photo's size changes, its original size is kept in the photo (sd:OrigSize) and in a small ledger
   (Review\_photo-meta\<initials>.json), so the Combine page still recognises it. */
(function (root) {
  'use strict';
  const NS = {
    x: 'adobe:ns:meta/', rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#', xmp: 'http://ns.adobe.com/xap/1.0/',
    MicrosoftPhoto: 'http://ns.microsoft.com/photo/1.0/', dc: 'http://purl.org/dc/elements/1.1/', sd: 'urn:site-defects:review:1.0'
  };
  const XMP_ID = 'http://ns.adobe.com/xap/1.0/\0';
  const PCT = { 1: 1, 2: 25, 3: 50, 4: 75, 5: 99 };

  /* ---- review state from the event log ---- */
  function stateFrom(events) {
    const st = { rate: new Map(), cats: new Map(), cmts: new Map() };
    for (const e of [...events].sort((a, b) => a.t - b.t || (a.by < b.by ? -1 : a.by > b.by ? 1 : 0))) {
      if (e.k === 'rate') st.rate.set(e.p, e.v || 0);
      else if (e.k === 'cat') { const m = st.cats.get(e.p) || new Map(); m.set(e.c, !!e.on); st.cats.set(e.p, m); }
      else if (e.k === 'cmt') { const L = st.cmts.get(e.p) || []; L.push(e); st.cmts.set(e.p, L); }
    }
    return st;
  }
  function wantedFor(st, name) {
    const rating = st.rate.get(name) || 0;
    const cats = [...(st.cats.get(name) || new Map())].filter(([, on]) => on).map(([c]) => c).sort((a, b) => a.localeCompare(b));
    const d = t => { const x = new Date(t); return `${x.getMonth() + 1}/${x.getDate()}/${x.getFullYear()}`; };
    const cmts = (st.cmts.get(name) || []).map(c => `${c.by} ${d(c.t)}: ${c.flag ? '[' + c.flag + '] ' : ''}${c.text || ''}`.trim());
    return { rating, cats, cmts, hash: hash(JSON.stringify([rating, cats, cmts])) };
  }
  const hasAny = w => !!(w.rating || w.cats.length || w.cmts.length);
  function hash(s) { let h = 2166136261 >>> 0; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return h.toString(16).padStart(8, '0'); }

  /* ---- JPEG segments ---- */
  function segments(u8) {
    if (u8[0] !== 0xFF || u8[1] !== 0xD8) throw new Error('not a JPEG');
    const segs = []; let pos = 2;
    while (pos + 4 <= u8.length) {
      if (u8[pos] !== 0xFF) throw new Error('unexpected data in the JPEG header');
      const mk = u8[pos + 1];
      if (mk === 0xFF) { pos++; continue; }
      if (mk === 0xDA || mk === 0xD9) break;                       // start of the picture data: stop
      if (mk >= 0xD0 && mk <= 0xD7 || mk === 0x01) { pos += 2; continue; }
      const len = (u8[pos + 2] << 8) | u8[pos + 3];
      segs.push({ mk, start: pos, end: pos + 2 + len });
      pos += 2 + len;
    }
    return { segs, body: pos };                                   // body = where the picture data starts
  }
  const isXmp = (u8, s) => s.mk === 0xE1 && ascii(u8, s.start + 4, XMP_ID.length) === XMP_ID;
  function ascii(u8, at, n) { let x = ''; for (let i = 0; i < n && at + i < u8.length; i++) x += String.fromCharCode(u8[at + i]); return x; }

  function readXmp(u8) {
    const { segs } = segments(u8);
    const s = segs.find(x => isXmp(u8, x)); if (!s) return null;
    return new TextDecoder().decode(u8.subarray(s.start + 4 + XMP_ID.length, s.end));
  }
  function info(u8) {   // what's already in the photo
    const x = readXmp(u8); if (!x) return { orig: 0, hash: '' };
    const o = x.match(/sd:OrigSize="(\d+)"/), h = x.match(/sd:State="([0-9a-f]+)"/);
    return { orig: o ? +o[1] : 0, hash: h ? h[1] : '' };
  }

  /* ---- build the XMP packet, keeping whatever else the photo already had in it ---- */
  function buildXmp(existing, w, orig) {
    let doc = null;
    if (existing) {
      const body = existing.replace(/^[\s\S]*?(<x:xmpmeta|<rdf:RDF)/, '$1').replace(/<\?xpacket end[\s\S]*$/, '');
      try { doc = new DOMParser().parseFromString(body, 'application/xml'); if (doc.getElementsByTagName('parsererror').length) doc = null; } catch (_) { doc = null; }
    }
    if (!doc) doc = new DOMParser().parseFromString(`<x:xmpmeta xmlns:x="${NS.x}"><rdf:RDF xmlns:rdf="${NS.rdf}"/></x:xmpmeta>`, 'application/xml');
    const rdf = doc.getElementsByTagNameNS(NS.rdf, 'RDF')[0];
    let desc = doc.getElementsByTagNameNS(NS.rdf, 'Description')[0];
    if (!desc) { desc = doc.createElementNS(NS.rdf, 'rdf:Description'); desc.setAttributeNS(NS.rdf, 'rdf:about', ''); rdf.appendChild(desc); }
    for (const p of ['xmp', 'MicrosoftPhoto', 'dc', 'sd']) desc.setAttribute('xmlns:' + p, NS[p]);
    // remove the properties we manage, wherever they are (as attributes or child elements, in any Description)
    const mine = [[NS.xmp, 'Rating'], [NS.MicrosoftPhoto, 'Rating'], [NS.dc, 'subject'], [NS.sd, 'OrigSize'], [NS.sd, 'State'], [NS.sd, 'Comments'], [NS.sd, 'Reviewed']];
    for (const d of [...doc.getElementsByTagNameNS(NS.rdf, 'Description')]) {
      for (const [ns, local] of mine) {
        if (d.hasAttributeNS(ns, local)) d.removeAttributeNS(ns, local);
        for (const el of [...d.childNodes].filter(n => n.nodeType === 1 && n.namespaceURI === ns && n.localName === local)) d.removeChild(el);
      }
    }
    desc.setAttributeNS(NS.sd, 'sd:OrigSize', String(orig));
    desc.setAttributeNS(NS.sd, 'sd:State', w.hash);
    if (w.rating) { desc.setAttributeNS(NS.xmp, 'xmp:Rating', String(w.rating)); desc.setAttributeNS(NS.MicrosoftPhoto, 'MicrosoftPhoto:Rating', String(PCT[w.rating])); }
    const list = (ns, qn, kind, items) => {
      const el = doc.createElementNS(ns, qn), c = doc.createElementNS(NS.rdf, 'rdf:' + kind);
      for (const t of items) { const li = doc.createElementNS(NS.rdf, 'rdf:li'); li.textContent = t; c.appendChild(li); }
      el.appendChild(c); desc.appendChild(el);
    };
    if (w.cats.length) list(NS.dc, 'dc:subject', 'Bag', w.cats);
    let cm = w.cmts.slice();
    const out = () => `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>\n${new XMLSerializer().serializeToString(doc.documentElement)}\n<?xpacket end="w"?>`;
    if (cm.length) list(NS.sd, 'sd:Comments', 'Seq', cm);
    let s = out();
    // one XMP block holds at most 64 KB: if the comments don't fit, the oldest go (the review log keeps them all)
    while (new TextEncoder().encode(s).length > 65000 && cm.length) {
      cm.shift(); const old = desc.getElementsByTagNameNS(NS.sd, 'Comments')[0]; if (old) desc.removeChild(old);
      if (cm.length) list(NS.sd, 'sd:Comments', 'Seq', cm); s = out();
    }
    return s;
  }

  /* ---- put the new XMP block into the photo: picture data untouched ---- */
  function withXmp(u8, w, origSize) {
    const { segs } = segments(u8);
    const old = segs.find(x => isXmp(u8, x));
    const packet = new TextEncoder().encode(buildXmp(old ? new TextDecoder().decode(u8.subarray(old.start + 4 + XMP_ID.length, old.end)) : null, w, origSize));
    const id = new TextEncoder().encode(XMP_ID);
    const len = 2 + id.length + packet.length; if (len > 0xFFFF) throw new Error('XMP too large');
    const seg = new Uint8Array(2 + len); seg[0] = 0xFF; seg[1] = 0xE1; seg[2] = len >> 8; seg[3] = len & 0xFF; seg.set(id, 4); seg.set(packet, 4 + id.length);
    let a, b;
    if (old) { a = old.start; b = old.end; }                              // replace it where it is
    else {                                                                  // after JFIF / EXIF, before everything else
      let at = 2; for (const s of segs) { if (s.mk === 0xE0 || s.mk === 0xE1) at = s.end; else break; }
      a = b = at;
    }
    const out = new Uint8Array(a + seg.length + (u8.length - b));
    out.set(u8.subarray(0, a), 0); out.set(seg, a); out.set(u8.subarray(b), a + seg.length);
    return out;
  }

  /* ---- write one photo; returns the ledger entry, or null when nothing needed doing ---- */
  async function stampFile(fileHandle, w) {
    const f = await fileHandle.getFile();
    if (!/\.jpe?g$/i.test(f.name)) return null;
    const u8 = new Uint8Array(await f.arrayBuffer());
    const now = info(u8);
    if (now.hash === w.hash) return { orig: now.orig || f.size, size: f.size, hash: w.hash, t: Date.now() };   // already right
    if (!now.orig && !hasAny(w)) return null;                                                                       // never written, nothing to write
    const orig = now.orig || f.size;
    const out = withXmp(u8, w, orig);
    // the picture data must come through unchanged
    const a = segments(u8).body, b = segments(out).body;
    if (u8.length - a !== out.length - b) throw new Error('picture data check failed');
    for (let i = 0; i < 4096 && a + i < u8.length; i++) if (u8[a + i] !== out[b + i]) throw new Error('picture data check failed');
    const wr = await fileHandle.createWritable({ keepExistingData: false });
    await wr.write(out); await wr.close();
    const back = await fileHandle.getFile(); if (back.size !== out.length) throw new Error('size check failed');
    return { orig, size: out.length, hash: w.hash, t: Date.now() };
  }

  /* ---- the ledger: original size of every photo that carries review metadata ---- */
  async function readLedger(reviewDir) {
    const L = new Map(); if (!reviewDir) return L;
    let d; try { d = await reviewDir.getDirectoryHandle('_photo-meta'); } catch (_) { return L; }
    for await (const [n, h] of d.entries()) {
      if (h.kind !== 'file' || !/\.json$/i.test(n)) continue;
      try { const j = JSON.parse(await (await h.getFile()).text()); for (const [name, e] of Object.entries(j.photos || {})) { const o = L.get(name); if (!o || e.t > o.t) L.set(name, e); } } catch (_) {}
    }
    return L;
  }
  async function writeLedger(reviewDir, who, entries) {
    const d = await reviewDir.getDirectoryHandle('_photo-meta', { create: true });
    const h = await d.getFileHandle(who.replace(/[^\w-]/g, '') + '.json', { create: true });
    let j = { type: 'site-defects-photo-meta', by: who, photos: {} };
    try { const o = JSON.parse(await (await h.getFile()).text()); if (o && o.photos) j = o; } catch (_) {}
    Object.assign(j.photos, entries);
    const w = await h.createWritable(); await w.write(JSON.stringify(j)); await w.close();
  }
  // the size a photo had before review metadata was written into it (= its size when it's unchanged)
  const origSize = (L, name, size) => { const e = L && L.get(name); return e && e.size === size ? e.orig : size; };

  /* ---- office decisions (1.20.0): moves, chosen photos, report picks, captions and reviewed results ----
     Shared by the Photo Review page, the Combine page and the report, so they always agree. Events are replayed in time order:
       move { p, unit, comp, item, ids, to, was:{unit,ids,path} }   the photo's unit and ALL its links (ids[0] decides the folder)
       move { p, undo:true }                                         the field record applies again
       rep  { key, p }      the photo shown for "unit|condition"     (p null = none chosen)
       pick { p, on }       where the photo goes in the report: "body", "album" or false (true, from before, reads as "album")
       cap  { p, text }     its caption in the report
       sup  { key, p, v, text }       does the photo support that defect: "yes", "no" or null (not checked)
       pursue { id, v, text }         is the condition worth pursuing: "yes", "maybe", "no" or null (id without ~n)
       fix  { id, p | key, to, text } asks someone to correct a photo or a result
       fixst { id, st, text }         "open" (with that person), "done" (they say it's corrected) or "closed" (the reviewer agrees)
       rev  { key, a, v, fv, text }   fv = the field value(s) the reviewer was looking at (see fieldSig) */
  function officeState(events) {
    const st = { move: new Map(), rep: new Map(), pick: new Map(), cap: new Map(), rev: new Map(), sup: new Map(), pursue: new Map(), fix: new Map() };
    for (const e of [...events].sort((a, b) => a.t - b.t || (a.by < b.by ? -1 : a.by > b.by ? 1 : 0))) applyOffice(st, e);
    return st;
  }
  function applyOffice(st, e) {
    if (e.k === 'move') st.move.set(e.p, e.undo ? { undo: true, by: e.by, t: e.t, prev: st.move.get(e.p) || null } : e);
    else if (e.k === 'rep') st.rep.set(e.key, e.p ? e : null);
    else if (e.k === 'pick') st.pick.set(e.p, e.on ? { ...e, on: e.on === 'body' ? 'body' : 'album' } : null);
    else if (e.k === 'cap') st.cap.set(e.p, (e.text || '').trim());
    else if (e.k === 'cmt' && e.flag === 'Use in report') st.pick.set(e.p, { ...e, on: 'album' });   // how it was marked before 1.20.0
    else if (e.k === 'unflag') { const o = st.pick.get(e.p); if (o && o.k === 'cmt') st.pick.set(e.p, null); }
    else if (e.k === 'sup') st.sup.set(e.key + '\u0001' + e.p, e.v ? e : null);
    else if (e.k === 'pursue') st.pursue.set(e.id, e.v || e.text ? e : null);
    else if (e.k === 'fix') { if (!st.fix.has(e.id)) st.fix.set(e.id, { ...e, st: 'open', log: [e] }); }
    else if (e.k === 'fixst') { const x = st.fix.get(e.id); if (x) { x.st = e.st; x.log.push(e); } }
    else if (e.k === 'rev') { const L = st.rev.get(e.key) || []; L.push(e); st.rev.set(e.key, L); }
  }
  const sameIds = (a, b) => [...(a || [])].sort().join('|') === [...(b || [])].sort().join('|');
  const samePlace = (a, b) => a.unit === b.unit && sameIds(a.ids, b.ids);
  // the move in force for a photo; conflict = a later field export put it somewhere else again
  function moveFor(st, name, field) {
    const m = st.move.get(name); if (!m || m.undo) return null;
    return { m, conflict: !!(field && m.was && !samePlace(field, m.was) && !samePlace(field, m)) };
  }
  const fieldSig = obs => [...new Set(obs.map(o => String(o.value ?? '')).filter(v => v !== ''))].sort().join('|');
  // where one "unit|condition" stands: status todo | ok | chg | q | conflict, value = the office's value (null = the field's)
  function reviewOf(st, key, obs) {
    const r = { status: 'todo', value: null, by: '', t: 0, notes: [], decided: null };
    for (const e of st.rev.get(key) || []) {
      if (e.a === 'accept') Object.assign(r, { status: 'ok', value: null, by: e.by, t: e.t, decided: e });
      else if (e.a === 'change') Object.assign(r, { status: 'chg', value: e.v, by: e.by, t: e.t, decided: e });
      else if (e.a === 'question') Object.assign(r, { status: 'q', by: e.by, t: e.t });
      else if (e.a === 'reset') Object.assign(r, { status: 'todo', value: null, by: '', t: 0, decided: null });
      if (e.text) r.notes.push(e);
    }
    const d = r.decided;
    if (d) {
      const now = fieldSig(obs || []);
      const later = d.fv != null ? now !== d.fv : (obs || []).some(o => (o.updatedAt || 0) > d.t);
      if (later && (d.a === 'accept' ? d.fv != null : now !== String(d.v))) r.status = 'conflict';
    }
    return r;
  }
  // does this photo support that defect? 'yes' | 'no' | '' (not checked)
  const supportOf = (st, key, name) => (st.sup.get(key + '\u0001' + name) || {}).v || '';
  // how well a defect is backed by its photos: 'yes' = at least one confirmed, 'todo' = photos nobody has checked yet, 'none' = nothing supports it
  function backing(st, key, names) { let left = false; for (const n of names) { const v = supportOf(st, key, n); if (v === 'yes') return 'yes'; if (!v) left = true; } return left ? 'todo' : 'none'; }
  // folder names, exactly as the app and the Combine page make them
  function folderName(x) {
    let n = String(x).replace(/[\\/:*?"<>|#%]+/g, '-').replace(/\s+/g, ' ').trim().replace(/^\.+/, '') || 'Unnamed';
    n = n.replace(/[\u0000-\u001f\u007f]/g, ''); if (n.length > 40) n = n.slice(0, 40);
    n = n.replace(/[. ]+$/, '');
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(n)) n = '_' + n;
    return n || 'Unnamed';
  }
  const itemNo = id => { const m = /~(\d+)$/.exec(String(id)); return m && +m[1] > 0 ? +m[1] : null; };
  const baseId = id => String(id).replace(/~\d+$/, '');
  // Photos/<unit>/<component>/<item>/<name>; without links, loose in the unit's folder. compOf(id) gives a condition's component.
  function sortedPath(project, unit, ids, compOf, name) {
    const u = (project.units || []).find(x => x.label === unit), out = ['Photos'];
    if (u && u.kind === 'building') out.push('Buildings');
    out.push(folderName(unit));
    if (ids.length) {
      const comp = compOf(ids[0]), n = itemNo(ids[0]); out.push(folderName(comp));
      if (n) { const it = ((project.inst || {})[unit + '|' + comp] || []).find(x => x.n === n); out.push(folderName(it ? it.label : `${comp} ${n}`)); }
    }
    out.push(name); return out.join('/');
  }

  root.PhotoMeta = { supportOf, backing, officeState, applyOffice, moveFor, reviewOf, fieldSig, samePlace, sortedPath, folderName, itemNo, baseId, stateFrom, wantedFor, hasAny, stampFile, readLedger, writeLedger, origSize, info, readXmp, withXmp, segments };
})(typeof window !== 'undefined' ? window : globalThis);
