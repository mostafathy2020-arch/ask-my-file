// تجميع المحادثة في ملف PDF: السؤال والإجابة بس، بترتيب الشات
// المتصفح بيرتّب النص (عربي + إنجليزي) وإحنا بننقل كل سطر لمكانه على صفحات A4
import { md, esc, dirOf } from './md.js';

const PAGE_W = 595;
const PAGE_H = 842;
const MARGIN = 44;
const SCALE = 2.4;
const FONT = '"Plex AR", "Segoe UI", Tahoma, sans-serif';

const CSS = `
:host{all:initial}
*{box-sizing:border-box;margin:0;padding:0}
.doc{width:${PAGE_W - MARGIN * 2}px;font:400 12.5px/1.85 ${FONT};color:#1e1b3a;direction:rtl;overflow-wrap:anywhere}
.q{display:flex;gap:9px;background:#ffe8a3;padding:7px 11px;font-weight:700;font-size:13.5px;line-height:1.7;margin-bottom:9px}
.q .t{flex:1;white-space:pre-wrap}
.a{padding:0 11px;margin-bottom:26px}
p{margin-bottom:6px}
h3{font-size:15.5px;font-weight:700;margin:12px 0 4px;color:#2440d0}
.lead{color:#2440d0}
strong,th{font-weight:700} em{font-style:normal}
ul,ol{list-style:none;margin-bottom:6px}
li{display:flex;gap:7px;margin-bottom:2px} li.sub{padding-inline-start:16px} li>div{flex:1;min-width:0}
table{border-collapse:collapse;width:100%;margin:6px 0 10px;font-size:11.5px}
th,td{border:1px solid #b9b6cf;padding:4px 8px;text-align:start;vertical-align:top} th{background:#f1f0f8}
code{font-family:inherit}`;

function locateTable(items) {
  const many = new Set(items.filter((i) => i.found).map((i) => i.file)).size > 1;
  return `<table><thead><tr><th>العنوان</th>${many ? '<th>الملف</th>' : ''}<th>من صفحة</th><th>إلى صفحة</th></tr></thead><tbody>${items
    .map((i) =>
      i.found
        ? `<tr><td>${esc(i.title || '')}</td>${many ? `<td>${esc(i.file || '')}</td>` : ''}<td>${i.start_page ?? '—'}</td><td>${i.end_page ?? i.start_page ?? '—'}</td></tr>`
        : `<tr><td>${esc(i.title || '')}</td>${many ? '<td>—</td>' : ''}<td>مش موجود</td><td>—</td></tr>`
    )
    .join('')}</tbody></table>`;
}

// كل سطر نص بمكانه وخطه
function collectText(root, ox, oy) {
  const out = [];
  const range = document.createRange();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n; (n = walker.nextNode()); ) {
    if (n.parentElement.closest('style') || !n.data.trim()) continue;
    const cs = getComputedStyle(n.parentElement);
    let cur = null;
    const add = (a, b, r) => {
      if (!r.width) return;
      if (cur && Math.abs(cur.top - r.top) < 3) {
        cur.b = b;
        cur.left = Math.min(cur.left, r.left);
      } else {
        cur = { a, b, left: r.left, top: r.top, h: r.height, node: n, font: `${cs.fontWeight} ${cs.fontSize} ${FONT}`, dir: cs.direction, color: cs.color };
        out.push(cur);
      }
    };
    for (const m of n.data.matchAll(/\S+/g)) {
      range.setStart(n, m.index);
      range.setEnd(n, m.index + m[0].length);
      const rects = [...range.getClientRects()];
      if (!rects.length) continue;
      if (rects.some((r) => Math.abs(r.top - rects[0].top) > 3)) {
        // كلمة طويلة اتكسرت على سطرين
        for (let i = m.index; i < m.index + m[0].length; i++) {
          range.setStart(n, i);
          range.setEnd(n, i + 1);
          const r = range.getClientRects()[0];
          if (r) add(i, i + 1, r);
        }
      } else add(m.index, m.index + m[0].length, { left: Math.min(...rects.map((r) => r.left)), top: rects[0].top, width: 1, height: rects[0].height });
    }
  }
  return out.map((s) => ({ text: s.node.data.slice(s.a, s.b).replace(/\s+/g, ' '), x: s.left - ox, y: s.top - oy, h: s.h, font: s.font, dir: s.dir, color: s.color, el: s.node.parentElement }));
}

