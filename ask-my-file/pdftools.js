// أدوات الـ PDF والصور: عد الصفحات، العرض، ختم أرقام الصفحات، الضغط، القص، التقسيم
import * as pdfjsLib from './vendor/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.min.mjs', import.meta.url).href;
const { PDFDocument, StandardFonts, rgb } = window.PDFLib;

// حدود Gemini لملف PDF واحد
export const LIMIT_BYTES = 50 * 1024 * 1024;
export const LIMIT_PAGES = 1000;
export const SAFE_BYTES = 45 * 1024 * 1024;

export const LEVELS = {
  light: { dpi: 130, q: 0.72, label: 'خفيف — أوضح جودة' },
  medium: { dpi: 100, q: 0.58, label: 'متوسط — متوازن' },
  strong: { dpi: 75, q: 0.45, label: 'قوي — أصغر حجم' },
};

export async function openPdf(blob) {
  const data = new Uint8Array(await blob.arrayBuffer());
  return pdfjsLib.getDocument({
    data,
    isEvalSupported: false,
    standardFontDataUrl: new URL('./vendor/standard_fonts/', import.meta.url).href,
  }).promise;
}

export async function pageCount(blob) {
  const d = await openPdf(blob);
  const n = d.numPages;
  await d.destroy();
  return n;
}

export async function renderPage(pdf, n, canvas, cssWidth) {
  const page = await pdf.getPage(n);
  const base = page.getViewport({ scale: 1 });
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const scale = Math.min((cssWidth * dpr) / base.width, 4);
  const v = page.getViewport({ scale });
  canvas.width = Math.floor(v.width);
  canvas.height = Math.floor(v.height);
  canvas.style.width = cssWidth + 'px';
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: v }).promise;
  page.cleanup();
}

// بنحط ختم صغير [p N] في ركن كل صفحة قبل ما نبعتها لـ Gemini
// علشان يعرف رقم الصفحة الحقيقي في الملف بدقة (حتى لو الكتاب مترقم بشكل مختلف)
export async function stampPdf(blob) {
  const doc = await PDFDocument.load(await blob.arrayBuffer());
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  doc.getPages().forEach((p, i) => {
    const box = p.getCropBox();
    const label = `[p ${i + 1}]`;
    const size = Math.max(8, Math.min(box.width, box.height) / 45);
    const w = font.widthOfTextAtSize(label, size);
    const x = box.x + 4;
    const y = box.y + 4;
    p.drawRectangle({ x, y, width: w + 8, height: size + 5, color: rgb(1, 1, 1), opacity: 0.9 });
    p.drawText(label, { x: x + 4, y: y + 3, size, font, color: rgb(0.8, 0, 0) });
  });
  return new Blob([await doc.save()], { type: 'application/pdf' });
}

function abortIf(signal) {
  if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
}

async function renderToJpeg(page, dpi, q, canvas, maxSide = 4000) {
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(dpi / 72, maxSide / Math.max(base.width, base.height));
  const v = page.getViewport({ scale });
  canvas.width = Math.ceil(v.width);
  canvas.height = Math.ceil(v.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: v }).promise;
  page.cleanup();
  const jpg = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', q));
  return { bytes: await jpg.arrayBuffer(), width: base.width, height: base.height };
}

// تقدير الحجم بعد الضغط من عينة صفحات
export async function estimateCompressed(blob, level, from = 1, to) {
  const { dpi, q } = LEVELS[level];
  const src = await openPdf(blob);
  to = Math.min(to || src.numPages, src.numPages);
  const total = to - from + 1;
  const samples = [...new Set([from, Math.round(from + total * 0.3), Math.round(from + total * 0.6), to])].filter((n) => n >= from && n <= to);
  const canvas = document.createElement('canvas');
  canvas.dir = 'ltr';
  let sum = 0;
  for (const n of samples) sum += (await renderToJpeg(await src.getPage(n), dpi, q, canvas)).bytes.byteLength;
  await src.destroy();
  return Math.round((sum / samples.length) * total * 1.03 + 20000);
}

