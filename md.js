// تحويل بسيط وآمن للـ Markdown اللي بيرجعه Gemini إلى HTML
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function inline(s) {
  return esc(s)
    .replace(/\[p\s*(\d{1,4})\]/g, '\u0001$1\u0002')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,،])/g, '$1<em>$2</em>')
    // أرقام الصفحات تبقى لينكات تفتح الصفحة
    .replace(/(صفحة|صفحات|الصفحة|الصفحات|ص\.?)\s*(\d{1,4})((?:\s*(?:[-–—]|إلى|الى|حتى|لـ?)\s*\d{1,4})?)/g, (m, w, a, rest) => {
      let out = `${w} <a class="pg" data-p="${a}">${a}</a>`;
      if (rest) out += rest.replace(/(\d{1,4})$/, '<a class="pg" data-p="$1">$1</a>');
      return out;
    })
    .replace(/\u0001(\d+)\u0002/g, '<a class="pg" data-p="$1">[ص $1]</a>');
}

export function md(src) {
  const lines = String(src || '').replace(/\r/g, '').split('\n');
  let html = '';
  let list = null;
  const close = () => {
    if (list) html += `</${list}>`;
    list = null;
  };
  const isRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const cells = (r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim()));
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let m;
    if (isRow(l) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      close();
      html += '<div class="tbl"><table><thead><tr>' + cells(l).map((c) => `<th>${c}</th>`).join('') + '</tr></thead><tbody>';
      i += 2;
      while (i < lines.length && isRow(lines[i])) html += '<tr>' + cells(lines[i++]).map((c) => `<td>${c}</td>`).join('') + '</tr>';
      i--;
      html += '</tbody></table></div>';
    } else if ((m = l.match(/^(#{1,6})\s+(.*)/))) {
      close();
      const n = Math.min(m[1].length + 2, 6);
      html += `<h${n}>${inline(m[2])}</h${n}>`;
    } else if ((m = l.match(/^\s*[-*•]\s+(.*)/))) {
      if (list !== 'ul') { close(); html += '<ul>'; list = 'ul'; }
      html += `<li>${inline(m[1])}</li>`;
    } else if ((m = l.match(/^\s*(\d+)[.)]\s+(.*)/))) {
      if (list !== 'ol') { close(); html += `<ol start="${m[1]}">`; list = 'ol'; }
      html += `<li>${inline(m[2])}</li>`;
    } else if (/^\s*(-{3,}|\*{3,})\s*$/.test(l)) {
      close();
      html += '<hr>';
    } else if (!l.trim()) {
      close();
    } else {
      close();
      html += `<p>${inline(l)}</p>`;
    }
  }
  close();
  return html;
}

export { esc };
