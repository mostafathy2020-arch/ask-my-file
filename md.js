// تحويل بسيط وآمن للـ Markdown اللي بيرجعه Gemini إلى HTML، والتعامل مع المصادر [[ملف|صفحة]]
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const CITE = /\[\[\s*([^[\]|]*?)\s*\|\s*([^[\]|]*?)\s*\]\]/g;
export const cleanName = (n) => String(n).replace(/[[\]|]/g, ' ').trim();

// اتجاه النص: عربي لو فيه نسبة معقولة عربي (حتى لو بادئ بكلمة إنجليزي)
export function dirOf(text) {
  const ar = (String(text).match(/[\u0600-\u06FF]/g) || []).length;
  const la = (String(text).match(/[A-Za-z]/g) || []).length;
  return ar + la && ar / (ar + la) < 0.3 ? 'ltr' : 'rtl';
}

// الموديل بيكتب رقم الملف [[1|5]] — بنخزن اسم الملف بداله علشان يفضل صح لو الملفات اتغيرت
export const citesToNames = (text, docs) =>
  text.replace(CITE, (m, f, p) => {
    const d = docs[+f - 1] || docs.find((x) => cleanName(x.name) === f) || (docs.length === 1 ? docs[0] : null);
    return d ? `[[${cleanName(d.name)}|${p}]]` : '';
  });
export const citesToNumbers = (text, docs) =>
  text.replace(CITE, (m, f, p) => {
    const i = docs.findIndex((d) => cleanName(d.name) === f);
    return i < 0 ? '' : `[[${i + 1}|${p}]]`;
  });

// شيل ملاحظات التطبيق (الموديل، الإيقاف...) من النص
export const dropNotes = (t) => String(t || '').replace(/\n*_\([^\n]*(?:اتجاوب بموديل|اتقطعت|اتوقف|وقف الإجابة)[^\n]*\)_/g, '');

// الإجابة لوحدها من غير أي مصادر: لملف الـ PDF والنسخ
export function plainAnswer(text) {
  return dropNotes(text)
    .replace(CITE, '')
    .replace(/\[p\s*\d+\]/gi, '')
    .replace(/[*_]*[(（][^()\n]*(?:صفحة|صفحات|الصفحة|ص\.?|pages?|p\.)\s*\d[^()\n]*[)）][*_]*/gi, '')
    .replace(/^[\s\d.#*\-•)]*(?:رقم الصفحة|أرقام الصفحات|الصفحة|المصدر|المصادر|sources?|page(?: number)?)[*\s]*(?::.*)?$/gim, '')
    .replace(/^.*(?:موجود|موجودة|مذكور|مذكورة|found|located)[^\n]*(?:صفحة|page)\s*(?:\d+|ال[أاتثرخسع]\S+)[^\n]*$/gim, '')
    .replace(/^(?=.{0,160}$).*(?:رقم الصفحة|أرقام الصفحات|page number).*$/gim, '')
    .replace(/^\s*بناءً?ا? على (?:ال)?(?:ملف|ملفات|مستند|مستندات)[^:\n]*?[،:]\s*(?:إليك الإجابة\s*:?)?/, '')
    .replace(/[ \t]+([.,،؛:)])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const defaultCite = () => '';

function inline(raw, cite) {
  const cites = [];
  const s = raw.replace(CITE, (m, f, p) => `\u0003${cites.push([f, p]) - 1}\u0004`);
  return esc(s)
    .replace(/&lt;br\s*\/?&gt;/gi, '<br>')
    .replace(/\[p\s*(\d{1,4})\]/g, '\u0001$1\u0002')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,،])/g, '$1<em>$2</em>')
    .replace(/(صفحة|صفحات|(?<![\u0600-\u06FF])ص\.?|\bpages?|\bp\.)\s*(\d{1,4})/gi, '$1 <a class="pg" data-p="$2">$2</a>')
    .replace(/\u0001(\d+)\u0002/g, '<a class="pg" data-p="$1">ص $1</a>')
    .replace(/\u0003(\d+)\u0004/g, (m, i) => cite(...cites[i]));
}

// cite(name, pages) بترجع HTML المصدر — من غيرها المصادر مش بتظهر
export function md(src, { cite = defaultCite, streaming = false } = {}) {
  let text = String(src || '').replace(/\r/g, '');
  if (streaming) text = text.replace(/\[\[?[^[\]]*\]?$/, ''); // مصدر لسه بيتكتب
  const inl = (t) => inline(t, cite);
  const lines = text.split('\n');
  const base = dirOf(text);
  const d = (t) => (dirOf(t) !== base && /[A-Za-z\u0600-\u06FF]/.test(t) ? ` dir="${dirOf(t)}"` : '');
  let html = '';
  let list = null;
  const close = () => {
    if (list) html += `</${list}>`;
    list = null;
  };
  const isRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const split = (r) => r.replace(CITE, (m) => m.replace('|', '\u0005')).trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim().replace(/\u0005/g, '|'));
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let m;
    if (isRow(l) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      close();
      html += '<div class="tbl"><table><thead><tr>' + split(l).map((c) => `<th>${inl(c)}</th>`).join('') + '</tr></thead><tbody>';
      i += 2;
      while (i < lines.length && isRow(lines[i])) html += '<tr>' + split(lines[i++]).map((c) => `<td${d(c)}>${inl(c)}</td>`).join('') + '</tr>';
      i--;
      html += '</tbody></table></div>';
    } else if ((m = l.match(/^\s*(#{1,6})\s+(.*)/))) {
      close();
      html += `<h3${d(m[2])}>${inl(m[2].replace(/\*\*/g, ''))}</h3>`;
    } else if ((m = l.match(/^(\s*)[-*•]\s+(.*)/))) {
      if (list !== 'ul') { close(); html += '<ul>'; list = 'ul'; }
      html += `<li${m[1].length > 1 ? ' class="sub"' : ''}><span class="mk">•</span><div${d(m[2])}>${inl(m[2])}</div></li>`;
    } else if ((m = l.match(/^\s*(\d+)[.)]\s+(.*)/))) {
      if (list !== 'ol') { close(); html += '<ol>'; list = 'ol'; }
      html += `<li><span class="mk">${m[1]}.</span><div${d(m[2])}>${inl(m[2])}</div></li>`;
    } else if (/^\s*(-{3,}|\*{3,})\s*$/.test(l)) {
      close();
    } else if (!l.trim()) {
      if (!/^\s*(?:[-*•]|\d+[.)])\s/.test(lines[i + 1] || '')) close();
    } else {
      close();
      html += `<p${d(l)}>${inl(l)}</p>`;
    }
  }
  close();
  return `<div class="md" dir="${base}">${html}</div>`;
}