// الضغط: كل صفحة بتتحول لصورة JPEG بجودة أقل ونبني PDF جديد
export async function compressPdf(blob, { level, from = 1, to, onProgress, signal }) {
  const { dpi, q } = LEVELS[level];
  const src = await openPdf(blob);
  to = Math.min(to || src.numPages, src.numPages);
  const out = await PDFDocument.create();
  const canvas = document.createElement('canvas');
  canvas.dir = 'ltr';
  try {
    for (let n = from; n <= to; n++) {
      abortIf(signal);
      const r = await renderToJpeg(await src.getPage(n), dpi, q, canvas);
      const img = await out.embedJpg(r.bytes);
      out.addPage([r.width, r.height]).drawImage(img, { x: 0, y: 0, width: r.width, height: r.height });
      onProgress?.((n - from + 1) / (to - from + 1));
    }
  } finally {
    await src.destroy();
    canvas.width = canvas.height = 0;
  }
  return new Blob([await out.save()], { type: 'application/pdf' });
}

// نسخة خفيفة للرفع بس: الملفات المتصوّرة (صور تقيلة) بتتحول لصور 2000 بكسل
// Gemini أصلًا بيصغّر الصفحات قبل ما يقراها، فالدقة مش بتقل لكن الرفع بيبقى أسرع بكتير
export const HEAVY_PAGE_BYTES = 350 * 1024;
export async function optimizeForUpload(blob, pages, { onProgress, signal } = {}) {
  if (!pages || blob.size / pages < HEAVY_PAGE_BYTES) return null; // ملف نصي خفيف أصلًا
  const src = await openPdf(blob);
  const out = await PDFDocument.create();
  const canvas = document.createElement('canvas');
  canvas.dir = 'ltr';
  try {
    for (let n = 1; n <= src.numPages; n++) {
      abortIf(signal);
      const r = await renderToJpeg(await src.getPage(n), 220, 0.72, canvas, 2000);
      const img = await out.embedJpg(r.bytes);
      out.addPage([r.width, r.height]).drawImage(img, { x: 0, y: 0, width: r.width, height: r.height });
      onProgress?.(n / src.numPages);
    }
  } finally {
    await src.destroy();
    canvas.width = canvas.height = 0;
  }
  const res = new Blob([await out.save()], { type: 'application/pdf' });
  return res.size < blob.size * 0.7 ? res : null; // لو الفرق صغير نرفع الأصلي
}

// قص صفحات معينة بدون أي فقد في الجودة
export async function extractPages(blob, from, to) {
  const src = await PDFDocument.load(await blob.arrayBuffer());
  const out = await PDFDocument.create();
  const idx = [];
  for (let i = from - 1; i < Math.min(to, src.getPageCount()); i++) idx.push(i);
  (await out.copyPages(src, idx)).forEach((p) => out.addPage(p));
  return new Blob([await out.save()], { type: 'application/pdf' });
}

// تقسيم لأجزاء كل جزء عدد صفحات محدد
export async function splitPdf(blob, chunk, onProgress) {
  const src = await PDFDocument.load(await blob.arrayBuffer());
  const total = src.getPageCount();
  const parts = [];
  for (let s = 0; s < total; s += chunk) {
    const out = await PDFDocument.create();
    const idx = [];
    for (let i = s; i < Math.min(s + chunk, total); i++) idx.push(i);
    (await out.copyPages(src, idx)).forEach((p) => out.addPage(p));
    parts.push({ from: s + 1, to: s + idx.length, blob: new Blob([await out.save()], { type: 'application/pdf' }) });
    onProgress?.(Math.min(s + chunk, total) / total);
  }
  return parts;
}

// تصغير صورة (أبعاد + جودة)
export async function compressImage(blob, maxSide = 2048, q = 0.8) {
  const bmp = await createImageBitmap(blob);
  const s = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * s);
  c.height = Math.round(bmp.height * s);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close?.();
  const out = await new Promise((r) => c.toBlob(r, 'image/jpeg', q));
  return { blob: out, width: c.width, height: c.height };
}
