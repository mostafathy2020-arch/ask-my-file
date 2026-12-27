// تحويل بسيط وآمن للـ Markdown اللي بيرجعه Gemini إلى HTML، والتعامل مع المصادر [[ملف|صفحة]]
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const CITE = /\[\[\s*([^[\]|]*?)\s*\|\s*([^[\]|]*?)\s*\]\]/g;
export const cleanName = (n) => String(n).replace(/[[\]|]/g, ' ').trim();

// اتجاه النص: عربي لو فيه نسبة معقولة عربي (حتى لو بادئ بكلمة إنجليزي)
export function dirOf(src) {
  const text = String(src).replace(CITE, ''); // اسم الملف مش من الكلام
  const ar = (text.match(/[\u0600-\u06FF]/g) || []).length;
  const la = (text.match(/[A-Za-z]/g) || []).length;
  return ar + la && ar / (ar + la) < 0.3 ? 'ltr' : 'rtl';
}

// الموديل بيكتب رقم الملف [[1|5]] — بنخزن اسم الملف بداله علشان يفضل صح لو الملفات اتغيرت
// keep: للرسايل القديمة، المصدر اللي ملفه اتحذف بيفضل زي ما هو
export const citesToNames = (text, docs, keep = false) =>
  text.replace(CITE, (m, f, p) => {
    const exact = docs.find((x) => cleanName(x.name) === f);
    const num = /^\D{0,12}(\d{1,3})$/.exec(f)?.[1];
    if (keep && !exact && !num) return m;
    const d = exact || docs[num - 1] || (docs.length === 1 ? docs[0] : null);
    const page = p.replace(/[^\d,،\-–]/g, '') || '1';
    return d ? `[[${cleanName(d.name)}|${page}]]` : '';
  });