// items: [{ q, a, items? }]
export async function chatToPdf(items, onProgress) {
  const { PDFDocument } = window.PDFLib;
  await Promise.all(['400', '700'].flatMap((w) => ['نص', 'Text'].map((t) => document.fonts.load(`${w} 13px "Plex AR"`, t))));

  const host = document.createElement('div');
  host.style.cssText = 'position:absolute;top:0;left:0;width:0;height:0;overflow:hidden;visibility:hidden';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML =
    `<style>${CSS}</style><div class="doc">` +
    items
      .map((it, i) => {
        const dir = dirOf(it.q);
        return `<div class="q" dir="${dir}"><span>${dir === 'rtl' ? 'س' : 'Q'}${i + 1}</span><span class="t">${esc(it.q)}</span></div><div class="a">${it.items ? locateTable(it.items) : md(it.a)}</div>`;
      })
      .join('') +
    '</div>';
  document.body.appendChild(host);

  try {
    const doc = root.querySelector('.doc');
    const o = doc.getBoundingClientRect();
    const box = (el) => {
      const r = el.getBoundingClientRect();
      return { x: r.left - o.left, y: r.top - o.top, w: r.width, h: r.height };
    };
    const text = collectText(doc, o.left, o.top);
    const boxes = [
      ...[...root.querySelectorAll('.q')].map((e) => ({ ...box(e), fill: '#ffe8a3' })),
      ...[...root.querySelectorAll('th')].map((e) => ({ ...box(e), fill: '#f1f0f8', stroke: '#b9b6cf' })),
      ...[...root.querySelectorAll('td')].map((e) => ({ ...box(e), stroke: '#b9b6cf' })),
    ];

    // تقسيم الصفحات عند حدود السطور: السؤال ميتفصلش عن أول إجابته، وصف الجدول ميتقطعش
    const H = PAGE_H - MARGIN * 2;
    const whole = [...root.querySelectorAll('.q')].filter((e) => e.offsetHeight < H / 2);
    const rows = [...root.querySelectorAll('tr')].filter((e) => e.offsetHeight < H);
    const units = [
      ...whole.map((e) => ({ top: box(e).y, bottom: box(e).y + box(e).h + 48 })),
      ...rows.map((e) => {
        // رأس الجدول بيفضل مع أول صف
        const next = e.closest('thead') && e.closest('table').querySelector('tbody tr');
        const keep = next && next.offsetHeight < H / 2 ? next.offsetHeight : 0;
        return { top: box(e).y, bottom: box(e).y + box(e).h + keep };
      }),
      ...text.filter((t) => !whole.includes(t.el.closest('.q')) && !rows.includes(t.el.closest('tr'))).map((t) => ({ top: t.y, bottom: t.y + t.h })),
    ].sort((a, b) => a.top - b.top);
    const starts = [0];
    for (const u of units) {
      const s = starts[starts.length - 1];
      if (u.bottom - s > H && u.top > s + 1) starts.push(u.top);
    }

    const pdf = await PDFDocument.create();
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(PAGE_W * SCALE);
    canvas.height = Math.round(PAGE_H * SCALE);
    const ctx = canvas.getContext('2d');
    let preview = '';
    for (let i = 0; i < starts.length; i++) {
      const from = starts[i];
      const to = starts[i + 1] ?? Infinity;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.setTransform(SCALE, 0, 0, SCALE, MARGIN * SCALE, (MARGIN - from) * SCALE);
      for (const b of boxes) {
        const top = Math.max(b.y, from);
        const bottom = Math.min(b.y + b.h, to, from + H + MARGIN / 2);
        if (bottom - top < 1) continue;
        if (b.fill) {
          ctx.fillStyle = b.fill;
          ctx.fillRect(b.x, top, b.w, bottom - top);
        }
        if (b.stroke) {
          ctx.strokeStyle = b.stroke;
          ctx.lineWidth = 0.8;
          ctx.strokeRect(b.x, top, b.w, bottom - top);
        }
      }
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      for (const t of text) {
        if (t.y < from - 0.5 || t.y >= to - 0.5) continue;
        ctx.font = t.font;
        ctx.direction = t.dir;
        ctx.fillStyle = t.color;
        const m = ctx.measureText(t.text);
        const asc = m.fontBoundingBoxAscent;
        ctx.fillText(t.text, t.x, t.y + (t.h - asc - m.fontBoundingBoxDescent) / 2 + asc);
      }
      const jpg = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.9));
      if (!i) preview = canvas.toDataURL('image/jpeg', 0.6);
      pdf.addPage([PAGE_W, PAGE_H]).drawImage(await pdf.embedJpg(await jpg.arrayBuffer()), { x: 0, y: 0, width: PAGE_W, height: PAGE_H });
      onProgress?.((i + 1) / starts.length);
    }
    canvas.width = canvas.height = 0;
    return { blob: new Blob([await pdf.save()], { type: 'application/pdf' }), pages: starts.length, preview };
  } finally {
    host.remove();
  }
}
