/* Site Defects – a small Word (.docx) writer for the Report page (1.20.0).
   Builds the document's XML by hand and zips it with JSZip; nothing is uploaded. Headings use Word's own heading styles
   (so the navigation pane and a table of contents work), and figure and photo numbers are Word fields: after photos are
   added, removed or reordered in Word, Ctrl+A then F9 renumbers them, including the "Photos: 1 – 15" references. */
'use strict';
const wx = s => String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const EMU = 914400;   // per inch
function Docx({ title, header }) {
  const body = [], media = []; let mark = 0;
  const run = (t, o = {}) => {
    const pr = (o.b ? '<w:b/>' : '') + (o.i ? '<w:i/>' : '') + (o.todo ? '<w:highlight w:val="yellow"/>' : '');
    return String(t).split('\n').map((l, i) => `<w:r>${pr ? `<w:rPr>${pr}</w:rPr>` : ''}${i ? '<w:br/>' : ''}<w:t xml:space="preserve">${wx(l)}</w:t></w:r>`).join('');
  };
  const field = (code, shown) => `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${code} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>${wx(shown)}</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`;
  const inline = parts => (Array.isArray(parts) ? parts : [parts]).map(p => typeof p === 'string' ? run(p) : p.xml || run(p.t, p)).join('');
  const D = {
    run, field: (code, shown) => ({ xml: field(code, shown) }),
    // a numbered caption: "Figure 3" whose number other text can refer to
    number: (name, n, ref) => { const id = ++mark; return { xml: `<w:bookmarkStart w:id="${id}" w:name="${ref}"/>${field(`SEQ ${name} \\* ARABIC`, n)}<w:bookmarkEnd w:id="${id}"/>` }; },
    p: (parts, style, o = {}) => { body.push(`<w:p><w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ''}${o.keep ? '<w:keepNext/>' : ''}${o.newPage ? '<w:pageBreakBefore/>' : ''}${o.noNumber ? '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="0"/></w:numPr>' : ''}${o.gap ? '<w:spacing w:before="120"/>' : ''}${o.noNumber ? '<w:ind w:left="0" w:firstLine="0"/>' : ''}</w:pPr>${inline(parts)}</w:p>`); return D; },
    // a photo, scaled to fit the box (inches). blob: JPEG; w, h: its pixels
    image: ({ blob, w, h, alt }, maxW, maxH, o = {}) => {
      const k = Math.min(maxW / w, maxH / h), cx = Math.round(w * k * EMU), cy = Math.round(h * k * EMU), n = media.push(blob);
      body.push(`<w:p><w:pPr><w:pStyle w:val="Picture"/><w:keepNext/>${o.newPage ? '<w:pageBreakBefore/>' : ''}</w:pPr><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${n}" name="Photo ${n}" descr="${wx(alt)}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${n}" name="photo${n}.jpg"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rImg${n}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`);
      return D;
    },
    async blob() {
      const z = new JSZip(), zip = { file: (n, d, o) => z.file(n, d, { createFolders: false, ...o }) }, NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
      const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n', REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships', PKG = 'http://schemas.openxmlformats.org/package/2006';
      const WM = 'application/vnd.openxmlformats-officedocument.wordprocessingml.';
      zip.file('[Content_Types].xml', `${X}<Types xmlns="${PKG}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="jpg" ContentType="image/jpeg"/><Override PartName="/word/document.xml" ContentType="${WM}document.main+xml"/><Override PartName="/word/styles.xml" ContentType="${WM}styles+xml"/><Override PartName="/word/numbering.xml" ContentType="${WM}numbering+xml"/><Override PartName="/word/header1.xml" ContentType="${WM}header+xml"/><Override PartName="/word/footer1.xml" ContentType="${WM}footer+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`);
      zip.file('_rels/.rels', `${X}<Relationships xmlns="${PKG}/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="${PKG}/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`);
      zip.file('docProps/core.xml', `${X}<cp:coreProperties xmlns:cp="${PKG}/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${wx(title)}</dc:title><dc:creator>Site Defects</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${new Date().toISOString().slice(0, 19)}Z</dcterms:created></cp:coreProperties>`);
      zip.file('word/_rels/document.xml.rels', `${X}<Relationships xmlns="${PKG}/relationships"><Relationship Id="rSt" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rNu" Type="${REL}/numbering" Target="numbering.xml"/><Relationship Id="rHd" Type="${REL}/header" Target="header1.xml"/><Relationship Id="rFt" Type="${REL}/footer" Target="footer1.xml"/>${media.map((_, i) => `<Relationship Id="rImg${i + 1}" Type="${REL}/image" Target="media/photo${i + 1}.jpg"/>`).join('')}</Relationships>`);
      const st = (id, name, ppr, rpr, o = '') => `<w:style w:type="paragraph" w:styleId="${id}"${/^(Figure|Picture|Locations|AlbumText)$/.test(id) ? ' w:customStyle="1"' : ''}><w:name w:val="${name}"/><w:basedOn w:val="Normal"/>${o}<w:qFormat/><w:pPr>${ppr}</w:pPr><w:rPr>${rpr}</w:rPr></w:style>`;
      const next = '<w:next w:val="Normal"/>', hd = (id, n, sz, ppr) => st(id, `heading ${n}`, `<w:keepNext/>${ppr}<w:outlineLvl w:val="${n - 1}"/>`, `<w:b/><w:color w:val="1F2B26"/><w:sz w:val="${sz}"/>`, next);
      zip.file('word/styles.xml', `${X}<w:styles ${NS}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial" w:eastAsia="Arial"/><w:sz w:val="20"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="264" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>`
        + st('Title', 'Title', '<w:spacing w:after="60"/>', '<w:b/><w:sz w:val="36"/>', next) + st('Subtitle', 'Subtitle', '<w:spacing w:after="240"/>', '<w:color w:val="5C6964"/><w:sz w:val="22"/>', next)
        + hd('Heading1', 1, 30, '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr><w:spacing w:before="360" w:after="140"/>') + hd('Heading2', 2, 24, '<w:numPr><w:ilvl w:val="1"/><w:numId w:val="2"/></w:numPr><w:spacing w:before="280" w:after="100"/>') + hd('Heading3', 3, 20, '<w:spacing w:before="160" w:after="60"/>')
        + st('Picture', 'Picture', '<w:keepNext/><w:spacing w:before="120" w:after="60"/><w:jc w:val="center"/>', '') + st('Caption', 'caption', '<w:spacing w:after="180"/><w:jc w:val="center"/>', '<w:b/><w:sz w:val="18"/>', next)
        + st('AlbumText', 'Album text', '<w:jc w:val="center"/>', '') + st('Locations', 'Locations', '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr><w:spacing w:after="20"/>', '')
        + st('Header', 'header', '<w:spacing w:after="0"/>', '<w:color w:val="5C6964"/><w:sz w:val="16"/>') + st('Footer', 'footer', '<w:spacing w:after="0"/><w:jc w:val="right"/>', '<w:color w:val="5C6964"/><w:sz w:val="16"/>') + '</w:styles>');
      zip.file('word/numbering.xml', `${X}<w:numbering ${NS}><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="540" w:hanging="270"/></w:pPr></w:lvl></w:abstractNum><w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="multilevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:pStyle w:val="Heading1"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="576" w:hanging="576"/></w:pPr></w:lvl><w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:pStyle w:val="Heading2"/><w:lvlText w:val="%1.%2"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="576" w:hanging="576"/></w:pPr></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>`);
      zip.file('word/header1.xml', `${X}<w:hdr ${NS}><w:p><w:pPr><w:pStyle w:val="Header"/></w:pPr>${run(header)}</w:p></w:hdr>`);
      zip.file('word/footer1.xml', `${X}<w:ftr ${NS}><w:p><w:pPr><w:pStyle w:val="Footer"/></w:pPr>${run('Page ')}${field('PAGE', '1')}${run(' of ')}${field('NUMPAGES', '1')}</w:p></w:ftr>`);
      media.forEach((b, i) => zip.file(`word/media/photo${i + 1}.jpg`, b, { compression: 'STORE' }));
      zip.file('word/document.xml', `${X}<w:document ${NS} xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>${body.join('')}<w:sectPr><w:headerReference w:type="default" r:id="rHd"/><w:footerReference w:type="default" r:id="rFt"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1200" w:left="1440" w:header="600" w:footer="600" w:gutter="0"/></w:sectPr></w:body></w:document>`);
      return z.generateAsync({ type: 'blob', compression: 'DEFLATE', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    },
  };
  return D;
}
