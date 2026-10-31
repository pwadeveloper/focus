/**
 * Screenplay PDF, drawn straight from the paginated layout instead of going
 * through the browser's print engine, so every device produces the same file:
 * US Letter, Courier Prime 12pt embedded, 6 lines and 10 characters to the
 * inch, 1.5in left and 1in top margins.
 *
 * Courier Prime has no Yoruba dotted letters, combining accents or ₦, so any
 * character it lacks is drawn in Noto Sans Mono, which has the same 0.6em
 * width and keeps the columns aligned.
 */
import { PDFDocument, PDFFont, PDFPage, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import type { DocumentItem, ScreenplayExportSettings } from './types';
import { draftLabel } from './editorUtils';
import { fillTokens, layoutScreenplay, titlePageLayout, type Row, type Run } from './screenplayExport';

const INCH = 72;
const PAGE_W = 8.5 * INCH;
const PAGE_H = 11 * INCH;
const SIZE = 12;
const LINE = 12; // 6 lines to the inch
const CHAR = 7.2; // 10 characters to the inch
const LEFT = 1.5 * INCH;
const RIGHT = 7.5 * INCH;
const TOP = 1 * INCH;
const TITLE_TOP = 3.5 * INCH;
const TITLE_WIDTH = 60;
// Courier Prime's ascent and descent (of 2048 units) place the baseline inside
// a 12pt line exactly where the HTML pages put it
const ASCENT = (1600 / 2048) * SIZE;
const DESCENT = (700 / 2048) * SIZE;
const BASELINE = (LINE - (ASCENT + DESCENT)) / 2 + ASCENT;
const INK = rgb(0, 0, 0);

type Style = 'regular' | 'bold' | 'italic' | 'boldItalic';

interface Face {
  font: PDFFont;
  has: Set<number>;
}

interface Faces {
  main: Record<Style, Face>;
  fallback: { regular: Face; bold: Face };
}

interface Piece {
  text: string;
  face: Face;
  x: number;
  width: number;
}

interface Laid {
  pieces: Piece[];
  lines: { from: number; to: number; underline?: boolean; strike?: boolean }[];
  width: number;
}

const fontBytes = async (file: string) => {
  const res = await fetch(`${import.meta.env.BASE_URL}fonts/${file}`);
  if (!res.ok) throw new Error(`Couldn't load the screenplay font (${file}).`);
  return res.arrayBuffer();
};

const embedFaces = async (pdf: PDFDocument): Promise<Faces> => {
  const files = [
    'CourierPrime-Regular.ttf',
    'CourierPrime-Bold.ttf',
    'CourierPrime-Italic.ttf',
    'CourierPrime-BoldItalic.ttf',
    'NotoSansMono-Regular.ttf',
    'NotoSansMono-Bold.ttf',
  ];
  const bytes = await Promise.all(files.map(fontBytes));
  const faces = await Promise.all(
    bytes.map(async (b) => {
      const font = await pdf.embedFont(b, { subset: true });
      return { font, has: new Set(font.getCharacterSet()) };
    })
  );
  return {
    main: { regular: faces[0], bold: faces[1], italic: faces[2], boldItalic: faces[3] },
    fallback: { regular: faces[4], bold: faces[5] },
  };
};

const isMark = (cp: number) =>
  (cp >= 0x300 && cp <= 0x36f) || (cp >= 0x1ab0 && cp <= 0x1aff) || (cp >= 0x1dc0 && cp <= 0x1dff);

/** Measure styled runs and split them between Courier Prime and the fallback. */
const layRuns = (runs: Run[], faces: Faces): Laid => {
  const pieces: Piece[] = [];
  const lines: Laid['lines'] = [];
  let x = 0;
  runs.forEach((run) => {
    const style: Style = run.b && run.i ? 'boldItalic' : run.b ? 'bold' : run.i ? 'italic' : 'regular';
    const main = faces.main[style];
    const fallback = run.b ? faces.fallback.bold : faces.fallback.regular;
    // Letters keep their combining accents
    const clusters: string[] = [];
    for (const ch of run.text.normalize('NFC').replace(/[\u0000-\u001f]/g, ' ')) {
      const cp = ch.codePointAt(0)!;
      if (isMark(cp) && clusters.length) clusters[clusters.length - 1] += ch;
      else clusters.push(ch);
    }
    const start = x;
    let current: { text: string; face: Face } | null = null;
    const flush = () => {
      if (!current) return;
      const width = current.face.font.widthOfTextAtSize(current.text, SIZE);
      pieces.push({ ...current, x, width });
      x += width;
      current = null;
    };
    clusters.forEach((cluster) => {
      const codes = [...cluster].map((c) => c.codePointAt(0)!);
      const face = codes.every((cp) => main.has.has(cp))
        ? main
        : codes.every((cp) => fallback.has.has(cp))
          ? fallback
          : main;
      if (current && current.face === face) current.text += cluster;
      else {
        flush();
        current = { text: cluster, face };
      }
    });
    flush();
    if (run.u || run.s) lines.push({ from: start, to: x, underline: run.u, strike: run.s });
  });
  return { pieces, lines, width: x };
};

const drawLaid = (page: PDFPage, laid: Laid, x: number, baseline: number) => {
  laid.pieces.forEach((p) => {
    if (p.text.trim()) page.drawText(p.text, { x: x + p.x, y: baseline, size: SIZE, font: p.face.font, color: INK });
  });
  laid.lines.forEach((l) => {
    const draw = (y: number) =>
      page.drawLine({ start: { x: x + l.from, y }, end: { x: x + l.to, y }, thickness: 0.6, color: INK });
    if (l.underline) draw(baseline - 1.8);
    if (l.strike) draw(baseline + 3.4);
  });
};

/** Baseline (PDF y, from the bottom) of a line whose top is `top` points down the page. */
const baselineAt = (top: number) => PAGE_H - (top + BASELINE);

const drawText = (
  page: PDFPage,
  faces: Faces,
  text: string,
  x: number,
  top: number,
  align: 'left' | 'right' | 'center' = 'left',
  style: Omit<Run, 'text'> = {}
) => {
  const laid = layRuns([{ text, ...style }], faces);
  const left = align === 'right' ? x - laid.width : align === 'center' ? x - laid.width / 2 : x;
  drawLaid(page, laid, left, baselineAt(top));
};

const drawRow = (
  page: PDFPage,
  faces: Faces,
  row: Row,
  index: number,
  settings: Required<ScreenplayExportSettings>
) => {
  const top = TOP + index * LINE;
  row.segments.forEach((seg) => {
    const laid = layRuns(seg.runs, faces);
    const box = LEFT + seg.col * CHAR;
    const span = seg.width * CHAR;
    const x = seg.align === 'right' ? box + span - laid.width : seg.align === 'center' ? box + (span - laid.width) / 2 : box;
    drawLaid(page, laid, x, baselineAt(top));
  });
  if (settings.sceneNumbers && row.sceneNumber) {
    drawText(page, faces, String(row.sceneNumber), LEFT - 0.5 * INCH, top, 'right');
    drawText(page, faces, String(row.sceneNumber), RIGHT + 0.1 * INCH, top);
  }
  if (settings.revisionMarks && row.revised && row.segments.length) {
    drawText(page, faces, '*', RIGHT + 0.6 * INCH, top, 'left', { b: true });
  }
};

/** Greedy word wrap for title page lines (a word longer than the line is cut). */
const wrap = (text: string, width: number): string[] => {
  if (text.length <= width) return [text];
  const out: string[] = [];
  let line = '';
  text.split(/\s+/).forEach((word) => {
    let rest = word;
    while (rest.length > width) {
      if (line) out.push(line);
      out.push(rest.slice(0, width));
      line = '';
      rest = rest.slice(width);
    }
    if (!line) line = rest;
    else if (line.length + 1 + rest.length <= width) line += ` ${rest}`;
    else {
      out.push(line);
      line = rest;
    }
  });
  if (line) out.push(line);
  return out;
};

const drawTitlePage = (page: PDFPage, faces: Faces, doc: DocumentItem) => {
  const { center, left, right } = titlePageLayout(doc);
  let line = 0;
  center.forEach((entry) => {
    line += entry.gap;
    wrap(entry.text, TITLE_WIDTH).forEach((text) => {
      drawText(page, faces, text, (LEFT + RIGHT) / 2, TITLE_TOP + line * LINE, 'center', {
        b: entry.title,
        u: entry.title,
      });
      line += 1;
    });
  });
  // The two lower blocks rest on the 1in bottom margin, top-aligned with each other
  const column = right.length ? (TITLE_WIDTH - 4) / 2 : TITLE_WIDTH;
  const leftLines = left.flatMap((t) => (t ? wrap(t, column) : ['']));
  const rightLines = right.flatMap((t) => (t ? wrap(t, column) : ['']));
  const footTop = PAGE_H - INCH - Math.max(leftLines.length, rightLines.length) * LINE;
  leftLines.forEach((text, i) => drawText(page, faces, text, LEFT, footTop + i * LINE));
  rightLines.forEach((text, i) => drawText(page, faces, text, RIGHT, footTop + i * LINE, 'right'));
};

export interface PdfOptions {
  /** Writer to record in the PDF when the title page has none. */
  writer?: string;
}

/** The script as PDF bytes. */
export async function renderScreenplayPdf(doc: DocumentItem, options: PdfOptions = {}): Promise<Uint8Array> {
  const { settings, pages } = layoutScreenplay(doc);
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const faces = await embedFaces(pdf);

  const title = doc.title.trim() || 'Untitled';
  const writer = (doc.titlePage?.author ?? '').split('\n').map((l) => l.trim()).filter(Boolean).join(' ') || options.writer?.trim();
  pdf.setTitle(title, { showInWindowTitleBar: true });
  if (writer) pdf.setAuthor(writer);
  pdf.setSubject([draftLabel(doc.titlePage?.draft), doc.titlePage?.draftDate?.trim()].filter(Boolean).join(', ') || 'Screenplay');
  pdf.setKeywords(['screenplay']);
  pdf.setCreator('Focus · focus.filmschool.africa');
  pdf.setProducer('Focus');
  pdf.setCreationDate(new Date());
  pdf.setModificationDate(new Date());

  if (settings.titlePage) drawTitlePage(pdf.addPage([PAGE_W, PAGE_H]), faces, doc);

  pages.forEach((scriptPage) => {
    const page = pdf.addPage([PAGE_W, PAGE_H]);
    const header = settings.header ? fillTokens(settings.header, doc, scriptPage.number) : '';
    const footer = settings.footer ? fillTokens(settings.footer, doc, scriptPage.number) : '';
    // Header and page number sit half an inch down; page 1 is never numbered
    if (header) drawText(page, faces, header, LEFT, 0.5 * INCH);
    if (settings.pageNumbers && scriptPage.number > 1) {
      drawText(page, faces, `${scriptPage.number}.`, RIGHT, 0.5 * INCH, 'right');
    }
    scriptPage.rows.forEach((row, i) => drawRow(page, faces, row, i, settings));
    // Footer rests on the 0.5in bottom margin
    if (footer) {
      const laid = layRuns([{ text: footer }], faces);
      drawLaid(page, laid, (LEFT + RIGHT) / 2 - laid.width / 2, 0.5 * INCH + DESCENT);
    }
  });

  return pdf.save();
}