const TEX = { times: '×', cdot: '·', div: '÷', pm: '±', le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠', approx: '≈', rightarrow: '→', to: '→', Rightarrow: '⇐', leftarrow: '←', infty: '∞', sum: 'Σ', pi: 'π', alpha: 'α', beta: 'β', gamma: 'γ', theta: 'θ', lambda: 'λ', mu: 'μ', sigma: 'σ', Delta: 'Δ', delta: 'δ', omega: 'ω', circ: '°', quad: ' ', qquad: ' ' };
const SUP = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹', '-': '⁻', '+': '⁺', n: 'ⁿ' };
function plainMath(s) {
  for (let i = 0; i < 4; i++) {
    s = s
      .replace(/\\(?:text|mathrm|mathbf|textbf|mathit|operatorname)\s*\{([^{}]*)\}/g, '$1')
      .replace(/\\d?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, (m, a, b) => `${/[\s+\-]/.test(a.trim()) ? `(${a})` : a} ÷ ${/[\s+\-]/.test(b.trim()) ? `(${b})` : b}`)
      .replace(/\\sqrt\s*\{([^{}]*)\}/g, '√($1)');
  }
  return s
    .replace(/\\(?:(?:left|right|displaystyle)(?![A-Za-z])|[,;!:])/g, '')
    .replace(/\\([A-Za-z]+)/g, (m, c) => TEX[c] ?? c)
    .replace(/\\([%$#&_{}])/g, '$1')
    .replace(/\^\{?([\d+\-n]+)\}?/g, (m, e) => [...e].map((c) => SUP[c]).join(''))
    .replace(/_\{([^{}]*)\}/g, '$1')
    .replace(/[{}]/g, '');
}

// الموديل ساعات بيكتب رموز برمجية (LaTeX، HTML، علامات مصدر مكسورة): بنرجّعها كلام عادي
export function cleanAnswer(src) {
  return String(src || '')
    .replace(/^[ \t]*(?:```|~~~)[^\n]*$/gm, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/<\/?(?:strong|b)>/gi, '**')
    .replace(/<\/?(?:p|div|span|u|i|em|ul|ol|li|h\d|font|center|sub|sup|table|tr|td|th|thead|tbody|mark|small|code|pre)(?:\s[^<>]*)?>/gi, '')
    // [[1|2], [1|3]] و [[1|2]، [2|3]] و [1|2]
    .replace(/\[{1,2}\s*[^[\]|\n]{1,120}\|[^[\]|\n]{1,40}\](?:\s*[,،;و]?\s*\[\s*[^[\]|\n]{1,120}\|[^[\]|\n]{1,40}\])*\]?/g, (m) => {
      const all = [...m.matchAll(/\[\s*([^[\]|]+?)\s*\|\s*([^[\]|]+?)\s*\]/g)];
      return all.map((x) => `[[${x[1]}|${x[2]}]]`).join(' ');
    })
    .replace(/\$\$([\s\S]{1,600}?)\$\$/g, (m, t) => plainMath(t).trim())
    .replace(/\\\[([\s\S]{1,600}?)\\\]/g, (m, t) => plainMath(t).trim())
    .replace(/\\\(([\s\S]{1,300}?)\\\)/g, (m, t) => plainMath(t).trim())
    .replace(/\$([^$\n]{1,200})\$/g, (m, t) => (/[\\^_=+×*/<>]|^\s*[A-Za-z]\w?\s*$/.test(t) ? plainMath(t).trim() : m))
    .replace(/\\(?:frac|dfrac|sqrt|text|times|cdot|div|rightarrow|Rightarrow|leq?|geq?|neq?|approx|pm)(?![A-Za-z])[^\n]*/g, plainMath)
    .replace(/\*{3}([^*\n]+)\*{3}/g, '**$1**')
    .replace(/^([ \t]*)(?:[-*•]|\d+[.)])[ \t]+(#{1,6}[ \t])/gm, '$2')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/→/g, dirOf(src) === 'rtl' ? '←' : '→'); // السهم يمشي مع اتجاه القراية
}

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
    // العنوان الجانبي في أول السطر (زي "التعريف:") بياخد لون العناوين
    .replace(/^\s*\*\*([^*]+?)(:?)\*\*(\s*:)?/, (m, t, a, b) => `<strong${a || b ? ' class="lead"' : ''}>${t}${a}</strong>${b || ''}`)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*\*/g, '')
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
    } else if ((m = l.match(/^\s*(#{1,6})\s+(.*)/) || l.match(/^\s*(\*\*)([^*]+)\*\*\s*:?\s*$/))) {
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

// عكس md(): بيرجّع الإجابة بعد ما المستخدم يعدّلها على الشاشة لنفس صيغة التخزين
export function htmlToMd(root) {
  const text = (n) => {
    if (n.nodeType === 3) return n.data.replace(/\u00a0/g, ' ');
    if (n.nodeType !== 1) return '';
    if (n.dataset.src) return `[[${n.dataset.src}]]`;
    if (n.tagName === 'BR') return '\n';
    const t = [...n.childNodes].map(text).join('');
    const wrap = { STRONG: '**', B: '**', EM: '*', CODE: '`' }[n.tagName];
    return wrap && t.trim() && !t.includes('\n') ? wrap + t.trim() + wrap + (/\s$/.test(t) ? ' ' : '') : t;
  };
  const line = (n) => text(n).trim();
  const block = (n) => {
    if (n.nodeType === 3) return n.data.trim();
    if (/^H\d$/.test(n.tagName)) return line(n).split(/\n+/).map((t, i) => (i ? t : '## ' + t)).join('\n\n');
    if (n.tagName === 'UL' || n.tagName === 'OL')
      return [...n.children]
        .map((li) => {
          const mark = (li.classList.contains('sub') ? '  ' : '') + (n.tagName === 'OL' ? li.querySelector('.mk')?.textContent.trim() || '1.' : '-') + ' ';
          const body = [...li.childNodes].filter((c) => !c.classList?.contains('mk')).map(text).join('').trim();
          return body && body.split(/\n+/).map((t, i) => (i ? '  - ' : mark) + t.trim()).join('\n'); // سطر جديد = نقطة جديدة
        })
        .filter(Boolean)
        .join('\n');
    if (n.classList?.contains('tbl')) {
      const rows = [...n.querySelectorAll('tr')].map((r) => '| ' + [...r.children].map((c) => line(c).replace(/\n+/g, '<br>')).join(' | ') + ' |');
      const cols = n.querySelector('tr')?.children.length || 1;
      return [rows[0], '|' + '---|'.repeat(cols), ...rows.slice(1)].join('\n');
    }
    return line(n);
  };
  return [...root.childNodes].map(block).filter(Boolean).join('\n\n');
}
