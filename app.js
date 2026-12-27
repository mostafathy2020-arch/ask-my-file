import { db } from './db.js';
import * as G from './gemini.js';
import * as P from './pdftools.js';
import { md, esc, dirOf, cleanName, citesToNames, citesToNumbers, dropNotes, plainAnswer, htmlToMd, cleanAnswer } from './md.js';
import { chatToPdf } from './export.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

// كل شات: { id, title, at, docs: [أرقام الكتب], messages: [...] }
const blankChat = () => ({ id: uid(), title: '', at: Date.now(), docs: [], messages: [] });
const runs = new Map(); // الشاتات اللي إجابتها بتتكتب دلوقتي: chat -> { ctrl, modelMsg, mEl }

const state = {
  docs: [],
  settings: { key: '', model: '', speed: 'fast' },
  chats: [], // الشاتات المحفوظة
  cur: null, // الشات المفتوح (الجديد الفاضي مبيتحفظش غير بعد أول سؤال)
  get chat() {
    return this.cur?.messages || [];
  },
  get busy() {
    return runs.has(this.cur);
  },
  mode: 'ask',
  pending: [], // مرفقات السؤال الحالي
  openId: null, // الكتاب المفتوح تفاصيله تحت الرف
};

/* ---------- أدوات صغيرة ---------- */
const MB = 1024 * 1024;
const fmtSize = (b) => (!b ? '0' : b < MB ? Math.max(1, Math.round(b / 1024)) + ' ك.ب' : (b / MB).toFixed(b < 10 * MB ? 1 : 0) + ' ميجا');
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const pagesLabel = (n) => (n === 1 ? 'صفحة واحدة' : n === 2 ? 'صفحتين' : `${n} ${n % 100 >= 3 && n % 100 <= 10 ? 'صفحات' : 'صفحة'}`);
const keyTag = () => state.settings.key.slice(-6);
const stripExt = (n) => n.replace(/\.[^.]+$/, '');

let toastTimer;
function toast(msg, ms = 3500, action) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('act', !!action);
  if (action) {
    const b = document.createElement('button');
    b.textContent = action.label;
    b.onclick = () => {
      t.classList.remove('show');
      action.fn();
    };
    t.append(b);
  }
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

function blobToBase64(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1]);
    r.onerror = () => rej(r.error);
    r.readAsDataURL(blob);
  });
}
const inlinePart = async (blob, mime) => ({ inline_data: { mime_type: mime, data: await blobToBase64(blob) } });

const thumbs = new Map();
function thumbUrl(doc) {
  if (!thumbs.has(doc.id)) thumbs.set(doc.id, URL.createObjectURL(doc.blob));
  return thumbs.get(doc.id);
}

// الملفات المتصوّرة التقيلة بتتخفف لوحدها قبل الرفع، فحجمها الأصلي مش عائق
const isOverLimit = (d) => d.type === 'pdf' && (d.pages > P.LIMIT_PAGES || (d.size > P.LIMIT_BYTES && d.size / d.pages < P.HEAVY_PAGE_BYTES));

// ألوان كعوب الكتب (كلها بتقبل كتابة بيضا)
const SPINES = ['#d03a20', '#2f4be0', '#0b7f58', '#b8246a', '#6b35c9', '#0e6786', '#8a4b12'];
function colorOf(d) {
  if (d.color == null) {
    const used = SPINES.map((_, i) => state.docs.filter((x) => x !== d && x.color === i).length);
    d.color = used.indexOf(Math.min(...used));
  }
  return SPINES[d.color];
}
const CAM_ICON = '<svg viewBox="0 0 24 24" width="34" height="34" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.4"/></svg>';
const SPIN = '<span class="spinner" aria-hidden="true"><i></i><i></i><i></i></span>';
// الملف ممكن يتمسح والرفع لسه شغال: منرجّعوش للتخزين
const saveDoc = (d) => (state.docs.includes(d) ? db.putDoc(d) : Promise.resolve());

/* ---------- التبويبات ---------- */
function showTab(name) {
  if (name !== 'chat') stopVoice();
  document.body.dataset.tab = name;
  $$('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + name));
  $$('.nav button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  if (name === 'chat') {
    renderChatDocs();
    if (!$('.editing')) renderMessages(); // منضيعش تعديل مفتوح
  }
  if (name === 'settings') renderStorage();
  window.scrollTo(0, name === 'chat' ? document.body.scrollHeight : 0);
}
$$('.nav button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
$('#goChat').addEventListener('click', () => showTab('chat'));

/* ---------- إضافة الملفات ---------- */
function setDocBusy(msg) {
  const el = $('#docBusy');
  el.hidden = !msg;
  if (msg) el.innerHTML = `<div class="status row" style="margin:0">${SPIN}<span>${esc(msg)}</span></div>`;
}

// اسم مختلف لكل ملف: صور الموبايل ساعات كلها "image.jpg"، والمصدر بيتعرف بالاسم
function freeName(name, others = state.docs) {
  const taken = new Set(others.map((d) => cleanName(d.name)));
  const ext = name.slice(stripExt(name).length);
  let out = name;
  for (let i = 2; taken.has(cleanName(out)); i++) out = `${stripExt(name)} (${i})${ext}`;
  return out;
}

async function addFiles(files) {
  for (const f of files) {
    const isPdf = f.type === 'application/pdf' || /\.pdf$/i.test(f.name);
    const isImg = f.type.startsWith('image/');
    if (!isPdf && !isImg) {
      toast(`"${f.name}" مش PDF ولا صورة`);
      continue;
    }
    setDocBusy(`بيجهّز "${f.name}"…`);
    try {
      const doc = { id: uid(), name: freeName(f.name), createdAt: Date.now(), selected: true };
      if (isPdf) {
        let pages;
        try {
          pages = await P.pageCount(f);
        } catch (e) {
          if (e?.name === 'PasswordException') throw new Error(`"${f.name}" محمي بكلمة سر. افتحه واحفظه من غير باسورد الأول.`);
          throw new Error(`"${f.name}" مش ملف PDF سليم.`);
        }
        Object.assign(doc, { type: 'pdf', mime: 'application/pdf', blob: new Blob([f], { type: 'application/pdf' }), size: f.size, pages });
      } else {
        let blob = f;
        let mime = f.type;
        // الصور الكبيرة أو بصيغ غريبة بنحولها JPEG بحجم مناسب (Gemini بيقراها بنفس الدقة)
        if (f.size > 3 * MB || !/^image\/(png|jpeg|webp)$/.test(f.type)) {
          try {
            blob = (await P.compressImage(f, 2400, 0.85)).blob;
            mime = 'image/jpeg';
          } catch {}
        }
        Object.assign(doc, { type: 'image', mime, blob, size: blob.size, pages: 1, origSize: f.size });
      }
      await db.putDoc(doc);
      state.docs.push(doc);
      state.openId = doc.id;
      state.newId = doc.id;
      renderDocs();
      prefetch(doc);
      if (isOverLimit(doc)) toast(`"${doc.name}" أكبر من حد Gemini — استخدم زر "تصغير الملف"`, 5000);
    } catch (e) {
      toast(e.message || String(e), 6000);
    }
  }
  setDocBusy(null);
  renderDocs();
}

$('#shelf').addEventListener('change', (e) => {
  addFiles([...e.target.files]);
  e.target.value = '';
});
const dz = $('#dropzone');
dz.addEventListener('dragover', (e) => {
  e.preventDefault();
  dz.classList.add('drag');
});
dz.addEventListener('dragleave', () => dz.classList.remove('drag'));
dz.addEventListener('drop', (e) => {
  e.preventDefault();
  dz.classList.remove('drag');
  addFiles([...e.dataTransfer.files]);
});

/* ---------- قائمة الملفات ---------- */
function spineHtml(d, i) {
  const img = d.type === 'image';
  const w = img ? 74 : Math.round(44 + Math.min(34, Math.log2(d.pages + 1) * 4));
  const h = 158 + ((i * 37) % 5) * 9;
  const cls = ['spine', d.selected && 'on', d.id === state.openId && 'open', img && 'photo', d.id === state.newId && 'new'].filter(Boolean).join(' ');
  return `<button class="${cls}" data-id="${d.id}" style="--c:${colorOf(d)};--w:${w}px;--h:${h}px" aria-label="${esc(d.name)}${d.selected ? '، مختار' : ''}">
    <span class="title">${img ? `<img src="${thumbUrl(d)}" alt="">` : `<span dir="auto">${esc(stripExt(d.name))}</span>`}</span>
    <span class="pp">${img ? 'صورة' : d.pages + ' ص'}</span><span class="load" hidden></span></button>`;
}

function renderDocs() {
  const sel = state.docs.filter((d) => d.selected);
  if (!state.docs.some((d) => d.id === state.openId)) state.openId = state.docs[state.docs.length - 1]?.id ?? null;
  const shelf = $('#shelf');
  const x = shelf.scrollLeft;
  shelf.innerHTML =
    `<label class="add"><input type="file" multiple accept="application/pdf,image/*"><b>+</b>ضيف PDF<br>أو صور</label><button class="add cam-add" id="shelfCam">${CAM_ICON}صوّر<br>صفحة</button>` + state.docs.map(spineHtml).join('');
  shelf.scrollLeft = x;
  if (state.newId) shelf.querySelector('.spine.new')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  state.newId = null;
  $('#shelfNote').textContent = state.docs.length
    ? 'الكتاب الملوّن الطالع لفوق هو اللي بنجاوب منه. اضغط على أي كتاب تشوف تفاصيله.'
    : 'حط كتبك وملازمك على الرف، واسأل فيها بالعربي أو بالإنجليزي. الإجابة من ملفاتك بس.';
  $('#goChat').hidden = !sel.length;
  $('#goChat').textContent = sel.length === 1 ? 'اسأل في الكتاب ده' : sel.length === 2 ? 'اسأل في الملفين' : `اسأل في ${sel.length} ملفات`;
  const d = state.docs.find((x) => x.id === state.openId);
  $('#docList').innerHTML = d
    ? `<article class="doc" data-id="${d.id}" style="--c:${colorOf(d)}">
        <div class="name" dir="auto">${esc(stripExt(d.name))}</div>
        <div class="meta"><span>${d.type === 'pdf' ? pagesLabel(d.pages) : 'صورة'}</span><span>${fmtSize(d.size)}</span><span class="upstate">${upLabel(d)}</span></div>
        <label class="switch"><input type="checkbox" data-act="toggle" ${d.selected ? 'checked' : ''}> جاوب من الملف ده</label>
        <div class="actions">
          <button class="btn ghost small" data-act="view">افتحه</button>
          <button class="btn ${isOverLimit(d) ? '' : 'ghost'} small" data-act="shrink">صغّر حجمه</button>
          <button class="btn danger small" data-act="del">احذفه</button>
        </div>
      </article>`
    : '';
  state.docs.forEach(renderUpState);
}

$('#shelf').addEventListener('click', (e) => {
  if (e.target.closest('#shelfCam')) return openCamera((f) => addFiles([f]), () => $('.add input').click());
  const b = e.target.closest('.spine');
  if (!b) return;
  state.openId = b.dataset.id;
  renderDocs();
});

$('#docList').addEventListener('click', async (e) => {
  const t = e.target.closest('[data-act]');
  if (!t) return;
  const doc = state.docs.find((d) => d.id === t.closest('.doc').dataset.id);
  if (!doc) return;
  const act = t.dataset.act;
  if (act === 'toggle') {
    doc.selected = t.checked;
    renderDocs();
    await saveDoc(doc);
    prefetch(doc);
  } else if (act === 'view') openViewer(doc, 1);
  else if (act === 'shrink') openShrink(doc);
  else if (act === 'del') {
    if (!confirm(`حذف "${doc.name}" من الموبايل؟`)) return;
    await db.delDoc(doc.id);
    state.docs = state.docs.filter((d) => d !== doc);
    if (thumbs.has(doc.id)) URL.revokeObjectURL(thumbs.get(doc.id));
    thumbs.delete(doc.id);
    renderDocs();
  }
});

async function addDerivedDoc(src, blob, suffix) {
  const pages = await P.pageCount(blob);
  const doc = {
    id: uid(),
    name: `${stripExt(src.name)} ${suffix}.pdf`,
    createdAt: Date.now(),
    selected: true,
    type: 'pdf',
    mime: 'application/pdf',
    blob,
    size: blob.size,
    pages,
  };
  await db.putDoc(doc);
  state.docs.push(doc);
  state.openId = state.newId = doc.id;
  prefetch(doc);
  return doc;
}

/* ---------- تصغير الملف ---------- */
let shrinkCtrl = null;
function openShrink(doc) {
  const dlg = $('#shrinkDlg');
  const body = $('#shrinkBody');
  if (doc.type === 'image') {
    body.innerHTML = `
      <div class="summary"><div><span class="muted small">الحجم الحالي</span><b>${fmtSize(doc.size)}</b></div><div><span class="muted small">الحالة</span><b>${doc.size > 7 * MB ? 'كبيرة' : 'مناسبة'}</b></div></div>
      <p class="muted small">الصورة بتتصغر لأبعاد أقل وجودة أقل. Gemini بيقرا الصور كويس حتى 1600 بكسل.</p>
      <div class="opts">
        <label class="opt"><input type="radio" name="isz" value="2048" checked> خفيف — 2048 بكسل</label>
        <label class="opt"><input type="radio" name="isz" value="1600"> متوسط — 1600 بكسل</label>
        <label class="opt"><input type="radio" name="isz" value="1200"> قوي — 1200 بكسل</label>
      </div>
      <button class="btn block" id="doImg">صغّر الصورة</button>`;
    $('#doImg').onclick = async () => {
      const side = +body.querySelector('input[name=isz]:checked').value;
      const r = await P.compressImage(doc.blob, side, side >= 2048 ? 0.8 : 0.7);
      doc.blob = r.blob;
      doc.mime = 'image/jpeg';
      doc.size = r.blob.size;
      doc.gemini = doc._inline = null;
      if (thumbs.has(doc.id)) URL.revokeObjectURL(thumbs.get(doc.id));
      thumbs.delete(doc.id);
      await saveDoc(doc);
      renderDocs();
      dlg.close();
      toast(`الصورة بقت ${fmtSize(doc.size)}`);
      prefetch(doc);
    };
    dlg.showModal();
    return;
  }

  const over = isOverLimit(doc);
  const suggestedChunk = Math.max(1, Math.min(P.LIMIT_PAGES, Math.floor((doc.pages * P.SAFE_BYTES) / doc.size), Math.ceil(doc.pages / 2)));
  body.innerHTML = `
    <div class="summary">
      <div><span class="muted small">الحجم</span><b>${fmtSize(doc.size)}</b><span class="muted small">الحد: 50 ميجا</span></div>
      <div><span class="muted small">الصفحات</span><b>${doc.pages}</b><span class="muted small">الحد: 1000 صفحة</span></div>
    </div>
    <p class="${over ? '' : 'muted'}">${
      over
        ? 'الملف ده أكبر من اللي Gemini يقدر يقراه مرة واحدة. اختار طريقة من دول:'
        : 'الملف في حدود Gemini. التصغير اختياري — بيسرّع الرفع ويوفر مساحة.'
    }</p>

    <section>
      <h3>١) اختار جزء من الملف — بدون أي فقد في الجودة</h3>
      <p class="muted small">لو عايز فصل أو جزء معين بس. ده كمان بيحدد الصفحات اللي هيتعمل لها ضغط تحت.</p>
      <div class="range">من صفحة <input id="rFrom" type="number" min="1" max="${doc.pages}" value="1" inputmode="numeric"> إلى <input id="rTo" type="number" min="1" max="${doc.pages}" value="${doc.pages}" inputmode="numeric"></div>
      <button class="btn ghost block" id="doExtract">استخرج الصفحات دي كملف جديد</button>
    </section>

    <section>
      <h3>٢) ضغط الحجم</h3>
      <p class="muted small">بيحوّل الصفحات لصور أخف. Gemini بيقرا الصور كويس، بس الضغط القوي ممكن يصعّب قراية الخط الصغير جدًا. بيتطبق على الصفحات اللي اخترتها فوق.</p>
      <div class="opts">
        <label class="opt"><input type="radio" name="lvl" value="auto" checked> <span><b>تلقائي</b> — أقل ضغط يخلّي الملف تحت 45 ميجا</span></label>
        ${Object.entries(P.LEVELS)
          .map(([k, v]) => `<label class="opt"><input type="radio" name="lvl" value="${k}"> ${v.label}<span class="est" data-est="${k}"></span></label>`)
          .join('')}
      </div>
      <div class="row" style="margin-top:0">
        <button class="btn ghost small" id="doEstimate">احسب الحجم المتوقع</button>
      </div>
      <button class="btn block" id="doCompress">ابدأ الضغط</button>
    </section>

    <section>
      <h3>٣) تقسيم لأجزاء</h3>
      <p class="muted small">كل جزء بيبقى ملف لوحده من غير فقد جودة، وتقدر تسأل فيهم كلهم مع بعض. مفيد للكتب أكتر من 1000 صفحة.</p>
      <div class="range">كل جزء <input id="chunk" type="number" min="1" max="${P.LIMIT_PAGES}" value="${suggestedChunk}" inputmode="numeric"> صفحة</div>
      <button class="btn ghost block" id="doSplit">قسّم الملف</button>
    </section>

    <div id="shrinkProg" hidden>
      <div class="progress"><i></i></div>
      <div class="row" style="margin-top:.2rem"><span id="progText" class="muted"></span><span class="spacer" style="flex:1"></span><button class="btn ghost small" id="cancelShrink">إلغاء</button></div>
    </div>`;

  const range = () => {
    let a = Math.max(1, Math.min(doc.pages, parseInt($('#rFrom').value) || 1));
    let b = Math.max(1, Math.min(doc.pages, parseInt($('#rTo').value) || doc.pages));
    if (a > b) [a, b] = [b, a];
    return [a, b];
  };
  const prog = (p, text) => {
    $('#shrinkProg').hidden = p == null;
    if (p != null) {
      $('#shrinkProg i').style.width = Math.round(p * 100) + '%';
      $('#progText').textContent = text;
    }
    $$('#shrinkBody section .btn').forEach((b) => (b.disabled = p != null));
  };
  const finish = (msg) => {
    prog(null);
    renderDocs();
    dlg.close();
    toast(msg, 6000);
  };
  const fail = (e) => {
    prog(null);
    if (e?.name !== 'AbortError') toast('حصلت مشكلة: ' + (e.message || e), 6000);
  };
  const unselectSource = async () => {
    doc.selected = false;
    await db.putDoc(doc);
  };

  $('#cancelShrink').onclick = () => shrinkCtrl?.abort();

  $('#doExtract').onclick = async () => {
    const [a, b] = range();
    if (a === 1 && b === doc.pages) return toast('غيّر أرقام الصفحات الأول');
    try {
      prog(0.3, 'بيستخرج الصفحات…');
      const blob = await P.extractPages(doc.blob, a, b);
      const nd = await addDerivedDoc(doc, blob, `(ص ${a}-${b})`);
      await unselectSource();
      finish(`اتعمل "${nd.name}" — ${fmtSize(nd.size)}. الأصلي اتلغى اختياره.`);
    } catch (e) {
      fail(e);
    }
  };

  $('#doEstimate').onclick = async () => {
    const [a, b] = range();
    prog(0, 'بيحسب الحجم المتوقع…');
    try {
      const keys = Object.keys(P.LEVELS);
      for (let i = 0; i < keys.length; i++) {
        const est = await P.estimateCompressed(doc.blob, keys[i], a, b);
        body.querySelector(`[data-est="${keys[i]}"]`).textContent = '≈ ' + fmtSize(est);
        prog((i + 1) / keys.length, 'بيحسب الحجم المتوقع…');
      }
    } catch (e) {
      fail(e);
    }
    prog(null);
  };

  $('#doCompress').onclick = async () => {
    const [a, b] = range();
    let level = body.querySelector('input[name=lvl]:checked').value;
    shrinkCtrl = new AbortController();
    try {
      if (level === 'auto') {
        prog(0, 'بيختار أنسب درجة ضغط…');
        level = 'strong';
        for (const k of ['light', 'medium']) {
          if ((await P.estimateCompressed(doc.blob, k, a, b)) <= P.SAFE_BYTES) {
            level = k;
            break;
          }
        }
      }
      if (b - a + 1 > P.LIMIT_PAGES) toast('تنبيه: الصفحات أكتر من 1000 — بعد الضغط استخدم التقسيم كمان.', 6000);
      const blob = await P.compressPdf(doc.blob, {
        level,
        from: a,
        to: b,
        signal: shrinkCtrl.signal,
        onProgress: (p) => prog(p, `بيضغط (${P.LEVELS[level].label.split(' ')[0]})… ${Math.round(p * (b - a + 1))}/${b - a + 1} صفحة`),
      });
      // ملفات الـ PDF النصية أصلًا خفيفة، وتحويلها لصور بيكبّرها
      const srcShare = doc.size * ((b - a + 1) / doc.pages);
      if (blob.size >= srcShare) {
        prog(null);
        return toast('الملف ده أصلًا خفيف (نصّي)، والضغط هيكبّره بدل ما يصغّره. لو عايز تقلل استخدم "اختيار جزء" أو "التقسيم".', 7000);
      }
      const suffix = a === 1 && b === doc.pages ? '(مضغوط)' : `(ص ${a}-${b} مضغوط)`;
      const nd = await addDerivedDoc(doc, blob, suffix);
      await unselectSource();
      const warn = nd.size > P.LIMIT_BYTES ? ' لسه أكبر من 50 ميجا — جرّب "قوي" أو التقسيم.' : '';
      finish(`اتعمل "${nd.name}": ${fmtSize(doc.size)} ← ${fmtSize(nd.size)}.${warn}`);
    } catch (e) {
      fail(e);
    }
  };

  $('#doSplit').onclick = async () => {
    const chunk = Math.max(1, Math.min(P.LIMIT_PAGES, parseInt($('#chunk').value) || suggestedChunk));
    if (chunk >= doc.pages) return toast('عدد صفحات الجزء لازم يكون أقل من صفحات الملف');
    try {
      prog(0, 'بيقسم الملف…');
      const parts = await P.splitPdf(doc.blob, chunk, (p) => prog(p, `بيقسم الملف… ${Math.round(p * 100)}%`));
      let i = 1;
      let big = 0;
      for (const part of parts) {
        const nd = await addDerivedDoc(doc, part.blob, `(جزء ${i++} ص ${part.from}-${part.to})`);
        if (nd.size > P.LIMIT_BYTES) big++;
      }
      await unselectSource();
      finish(`اتقسم لـ ${parts.length} أجزاء.${big ? ` ${big} منهم لسه أكبر من 50 ميجا — اضغطهم.` : ''}`);
    } catch (e) {
      fail(e);
    }
  };

  dlg.showModal();
}
$('#shrinkDlg').addEventListener('close', () => shrinkCtrl?.abort());

/* ---------- عارض الصفحات ---------- */
const viewer = { doc: null, pdf: null, page: 1, total: 1, rendering: false, want: null };
async function openViewer(doc, page = 1) {
  if (!doc) return toast('مش لاقي الملف ده');
  const dlg = $('#viewerDlg');
  $('#vTitle').textContent = doc.name;
  if (!dlg.open) dlg.showModal();
  const isImg = doc.type === 'image';
  $('#vCanvas').hidden = isImg;
  $('#vImg').hidden = !isImg;
  $('.viewer-foot').hidden = isImg;
  if (isImg) {
    $('#vImg').src = thumbUrl(doc);
    return;
  }
  if (viewer.doc !== doc) {
    await viewer.pdf?.destroy();
    viewer.doc = doc;
    viewer.pdf = await P.openPdf(doc.blob);
    viewer.total = viewer.pdf.numPages;
  }
  $('#vTotal').textContent = viewer.total;
  goPage(page);
}
async function goPage(n) {
  n = Math.max(1, Math.min(viewer.total, parseInt(n) || 1));
  viewer.page = n;
  $('#vPage').value = n;
  if (viewer.rendering) {
    viewer.want = n;
    return;
  }
  viewer.rendering = true;
  try {
    const w = Math.min($('#vScroll').clientWidth - 24, 1000);
    await P.renderPage(viewer.pdf, n, $('#vCanvas'), w);
    $('#vScroll').scrollTop = 0;
  } catch (e) {
    toast('مقدرتش أعرض الصفحة: ' + e.message);
  }
  viewer.rendering = false;
  if (viewer.want != null) {
    const w = viewer.want;
    viewer.want = null;
    if (w !== n) goPage(w);
  }
}
$('#vClose').onclick = () => $('#viewerDlg').close();
$('#vNext').onclick = () => goPage(viewer.page + 1);
$('#vPrev').onclick = () => goPage(viewer.page - 1);
$('#vPage').addEventListener('change', (e) => goPage(e.target.value));

/* ---------- المحادثة ---------- */
const SYSTEM_PROMPT = `أنت "اسأل ملفك": مساعد بيجاوب من المستندات اللي المستخدم رفعها بس.

القواعد (إلزامية):
1) مصدرك الوحيد هو المستندات المرجعية المرفقة. ممنوع تضيف أي معلومة أو تعريف أو مثال أو رقم أو قانون من معرفتك العامة أو من النت، حتى لو متأكد منها.
2) قبل ما تجاوب راجع كل المستندات من أول صفحة لآخر صفحة، ومتقفش عند أول ملف أو أول نتيجة:
   - لو المعلومة موجودة في أكتر من ملف، اجمعها من كل الملفات. ولو كل ملف بيقولها بشكل مختلف، اكتب اللي في كل واحد بعلامة مصدره.
   - دوّر بالمعنى مش باللفظ: السؤال ممكن يكون بالعامية أو بمرادفات (أسباب = عوامل، صفات = خصائص، أنواع = أقسام = تصنيف) أو بلغة غير لغة الملف.
   - تطبيق قانون أو طريقة من الملف على أرقام السؤال، والمقارنة، والاستنتاج، والتلخيص من كلام الملف: كل ده يعتبر موجود في الملفات، فجاوب عليه عادي. واحسب الأرقام خطوة خطوة واتأكد من الناتج.
   - متقولش «المعلومة دي مش موجودة في الملفات اللي بعتها» غير لما تكون راجعت كل الصفحات وفعلًا مفيش حاجة عن الموضوع. ولو الموجود جزء بس، جاوب على الموجود وقول إيه الناقص. ممنوع التخمين أو التكملة من عندك.
3) المصدر: في آخر كل فقرة أو نقطة اكتب علامة المصدر بالشكل ده بالظبط: [[رقم الملف|رقم الصفحة]] — مثال: [[1|12]]. رقم الملف هو ترتيبه في المستندات، ورقم الصفحة هو رقم الختم الأحمر [p N] اللي في ركن الصفحة (مش الرقم المطبوع في الكتاب). للصور اكتب الصفحة 1. لو نفس المصدر لكل النقط اكتبه مرة واحدة في الآخر.
   ممنوع تكتب اسم الملف أو رقم الصفحة في الكلام نفسه بأي شكل تاني، وممنوع تعمل فقرة للمصادر أو لأرقام الصفحات، حتى لو المستخدم سأل عن الصفحة: علامة المصدر كفاية لأن التطبيق بيعرضها له.
4) الأسئلة: لو المستخدم بعت أسئلة (مكتوبة أو في صورة/ملف مرفق مع رسالته) حلّها كلها بالترتيب ومترقمة:
   - اختيار من متعدد: الاختيار الصح + الدليل من الملف.
   - صح وغلط: الحكم + التصحيح لو غلط + الدليل.
   - مقالي: إجابة منظمة من كلام الملف.
   - مسائل: الخطوات باستخدام القوانين والطرق الموجودة في الملف بس.
   ولو سؤال مالوش إجابة في الملفات قول كده صراحة.
   لو الأسئلة جاية في مرفق، اكتب نص كل سؤال كعنوان لوحده بالشكل ده: ## 1) نص السؤال — وتحته إجابته بالتفصيل. متسيبش ولا سؤال.
5) المرفقات اللي مع رسالة المستخدم نفسها هي الأسئلة، مش مصدر معلومات.
6) ابدأ بالإجابة على طول من غير مقدمات زي "بناءً على الملف". اقرا كلام الصفحات بدقة، ولو الصفحة متصوّرة بالميل أو مقلوبة لفّها في ذهنك واتأكد من كل كلمة من سياقها.
7) اللغة: المستندات ممكن تكون عربي أو إنجليزي أو الاتنين مع بعض، واقراهم كلهم بنفس الدقة. رد بلغة السؤال مش بلغة الملف: سؤال عربي = إجابة بالعربي الواضح، ولو المصطلح مكتوب بالإنجليزي في الملف اكتبه بين قوسين أول مرة، وسؤال إنجليزي = الإجابة كلها بالإنجليزي (والجملة بتاعة عدم الوجود تبقى: "This isn't in the files you sent."). لو طلب ترجمة، ترجم من نص الملف بس.
8) لو طلب جدول لازم الإجابة تبقى جدول Markdown. نسّق الإجابة: العنوان سطر لوحده بـ ## (مش نقطة)، والتفاصيل نقط بـ -، والكلمة المهمة بخط عريض. لو الإجابة سطر أو اتنين اكتبها عادي من غير عناوين. كل موضوع أو جزء في الإجابة ليه عنوان.
9) المستخدم طالب مش مبرمج: ممنوع أي رموز برمجية في الإجابة — لا LaTeX ولا علامات $ ولا HTML ولا JSON. المعادلات اكتبها كلام عادي زي: الناتج = (220 - العمر) × 70%. المسموح بس: ## للعناوين، - للنقط، ** للخط العريض، الجداول، وعلامة المصدر.`;

const LOCATE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          title: { type: 'STRING' },
          found: { type: 'BOOLEAN' },
          file: { type: 'STRING' },
          matched_heading: { type: 'STRING' },
          start_page: { type: 'INTEGER' },
          end_page: { type: 'INTEGER' },
          printed_start: { type: 'STRING' },
          printed_end: { type: 'STRING' },
          how_to_find: { type: 'STRING' },
        },
        required: ['title', 'found'],
      },
    },
  },
  required: ['items'],
};

function locatePrompt(titles, anyStamped) {
  const pageRule = anyStamped ? 'رقم الختم الأحمر [p N] اللي في ركن الصفحة' : 'ترتيب الصفحة في ملف الـ PDF (أول صفحة = 1)';
  return `حدد مكان كل عنوان من العناوين دي جوه المستندات المرجعية:
${titles}

لكل عنوان رجّع:
- title: العنوان زي ما أنا كتبته بالظبط.
- found: موجود ولا لا. اعتبره موجود لو الموضوع نفسه موجود حتى لو الصياغة مختلفة شوية.
- file: اسم الملف بالظبط زي ما هو مكتوب في المستندات.
- matched_heading: العنوان زي ما هو مكتوب فعلًا في الملف.
- start_page: رقم صفحة البداية = ${pageRule}.
- end_page: آخر صفحة في الموضوع — قبل ما يبدأ العنوان اللي بعده من نفس المستوى. (نفس طريقة الترقيم)
- printed_start / printed_end: رقم الصفحة المطبوع في الكتاب نفسه لو موجود ومختلف، وإلا سيبهم فاضيين.
- how_to_find: جملة قصيرة بالعربي تقولي أوصله إزاي (مثلًا: الفصل التالت بعد عنوان كذا، أو موجود في الفهرس). لو مش موجود قولي أقرب موضوع ليه في الملف لو فيه.
اتأكد من الصفحة الفعلية اللي العنوان مكتوب فيها، متعتمدش على الفهرس بس.`;
}

function setMode(mode) {
  state.mode = mode;
  $$('.segmented button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
  $('#input').placeholder = mode === 'ask' ? 'اكتب سؤالك' : 'كل عنوان في سطر';
  if (!state.chat.length) renderMessages();
}
$$('.segmented button').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));

function renderChatDocs() {
  const sel = state.docs.filter((d) => d.selected);
  $('#chatDocs').innerHTML = sel.length
    ? sel.map((d) => `<span class="ellipsis" style="--c:${colorOf(d)}">${esc(stripExt(d.name))}</span>`).join('')
    : '<span>مفيش كتاب مختار من الرف</span>';
}

function hintCard() {
  const box = (h, p, extra = '') => `<div class="hello"><h2>${h}</h2><p class="muted">${p}</p>${extra}</div>`;
  if (!state.settings.key) return box('ناقص خطوة واحدة', 'حط مفتاح Gemini المجاني وبعدها ابدأ اسأل.', '<button class="btn block" data-go="settings">افتح الإعدادات</button>');
  if (!state.docs.some((d) => d.selected)) return box('الرف فاضي', 'ضيف PDF أو صور، واختار الكتاب اللي عايز تسأل فيه.', '<button class="btn block" data-go="files">افتح الرف</button>');
  if (state.mode === 'locate') return box('بتدور على عنوان إيه؟', 'اكتب العناوين تحت، كل عنوان في سطر، وهقولك كل واحد بيبدأ وينتهي في صفحة كام.');
  const asks = ['لخّص أهم الأفكار في نقط', 'طلّع كل التعريفات المهمة', 'اعمل 10 أسئلة امتحان بإجاباتها'];
  return box('اسأل في كتابك', 'اكتب سؤالك، أو صوّر ورقة الأسئلة كلها بزر الكاميرا.', `<div class="asks">${asks.map((a) => `<button data-ask="${a}">${a}</button>`).join('')}</div>`);
}

// لسان المصدر: لون الكتاب + رقم الصفحة، واسم الكتاب في أول مرة بس
function citer() {
  const seen = new Set();
  return (name, pages) => {
    const doc = state.docs.find((d) => cleanName(d.name) === name);
    const p = pages.match(/\d+/)?.[0] || 1;
    const label = doc?.type === 'image' ? '' : `ص ${pages}`;
    const title = seen.has(name) && label ? '' : stripExt(name);
    seen.add(name);
    const short = title.length > 22 ? title.slice(0, 21) + '…' : title;
    return `<button class="cite" dir="rtl" style="--c:${doc ? colorOf(doc) : '#5b5878'}" data-cite="${doc?.id || ''}" data-p="${p}" data-src="${esc(name)}|${esc(pages)}" title="${esc(stripExt(name))}">${esc([short, label].filter(Boolean).join(' · '))}</button>`;
  };
}

function renderLocate(m) {
  const items = m.items || [];
  if (!items.length) return '<p>مقدرتش أطلع نتيجة. جرّب تكتب العناوين بشكل أوضح.</p>';
  const found = items.filter((i) => i.found).length;
  return (
    `<p class="muted small">لقيت ${found} من ${items.length} عنوان. الأرقام حسب ترتيب صفحات الملف.</p>` +
    items
      .map((it) => {
        if (!it.found)
          return `<div class="loc miss"><div class="t">${esc(it.title || '')}</div><div class="pages">مش موجود</div><div class="how">${esc(it.how_to_find || '')}</div></div>`;
        const doc = findDoc(it.file);
        const s = it.start_page;
        const e = it.end_page;
        const pages = s ? (e && e !== s ? `من صفحة <b>${s}</b> إلى صفحة <b>${e}</b> <span class="muted small">(${pagesLabel(Math.abs(e - s) + 1)})</span>` : `صفحة <b>${s}</b>`) : 'الصفحة مش محددة';
        const printed = it.printed_start ? `<div class="how">رقم الصفحة المطبوع في الكتاب: ${esc(it.printed_start)}${it.printed_end ? ' – ' + esc(it.printed_end) : ''}</div>` : '';
        const matched = it.matched_heading && it.matched_heading.trim() !== (it.title || '').trim() ? `<div class="how">مكتوب في الملف: «${esc(it.matched_heading)}»</div>` : '';
        const btns = doc && s ? `<div class="row"><button class="btn small" data-open="${doc.id}" data-p="${s}">افتح البداية</button>${e && e !== s ? `<button class="btn ghost small" data-open="${doc.id}" data-p="${e}">افتح النهاية</button>` : ''}</div>` : '';
        return `<div class="loc"><div class="t">${esc(it.title || '')}</div>${matched}<div class="pages">${pages}</div><div class="how">${esc(it.file || doc?.name || '')}</div>${printed}${it.how_to_find ? `<div class="how">${esc(it.how_to_find)}</div>` : ''}${btns}</div>`;
      })
      .join('')
  );
}

function locateAsText(m) {
  return (m.items || [])
    .map((it) =>
      it.found
        ? `${it.title}: ${it.file || ''} — من صفحة ${it.start_page ?? '?'} إلى ${it.end_page ?? it.start_page ?? '?'}${it.printed_start ? ` (مطبوع ${it.printed_start}${it.printed_end ? '-' + it.printed_end : ''})` : ''}`
        : `${it.title}: مش موجود`
    )
    .join('\n');
}

function fillModel(el, m) {
  el.classList.toggle('error', !!m.error);
  if (m.error) {
    el.innerHTML = `<p>${esc(m.text)}</p><button class="btn ghost small" data-retry style="margin-top:10px">جرّب تاني</button> <button class="btn danger small" data-del>احذف</button>`;
    return;
  }
  el.innerHTML = (m.mode === 'locate' && m.items ? renderLocate(m) : md(m.text, { cite: citer() })) + `<div class="tools"><button data-copy>انسخ</button>${m.items ? '' : '<button data-edit>عدّل</button>'}<button data-del>احذف</button></div>`;
}

function msgEl(m) {
  const el = document.createElement('div');
  el.className = 'msg ' + (m.role === 'user' ? 'user' : 'model');
  el._msg = m;
  if (m.role === 'user') {
    el.innerHTML = `<div class="q-text" dir="${dirOf(m.text)}"><span>${esc(m.text || 'حل الأسئلة اللي في المرفق')}</span></div>${m.atts?.length ? `<div class="q-att">مرفق: ${m.atts.map(esc).join('، ')}</div>` : ''}<div class="tools"><button data-edit>عدّل</button><button data-del>احذف</button></div>`;
  } else fillModel(el, m);
  return el;
}

function renderMessages() {
  syncBusy();
  const box = $('#messages');
  box.innerHTML = '';
  if (!state.chat.length) {
    box.innerHTML = hintCard();
    updateExportBtn();
    return;
  }
  const run = runs.get(state.cur);
  state.chat.forEach((m) => box.appendChild(run?.modelMsg === m ? run.mEl : msgEl(m)));
  updateExportBtn();
}

// بننزل مع الإجابة بس لو المستخدم واقف تحت (علشان يقدر يقرا فوق وهي بتتكتب)
const scrollBottom = (force) => follow(force);
function follow(force) {
  const left = document.documentElement.scrollHeight - window.innerHeight - window.scrollY;
  if (force || left < 160) window.scrollTo({ top: document.documentElement.scrollHeight });
}

/* الشات كله في PDF: السؤال والإجابة بس */
function chatPairs() {
  const out = [];
  state.chat.forEach((m, i) => {
    const a = state.chat[i + 1];
    if (m.role !== 'user' || a?.role !== 'model' || a.error) return;
    const text = plainAnswer(a.text);
    if (!text && !a.items?.length) return;
    out.push({ q: m.text || 'أسئلة من ورقة مرفقة', a: text, items: a.mode === 'locate' ? a.items : null });
  });
  return out;
}
function updateExportBtn() {
  $('#exportPdf').disabled = state.busy || !chatPairs().length;
}

$('#exportPdf').addEventListener('click', async () => {
  const pairs = chatPairs();
  if (!pairs.length) return;
  const body = $('#pdfBody');
  body.innerHTML = `<div class="status">${SPIN}<span>بيرتّب الأسئلة والإجابات…</span></div>`;
  $('#pdfDlg').showModal();
  try {
    const { blob, pages, preview } = await chatToPdf(pairs);
    const name = `أسئلة وإجابات ${new Date().toLocaleDateString('en-CA')}.pdf`;
    const file = new File([blob], name, { type: 'application/pdf' });
    body.innerHTML = `<img class="pdf-prev" src="${preview}" alt="أول صفحة من الملف">
      <p style="text-align:center">${pairs.length === 1 ? 'سؤال واحد' : pairs.length === 2 ? 'سؤالين' : pairs.length + (pairs.length > 10 ? ' سؤال' : ' أسئلة')} في ${pagesLabel(pages)}، ${fmtSize(blob.size)}</p>
      <button class="btn block" id="pdfSave">احفظه على الجهاز</button>
      ${navigator.canShare?.({ files: [file] }) ? '<button class="btn ghost block" id="pdfShare">ابعته لحد</button>' : ''}`;
    $('#pdfSave').onclick = () => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60e3);
      toast('اتحفظ في التنزيلات');
    };
    if ($('#pdfShare')) $('#pdfShare').onclick = () => navigator.share({ files: [file] }).catch(() => {});
  } catch (e) {
    console.error(e);
    body.innerHTML = `<p>مقدرتش أعمل الملف: ${esc(e.message || e)}</p>`;
  }
});

function findDoc(name, pool) {
  const docs = pool || state.docs.filter((d) => d.selected);
  if (!docs.length) return null;
  if (name) {
    const n = String(name).trim();
    const hit =
      docs.find((d) => d.name === n) ||
      docs.find((d) => n.includes(stripExt(d.name)) || stripExt(d.name).includes(stripExt(n))) ||
      state.docs.find((d) => d.name === n);
    if (hit) return hit;
  }
  return docs.find((d) => d.type === 'pdf') || docs[0];
}

$('#messages').addEventListener('click', (e) => {
  const box = e.target.closest('.msg');
  if (e.target.closest('[data-save]')) return saveEdit(box, false);
  if (e.target.closest('[data-reask]')) return saveEdit(box, true);
  if (e.target.closest('[data-cancel]')) return renderMessages();
  if (box?.classList.contains('editing')) return;
  if (e.target.closest('[data-edit]')) return startEdit(box);
  if (e.target.closest('[data-del]')) return deleteMsg(box._msg);
  const go = e.target.closest('[data-go]');
  if (go) return showTab(go.dataset.go);
  const sug = e.target.closest('[data-ask]');
  if (sug) {
    input.value = sug.dataset.ask;
    return send();
  }
  const c = e.target.closest('[data-cite]');
  if (c) {
    const doc = state.docs.find((d) => d.id === c.dataset.cite);
    return doc ? openViewer(doc, +c.dataset.p) : toast('الملف ده اتحذف من الرف');
  }
  if (e.target.closest('[data-retry]')) return retry(e.target.closest('.msg')._msg);
  const pg = e.target.closest('a.pg');
  if (pg) {
    // نحدد الملف من الجملة اللي فيها رقم الصفحة
    const ctx = (pg.closest('li,p,td,tr,div') || pg).textContent;
    const sel = state.docs.filter((d) => d.selected);
    const doc = sel.find((d) => ctx.includes(stripExt(d.name))) || findDoc(null);
    return openViewer(doc, +pg.dataset.p);
  }
  const ob = e.target.closest('[data-open]');
  if (ob) return openViewer(state.docs.find((d) => d.id === ob.dataset.open), +ob.dataset.p);
  const cp = e.target.closest('[data-copy]');
  if (cp) {
    const m = cp.closest('.msg')._msg;
    navigator.clipboard?.writeText(m.mode === 'locate' && m.items ? locateAsText(m) : plainAnswer(m.text)).then(() => toast('اتنسخت'));
  }
});

/* ---------- الشاتات المحفوظة ---------- */
const chatTitle = (c) => c.title || c.messages.find((m) => m.role === 'user' && m.text)?.text.replace(/\s+/g, ' ').slice(0, 90) || 'أسئلة من ورقة مرفقة';
// الشات المحذوف مبيرجعش لو إجابته كانت لسه شغالة
const saveChat = (c) => (state.chats.includes(c) ? db.putChat(c).catch((e) => toast('مقدرتش أحفظ الشات: ' + (e?.message || e), 6000)) : Promise.resolve());

function chatDate(at) {
  const day = (t) => new Date(t).toDateString();
  if (day(at) === day(Date.now())) return 'النهارده ' + new Date(at).toLocaleTimeString('ar-EG-u-nu-latn', { hour: 'numeric', minute: '2-digit' });
  if (day(at) === day(Date.now() - 864e5)) return 'امبارح';
  return new Date(at).toLocaleDateString('ar-EG-u-nu-latn', { day: 'numeric', month: 'long', year: 'numeric' });
}

function renderChats() {
  const list = [...state.chats].sort((a, b) => b.at - a.at);
  $('#chatList').innerHTML = list.length
    ? list
        .map((c) => {
          const books = state.docs.filter((d) => c.docs?.includes(d.id));
          const n = c.messages.filter((m) => m.role === 'user').length;
          return `<li class="${c === state.cur ? 'on' : ''}" data-id="${c.id}">
            <button class="open" data-act="open"${c === state.cur ? ' aria-current="true"' : ''}>
              <span class="strips" aria-hidden="true">${(books.length ? books : [null]).slice(0, 4).map((d) => `<i style="background:${d ? colorOf(d) : 'var(--line)'}"></i>`).join('')}</span>
              <span class="txt"><b dir="auto">${esc(chatTitle(c))}</b><span class="small muted">${runs.has(c) ? 'بيجاوب دلوقتي…' : `${chatDate(c.at)} · ${n === 1 ? 'سؤال واحد' : n === 2 ? 'سؤالين' : n + (n > 10 ? ' سؤال' : ' أسئلة')}`}</span></span>
            </button>
            <button class="icon-btn" data-act="rename" aria-label="غيّر اسم الشات"><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M4 20l1-5L16 4l4 4L9 19z"/></svg></button>
            <button class="icon-btn del" data-act="del" aria-label="احذف الشات"><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg></button>
          </li>`;
        })
        .join('')
    : '<li class="none muted">لسه مفيش شاتات. أول سؤال هتسأله هيتحفظ هنا لوحده.</li>';
}

function openChat(c) {
  state.cur = c;
  // نرجّع الكتب اللي الشات ده كان بيجاوب منها
  const books = state.docs.filter((d) => c.docs?.includes(d.id));
  if (books.length) {
    // بنزوّدهم على المختار، ومبنلغيش اختيار كتاب المستخدم ضافه بعد كده
    books.forEach((d) => {
      if (d.selected) return;
      d.selected = true;
      saveDoc(d);
      prefetch(d);
    });
    renderDocs();
    renderChatDocs();
  }
  renderMessages();
  scrollBottom(true);
}

function newChat() {
  if (state.chat.length) state.cur = blankChat();
  $('#chatsDlg').close();
  renderMessages();
  window.scrollTo(0, 0);
}
$('#newChat').addEventListener('click', newChat);
$('#newChat2').addEventListener('click', newChat);

$('#openChats').addEventListener('click', () => {
  renderChats();
  $('#chatsDlg').showModal();
});
$('#chatsDlg').addEventListener('click', async (e) => {
  if (e.target === e.currentTarget) return e.currentTarget.close(); // ضغطة برّه الشريط
  const act = e.target.closest('[data-act]')?.dataset.act;
  const c = state.chats.find((x) => x.id === e.target.closest('li')?.dataset.id);
  if (!act || !c) return;
  if (act === 'open') {
    $('#chatsDlg').close();
    if (c !== state.cur) openChat(c);
  } else if (act === 'rename') {
    const t = prompt('اسم الشات', chatTitle(c));
    if (t === null) return;
    c.title = t.trim();
    await saveChat(c);
    renderChats();
  } else if (confirm(`تحذف الشات "${chatTitle(c)}"؟ مش هينفع يرجع.`)) {
    await removeChat(c);
    if (c === state.cur) {
      state.cur = blankChat();
      renderMessages();
    }
    renderChats();
  }
});

async function removeChat(c) {
  state.chats = state.chats.filter((x) => x !== c);
  runs.get(c)?.ctrl.abort();
  await db.delChat(c.id);
}

/* تعديل وحذف الرسايل */
function deleteMsg(m) {
  if (state.busy) return toast('استنى الإجابة تخلص الأول');
  const chat = state.cur;
  const i = chat.messages.indexOf(m);
  if (i < 0) return;
  // السؤال بيتحذف ومعاه إجابته، والإجابة بتتحذف لوحدها
  const withAnswer = m.role === 'user' && chat.messages[i + 1]?.role === 'model';
  const gone = chat.messages.splice(i, withAnswer ? 2 : 1);
  if (chat.messages.length) saveChat(chat);
  else removeChat(chat);
  renderMessages();
  toast(m.role === 'model' ? 'الإجابة اتحذفت' : withAnswer ? 'السؤال وإجابته اتحذفوا' : 'السؤال اتحذف', 7000, {
    label: 'رجّعها',
    fn: () => {
      chat.messages.splice(Math.min(i, chat.messages.length), 0, ...gone);
      if (!state.chats.includes(chat)) state.chats.push(chat);
      saveChat(chat);
      if (state.cur === chat) renderMessages();
    },
  });
}

function startEdit(el) {
  if (state.busy) return toast('استنى الإجابة تخلص الأول');
  if ($('.editing')) return toast('احفظ التعديل المفتوح الأول');
  const m = el._msg;
  el.classList.add('editing');
  const tools = $('.tools', el);
  if (m.role === 'user') {
    const ta = document.createElement('textarea');
    ta.className = 'edit';
    ta.dir = 'auto';
    ta.value = m.text;
    ta.setAttribute('aria-label', 'عدّل السؤال');
    const fit = () => {
      ta.style.height = 'auto';
      ta.style.height = ta.scrollHeight + 4 + 'px';
    };
    ta.oninput = fit;
    $('.q-text', el).replaceWith(ta);
    fit();
    ta.focus();
    tools.innerHTML = '<button class="btn small" data-reask>احفظ واسأل تاني</button><button class="btn ghost small" data-save>احفظ بس</button><button class="btn ghost small" data-cancel>إلغاء</button>';
  } else {
    // الإجابة بتتعدّل بشكلها زي ما هي، وعلامات المصدر بتفضل في مكانها
    const box = $('.md', el);
    box.contentEditable = 'plaintext-only';
    $$('.cite, .mk', box).forEach((x) => (x.contentEditable = 'false'));
    box.setAttribute('role', 'textbox');
    box.setAttribute('aria-label', 'عدّل الإجابة');
    box.focus({ preventScroll: true });
    tools.innerHTML = '<button class="btn small" data-save>احفظ</button><button class="btn ghost small" data-cancel>إلغاء</button>';
  }
}

async function saveEdit(el, reask) {
  const m = el._msg;
  const chat = state.cur;
  const text = (m.role === 'user' ? $('.edit', el).value : htmlToMd($('.md', el))).trim();
  if (!text && !m.atts?.length) return toast('الرسالة فاضية. لو مش عايزها احذفها');
  if (!reask) {
    m.text = text;
    await saveChat(chat);
    renderMessages();
    return toast('التعديل اتحفظ');
  }
  if (m.atts?.length && !sentAtts.has(m)) return toast('ورقة الأسئلة المرفقة مش محفوظة. احفظ التعديل بس، أو ابعتها في سؤال جديد', 6000);
  const docs = readyDocs();
  if (!docs) return;
  m.text = text;
  await saveChat(chat);
  answer(chat, m, docs);
}

/* مرفقات السؤال */
function renderAttach() {
  const row = $('#attachRow');
  row.hidden = !state.pending.length;
  row.innerHTML = state.pending.map((a, i) => `<span class="chip"><span class="ellipsis">${esc(a.name)}</span><button type="button" data-rm="${i}" aria-label="شيل">✕</button></span>`).join('');
}
$('#attachRow').addEventListener('click', (e) => {
  const b = e.target.closest('[data-rm]');
  if (!b) return;
  state.pending.splice(+b.dataset.rm, 1);
  renderAttach();
});
async function addAttachments(files) {
  for (const f of files) {
    let blob = f;
    let mime = f.type || 'application/octet-stream';
    if (mime.startsWith('image/') && (f.size > 2 * MB || !/^image\/(png|jpeg|webp)$/.test(mime))) {
      try {
        blob = (await P.compressImage(f, 2048, 0.82)).blob;
        mime = 'image/jpeg';
      } catch {}
    }
    if (!mime.startsWith('image/') && mime !== 'application/pdf') {
      toast('المرفق لازم يكون صورة أو PDF');
      continue;
    }
    state.pending.push({ name: f.name, blob, mime });
  }
  const total = state.pending.reduce((s, a) => s + a.blob.size, 0);
  if (total > 14 * MB) {
    toast('المرفقات كبيرة (أكتر من 14 ميجا). لو ملف أسئلة كبير ضيفه من تبويب الملفات أحسن.', 6000);
    state.pending.pop();
  }
  renderAttach();
}
$('#qAttach').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  await addAttachments(files);
});
$('#qCam').addEventListener('click', () => openCamera((f) => addAttachments([f]), () => $('#qAttach').click()));

/* ---------- الكاميرا ---------- */
// كاميرا جوه التطبيق، لأن أزرار "موافق / إعادة" في كاميرا الموبايل شفافة ومينفعش نغيّرها
const cam = { stream: null, shot: null, url: '', onShot: null, onPick: null };
const camDlg = $('#camDlg');

function camView(view, msg = '') {
  camDlg.dataset.view = view; // live | shot | off
  $('#camMsg').textContent = msg;
}
function camStop() {
  cam.stream?.getTracks().forEach((t) => t.stop());
  cam.stream = null;
  $('#camVideo').srcObject = null;
}
async function camStart() {
  camStop();
  camView('off', 'بيفتح الكاميرا…');
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } } });
    if (!camDlg.open || cam.stream) return stream.getTracks().forEach((t) => t.stop()); // اتقفلت وهي بتفتح
    cam.stream = stream;
    $('#camVideo').srcObject = stream;
    await $('#camVideo').play();
    camView('live');
  } catch (e) {
    if (!camDlg.open) return;
    camStop();
    camView('off', e?.name === 'NotAllowedError' ? 'اسمح للتطبيق يستخدم الكاميرا من إعدادات الموقع في Chrome، أو اختار صورة من الجهاز.' : 'الكاميرا مش راضية تفتح. اختار صورة من الجهاز.');
  }
}
function openCamera(onShot, onPick) {
  Object.assign(cam, { onShot, onPick, shot: null });
  camDlg.showModal();
  camStart();
}
async function camShoot() {
  const v = $('#camVideo');
  if (!cam.stream || !v.videoWidth) return;
  $('#camShoot').disabled = true;
  let blob = null;
  try {
    // صورة بدقة الكاميرا الكاملة، ولو اتأخرت ناخد اللقطة من الفيديو
    if (window.ImageCapture) blob = await Promise.race([new ImageCapture(cam.stream.getVideoTracks()[0]).takePhoto(), new Promise((r) => setTimeout(r, 3500))]);
  } catch {}
  if (!blob?.size && v.videoWidth) {
    const c = document.createElement('canvas');
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    c.getContext('2d').drawImage(v, 0, 0);
    blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.92));
  }
  $('#camShoot').disabled = false;
  if (!blob || !camDlg.open) return;
  cam.shot = blob;
  URL.revokeObjectURL(cam.url);
  cam.url = URL.createObjectURL(blob);
  $('#camImg').src = cam.url;
  camView('shot');
}
$('#camShoot').addEventListener('click', camShoot);
$('#camAgain').addEventListener('click', () => {
  cam.shot = null;
  if (cam.stream?.active) camView('live');
  else camStart();
});
$('#camOk').addEventListener('click', () => {
  const t = new Date();
  const name = `صورة ${[t.getHours(), t.getMinutes(), t.getSeconds()].map((n) => String(n).padStart(2, '0')).join('-')}.jpg`;
  const file = new File([cam.shot], name, { type: cam.shot.type || 'image/jpeg' });
  camDlg.close();
  cam.onShot(file);
});
$('#camPick').addEventListener('click', () => {
  camDlg.close();
  cam.onPick();
});
$('#camClose').addEventListener('click', () => camDlg.close());
camDlg.addEventListener('close', () => {
  camStop();
  cam.shot = null;
  URL.revokeObjectURL(cam.url);
  $('#camImg').removeAttribute('src');
});
document.addEventListener('visibilitychange', () => {
  if (!camDlg.open || cam.shot) return;
  if (document.hidden) camStop();
  else camStart();
});

/* الكتابة */
const input = $('#input');
function autosize() {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, window.innerHeight * 0.4) + 'px';
}
input.addEventListener('input', autosize);
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && matchMedia('(pointer: fine)').matches) {
    e.preventDefault();
    send();
  }
});
/* الكتابة الصوتية: المتصفح بيحوّل الكلام لنص، وبيتزوّد على اللي مكتوب */
const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
let voice = null; // { rec, base, heard, on, again }
$('#micBtn').hidden = !Speech;

function voiceUi() {
  const on = !!voice;
  $('#voiceRow').hidden = !on;
  $('#micBtn').classList.toggle('on', on);
  $('#micBtn').setAttribute('aria-label', on ? 'وقّف الكتابة الصوتية' : 'اكتب بصوتك');
  $$('#voiceRow [data-lang]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.lang === (state.settings.voiceLang || 'ar-EG')));
}

function listen(again = false) {
  const v = { rec: new Speech(), base: input.value.trimEnd(), heard: false, on: true, again };
  voice = v;
  v.rec.lang = state.settings.voiceLang || 'ar-EG';
  v.rec.interimResults = true;
  v.rec.continuous = false; // الوضع المستمر بيكرر الكلام على أندرويد، فبنبدأ من جديد بعد كل جملة
  v.rec.onresult = (e) => {
    if (voice !== v) return;
    const said = [...e.results].map((r) => r[0].transcript.trim()).join(' ').trim();
    if (!said) return;
    v.heard = true;
    // في "مكان عنوان" كل جملة عنوان في سطر
    input.value = v.base + (v.base ? (state.mode === 'locate' ? '\n' : ' ') : '') + said;
    autosize();
    input.scrollTop = input.scrollHeight;
  };
  v.rec.onerror = (e) => {
    if (voice !== v || e.error === 'aborted') return;
    v.on = false;
    if (e.error === 'no-speech' && v.again) return; // السكوت بعد كلام معناه إنه خلّص
    const msg = {
      'no-speech': 'مسمعتش حاجة. اضغط على الميكروفون واتكلم',
      'not-allowed': 'اسمح للتطبيق يستخدم الميكروفون من إعدادات الموقع في Chrome',
      'service-not-allowed': 'الكتابة الصوتية مقفولة في المتصفح ده. جرّب من Chrome',
      'audio-capture': 'مفيش ميكروفون شغال على الجهاز',
      network: 'الكتابة الصوتية محتاجة نت',
      'language-not-supported': 'اللغة دي مش متاحة للكتابة الصوتية على الجهاز ده',
    }[e.error];
    toast(msg || 'الكتابة الصوتية وقفت. جرّب تاني', 5000);
  };
  v.rec.onend = () => {
    if (voice !== v) return;
    if (v.on && v.heard) return listen(true);
    voice = null;
    voiceUi();
  };
  try {
    v.rec.start();
  } catch {
    voice = null;
    toast('الكتابة الصوتية مش راضية تبدأ. جرّب تاني');
  }
  voiceUi();
}

// بيوقف فورًا وأي كلام يوصل بعدها بيتساب
function stopVoice() {
  const v = voice;
  if (!v) return;
  voice = null;
  v.rec.abort();
  voiceUi();
}

$('#micBtn').addEventListener('click', () => {
  if (!voice) return listen();
  voice.on = false;
  voice.rec.stop(); // بيكمّل آخر كلمة وبعدين يقفل
});
$('#voiceRow').addEventListener('click', (e) => {
  const lang = e.target.closest('[data-lang]')?.dataset.lang;
  if (!lang) return;
  state.settings.voiceLang = lang;
  saveSettings();
  stopVoice();
  listen();
});
input.addEventListener('input', stopVoice); // لو كتب بإيده
document.addEventListener('visibilitychange', () => document.hidden && stopVoice());

$('#composer').addEventListener('submit', (e) => {
  e.preventDefault();
  send();
});

function syncBusy() {
  const b = state.busy;
  const btn = $('#sendBtn');
  btn.classList.toggle('stop', b);
  btn.setAttribute('aria-label', b ? 'إيقاف' : 'إرسال');
  btn.innerHTML = b
    ? '<svg viewBox="0 0 24 24" width="18" height="18"><rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor"/></svg>'
    : '<svg viewBox="0 0 24 24" width="22" height="22"><path fill="currentColor" d="M2 21l21-9L2 3v7l15 2-15 2z" transform="translate(24,0) scale(-1,1)"/></svg>';
}

/* ---------- الرفع لـ Gemini (في الخلفية) ---------- */
// الملف بيترفع أول ما يتضاف، علشان لما تسأل يكون جاهز. والنسخة المرفوعة بتفضل صالحة 48 ساعة.
const uploads = new Map(); // doc.id -> { promise, stage, progress, onStatus }

const isUploaded = (d) => !!d._inline || (d.gemini && d.gemini.keyTag === keyTag() && d.gemini.expiresAt > Date.now() + 10 * 60e3);

function upLabel(d) {
  const j = uploads.get(d.id);
  if (j) return `${j.stage}${j.progress ? ' ' + Math.round(j.progress * 100) + '%' : '…'}`;
  if (isOverLimit(d)) return '<span class="state-bad">أكبر من الحد، صغّره الأول</span>';
  if (isUploaded(d)) return '<span class="state-ok">جاهز للأسئلة</span>';
  if (d._upErr) return `<span class="state-bad" title="${esc(d._upErr)}">الرفع فشل، هيتعاد مع السؤال</span>`;
  return '';
}

function renderUpState(d) {
  const el = document.querySelector(`.doc[data-id="${d.id}"] .upstate`);
  if (el) el.innerHTML = upLabel(d);
  const load = document.querySelector(`.spine[data-id="${d.id}"] .load`);
  const j = uploads.get(d.id);
  if (!load) return;
  load.hidden = !j;
  if (j) load.style.setProperty('--p', j.stage === 'بيرفع' ? 0.3 + 0.7 * j.progress : 0.3 * j.progress);
}

function prefetch(d) {
  if (!state.settings.key || !d.selected || isOverLimit(d) || isUploaded(d) || !navigator.onLine) return;
  ensureUploaded(d).catch(() => {});
}

function ensureUploaded(d) {
  if (isUploaded(d)) return Promise.resolve();
  if (uploads.has(d.id)) return uploads.get(d.id).promise;
  const job = { stage: 'بيجهّز', progress: 0 };
  let last = 0;
  const notify = (force) => {
    const now = Date.now();
    if (!force && now - last < 250) return;
    last = now;
    renderUpState(d);
    job.onStatus?.();
  };
  uploads.set(d.id, job);
  job.promise = (async () => {
    let blob = d.blob;
    let mime = d.mime;
    let stamped = false;
    let light = false;
    if (d.type === 'pdf') {
      job.stage = 'بيخفّف';
      notify(true);
      try {
        const o = await P.optimizeForUpload(d.blob, d.pages, { onProgress: (p) => ((job.progress = p), notify()) });
        if (o) [blob, light] = [o, true];
      } catch (e) {
        console.warn('optimize failed', e);
      }
      job.stage = 'بيرقّم الصفحات';
      job.progress = 0;
      notify(true);
      try {
        blob = await P.stampPdf(blob);
        stamped = true;
      } catch (e) {
        console.warn('stamp failed', e);
      }
    } else if (d.size > 1.5 * MB) {
      try {
        blob = (await P.compressImage(d.blob, 2000, 0.8)).blob;
        mime = 'image/jpeg';
      } catch {}
    }
    if (blob.size > P.LIMIT_BYTES) throw new Error(`"${d.name}" لسه أكبر من 50 ميجا بعد التخفيف. قسّمه من زر "صغّر حجمه".`);
    job.stage = 'بيرفع';
    job.progress = 0;
    notify(true);
    try {
      const up = await G.uploadFile(state.settings.key, blob, mime, d.name, (p) => ((job.progress = p), notify()));
      d.gemini = { ...up, keyTag: keyTag(), stamped, light };
      d._upErr = null;
      await saveDoc(d);
    } catch (e) {
      // لو المتصفح منع رابط الرفع، نبعت الملف الصغير مباشرة مع السؤال
      if (e.message === 'NO_UPLOAD_URL' && blob.size < 15 * MB) d._inline = { blob, mime, stamped };
      else if (e.message === 'NO_UPLOAD_URL') throw new Error('مقدرتش أرفع الملف الكبير من المتصفح ده. جرّب Chrome، أو صغّر الملف لأقل من 15 ميجا.');
      else throw e;
    }
  })()
    .catch((e) => {
      d._upErr = e.message || String(e);
      throw e;
    })
    .finally(() => {
      uploads.delete(d.id);
      renderUpState(d);
    });
  return job.promise;
}

async function prepareDocs(docs, status, signal) {
  const pending = docs.filter((d) => !isUploaded(d));
  if (pending.length) {
    const promises = pending.map((d) => ensureUploaded(d));
    const show = () => {
      const jobs = pending.map((d) => uploads.get(d.id)).filter(Boolean);
      if (!jobs.length) return;
      const pct = Math.round((jobs.reduce((s, j) => s + (j.stage === 'بيرفع' ? 0.3 + 0.7 * j.progress : 0.3 * j.progress), 0) / pending.length) * 100);
      status(`${jobs[0].stage} ${pending.length > 1 ? `${pending.length} ملفات` : `"${pending[0].name}"`} — ${pct}%`);
    };
    pending.forEach((d) => {
      const j = uploads.get(d.id);
      if (j) j.onStatus = show;
    });
    show();
    await Promise.all(promises);
  }
  if (signal.aborted) throw new DOMException('aborted', 'AbortError');
  return Promise.all(docs.map((d) => (d._inline ? inlinePart(d._inline.blob, d._inline.mime) : { file_data: { mime_type: d.gemini.mime, file_uri: d.gemini.uri } })));
}

const NOT_FOUND = /(?:مش|غير) (?:موجود|مذكور)(?:ة|ه|ين)? في (?:ال)?(?:ملف|مستند)|(?:isn['’]t|not) in the files/i;
const onlyNotFound = (m) => m?.mode !== 'locate' && m?.text?.length < 200 && NOT_FOUND.test(m.text);

function buildContents({ docs, fileParts, history, text, attParts, mode }) {
  const intro = [{ text: `المستندات المرجعية (${docs.length}):` }];
  docs.forEach((d, i) => {
    const stamped = d._inline ? d._inline.stamped : d.gemini?.stamped;
    const desc = d.type === 'pdf' ? `PDF، ${d.pages} صفحة${stamped ? '، وعلى كل صفحة ختم أحمر [p N] في الركن السفلي = رقم الصفحة في الملف' : ''}` : 'صورة';
    intro.push({ text: `\n=== الملف ${i + 1}: «${d.name}» — ${desc} ===` });
    intro.push(fileParts[i]);
  });
  intro.push({ text: `\n(دي كل المستندات المرجعية${docs.length > 1 ? `، وعددها ${docs.length} — راجعهم كلهم مع كل سؤال` : ''}. أي إجابة لازم تكون منها هي بس.)` });

  const contents = [
    { role: 'user', parts: intro },
    { role: 'model', parts: [{ text: 'تمام، قرأت المستندات. هجاوب منها هي بس، وهحط علامة المصدر [[رقم الملف|رقم الصفحة]].' }] },
  ];
  const push = (role, parts) => {
    const last = contents[contents.length - 1];
    if (last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };
  history.forEach((m, i) => {
    const next = history[i + 1];
    if (m.role === 'user' && next?.role !== 'model') return; // سؤال إجابته اتحذفت
    // نتجاهل الأسئلة اللي ردها كان خطأ (ومعاها الخطأ نفسه)
    // ورد "مش موجودة" القديم بيخلّي الموديل يكررها، فمبنبعتوش
    if (onlyNotFound(m.role === 'model' ? m : next)) return;
    if (m.error || (!m.text && !m.items) || (m.role === 'user' && next?.error)) return;
    if (m.role === 'user') {
      const t = (m.mode === 'locate' ? 'حدد مكان العناوين دي:\n' : '') + (m.text || '(أسئلة في مرفق)') + (m.atts?.length ? `\n[كان مرفق مع الرسالة: ${m.atts.join('، ')}]` : '');
      push('user', [{ text: t }]);
    } else push('model', [{ text: m.mode === 'locate' && m.items ? locateAsText(m) : citesToNumbers(dropNotes(m.text), docs) }]);
  });

  const final = [];
  if (attParts.length) {
    final.push({ text: 'المرفقات دي فيها الأسئلة نفسها (مش مصدر معلومات):' });
    final.push(...attParts);
  }
  if (mode === 'locate') {
    const anyStamped = docs.some((d) => (d._inline ? d._inline.stamped : d.gemini?.stamped));
    final.push({ text: locatePrompt(text, anyStamped) });
  } else {
    if (docs.length > 1) final.push({ text: `(جاوب بعد مراجعة الـ ${docs.length} ملفات كلهم)` });
    if (text && dirOf(text) === 'ltr') final.push({ text: 'The next question is in English: write the entire answer in English, including the "not in the files" sentence. Keep the [[file|page]] source markers.' });
    final.push({ text: text || 'حل كل الأسئلة اللي في المرفق بالاعتماد على المستندات المرجعية بس.' });
  }
  push('user', final);
  return contents;
}

function parseJSON(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    const a = raw.indexOf('{');
    const b = raw.lastIndexOf('}');
    if (a >= 0 && b > a) return JSON.parse(raw.slice(a, b + 1));
    throw new Error('الرد مكانش بالشكل المتوقع. جرّب تاني.');
  }
}

const sentAtts = new WeakMap(); // مرفقات كل سؤال، علشان "جرّب تاني"
function retry(m) {
  if (state.busy) return;
  const u = state.chat[state.chat.indexOf(m) - 1];
  if (u?.role !== 'user') return;
  if (u.atts?.length && !sentAtts.has(u)) return toast('ورقة الأسئلة المرفقة مش محفوظة. أرفقها تاني في سؤال جديد', 6000);
  const docs = readyDocs();
  if (docs) answer(state.cur, u, docs);
}

// الملفات الجاهزة للسؤال، أو null لو فيه حاجة ناقصة (وبيقول للمستخدم عليها)
function readyDocs() {
  if (!state.settings.key) {
    toast('حط مفتاح Gemini الأول');
    showTab('settings');
    return null;
  }
  const docs = state.docs.filter((d) => d.selected);
  if (!docs.length) {
    toast('اختار ملف واحد على الأقل');
    showTab('files');
    return null;
  }
  const big = docs.find(isOverLimit);
  if (big) {
    toast(`"${big.name}" أكبر من حد Gemini — صغّره الأول`, 5000);
    showTab('files');
    openShrink(big);
    return null;
  }
  if (!navigator.onLine) {
    toast('محتاج نت علشان أسأل Gemini');
    return null;
  }
  return docs;
}

async function send() {
  if (state.busy) return runs.get(state.cur).ctrl.abort();
  if ($('.editing')) return toast('احفظ التعديل المفتوح الأول');
  stopVoice();
  let text = input.value.trim();
  const atts = state.pending.slice();
  if (!text && !atts.length) return;
  if (!text && state.mode === 'ask') text = 'حل الأسئلة الموجودة في المرفق بالتفصيل';
  if (state.mode === 'locate' && !text) return toast('اكتب العناوين اللي عايز تدور عليها');
  const docs = readyDocs();
  if (!docs) return;

  const chat = state.cur;
  const userMsg = { role: 'user', mode: state.mode, text, atts: atts.map((a) => a.name) };
  if (atts.length) sentAtts.set(userMsg, atts);
  chat.messages.push(userMsg);
  if (!state.chats.includes(chat)) state.chats.push(chat);
  input.value = '';
  autosize();
  state.pending = [];
  renderAttach();
  answer(chat, userMsg, docs);
  scrollBottom(true);
}

// بيجاوب على سؤال موجود في الشات: جديد، أو متعدّل، أو إعادة محاولة. الإجابة بتنزل مكان القديمة
async function answer(chat, userMsg, docs) {
  const { mode, text } = userMsg;
  const { key } = state.settings;
  const atts = sentAtts.get(userMsg) || [];
  const at = chat.messages.indexOf(userMsg);
  const history = chat.messages.slice(Math.max(0, at - 12), at);
  let modelMsg = chat.messages[at + 1];
  let old = null; // لو الإجابة الجديدة فشلت نرجّع القديمة
  if (modelMsg?.role === 'model') {
    if (!modelMsg.error) old = { ...modelMsg };
    delete modelMsg.items;
    delete modelMsg.error;
    Object.assign(modelMsg, { mode, text: '' });
  } else {
    modelMsg = { role: 'model', mode, text: '' };
    chat.messages.splice(at + 1, 0, modelMsg);
  }
  chat.at = Date.now();
  chat.docs = docs.map((d) => d.id);
  if (!old) saveChat(chat); // السؤال ميضيعش لو التطبيق اتقفل

  const mEl = document.createElement('div');
  mEl.className = 'msg model';
  mEl._msg = modelMsg;
  const ctrl = new AbortController();
  runs.set(chat, { ctrl, modelMsg, mEl });
  if (state.cur === chat) renderMessages();
  const scrollBottom = (force) => state.cur === chat && follow(force);
  const status = (s) => {
    mEl.innerHTML = `<div class="status">${SPIN}<span>${esc(s)}</span></div>`;
    scrollBottom();
  };
  status('بيجهّز…');

  try {
    let fileParts = await prepareDocs(docs, status, ctrl.signal);
    const attParts = await Promise.all(atts.map((a) => inlinePart(a.blob, a.mime)));
    const build = () => buildContents({ docs, fileParts, history, text, attParts, mode });
    const body = {
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: build(),
      generationConfig: { temperature: 0.2 },
    };
    // لو الموديل مشغول (503) أو خلص حده المجاني (429) أو اتلغى (404) أو علّق، نجرب موديل تاني تلقائيًا
    let refreshed = false;
    let noThink = false;
    const tried = new Set();
    // لو الموديل الأساسي فشل من شوية، نبدأ بالبديل اللي اشتغل علشان منستناش تاني
    const primary = primaryModel();
    const sticky = state.fallback && Date.now() - state.fallback.at < 30 * 60e3 && state.fallback.from === primary;
    let model = sticky ? state.fallback.to : primary;
    if (sticky) tried.add(primary);
    for (;;) {
      tried.add(model);
      try {
        await ask(model);
        await recheck(model);
        break;
      } catch (e) {
        if (e.status === 400 && /think/i.test(e.message) && !noThink) {
          noThink = true; // موديل مبيدعمش التفكير
          continue;
        }
        // نسخة الملف عند جوجل انتهت: نرفعه تاني ونكمل من غير ما المستخدم يحس
        if (!refreshed && [400, 403, 404].includes(e.status) && /\bfiles?\b/i.test(e.message) && !ctrl.signal.aborted) {
          refreshed = true;
          docs.forEach((d) => (d.gemini = null));
          fileParts = await prepareDocs(docs, status, ctrl.signal);
          body.contents = build();
          continue;
        }
        const retryable = e.status === 404 || e.status === 429 || e.status >= 500;
        if (!retryable || ctrl.signal.aborted || /file/i.test(e.message) || tried.size >= 5) throw e;
        const suggested = e.status === 404 ? [...e.message.matchAll(/models\/([\w.-]+)/g)].map((m) => m[1]) : [];
        const next = [...suggested, ...fallbackModels()].find((m) => !tried.has(m));
        if (!next) throw e;
        if (e.status === 404 && state.settings.modelChosen && model === state.settings.model) {
          state.settings.model = next;
          $('#model').value = next;
          await saveSettings();
        }
        status('الخدمة مزحومة، بيجرّب طريق تاني…');
        model = next;
      }
    }
    state.fallback = model !== primary ? { from: primary, to: model, at: Date.now() } : null;
    fillModel(mEl, modelMsg);

    // لو قال "مش موجودة" نخليه يدوّر مرة تانية قبل ما نصدّقه
    async function recheck(model) {
      if (mode === 'locate' || !NOT_FOUND.test(modelMsg.text)) return;
      const first = modelMsg.text;
      const parts = body.contents[body.contents.length - 1].parts;
      parts.push({ text: 'مراجعة: فيه احتمال كبير إن الإجابة موجودة بصياغة مختلفة. عدّي على كل صفحة في كل ملف ودوّر بالمعنى والمرادفات، وبعدين اكتب الإجابة النهائية كاملة من غير ما تذكر المراجعة دي. قول إنها مش موجودة بس لو اتأكدت.' });
      try {
        await ask(model, 'بيدوّر تاني في كل الملفات…');
      } catch (e) {
        if (ctrl.signal.aborted) throw e;
        modelMsg.text = first;
      }
    }

    async function ask(model, label = 'بيقرا الملفات ويفكّر…') {
      // من غير تفكير الموديل السريع بيقف عند أول ملف وبيغلط في الحساب
      if (!noThink && /gemini-(?:[3-9]|flash|pro)/.test(model)) body.generationConfig.thinkingConfig = { thinkingLevel: 'high' };
      else delete body.generationConfig.thinkingConfig;
      // مهلة: لو الموديل معلّق ومبيردش، نلغي ونجرب غيره
      const att = new AbortController();
      const onAbort = () => att.abort();
      ctrl.signal.addEventListener('abort', onAbort);
      let timedOut = false;
      let timer = setTimeout(() => {
        timedOut = true;
        att.abort();
      }, mode === 'locate' ? 75e3 : 50e3);
      try {
        if (mode === 'locate') {
          status('بيدوّر على العناوين في الملفات…');
          body.generationConfig.responseMimeType = 'application/json';
          body.generationConfig.responseSchema = LOCATE_SCHEMA;
          const raw = await G.generate(key, model, body, att.signal);
          modelMsg.items = parseJSON(raw).items || [];
          modelMsg.text = locateAsText(modelMsg);
          return;
        }
        status(label);
        let acc = '';
        for await (const ch of G.streamGenerate(key, model, body, att.signal)) {
          clearTimeout(timer); // أول ما الرد يبدأ نلغي المهلة
          if (ch.blocked) throw new Error('Gemini رفض يرد على السؤال ده (' + ch.blocked + ').');
          if (ch.text) {
            acc += ch.text;
            modelMsg.text = citesToNames(cleanAnswer(acc), docs);
            mEl.innerHTML = md(modelMsg.text, { cite: citer(), streaming: true });
            scrollBottom();
          }
          if (ch.finish === 'MAX_TOKENS') acc += '\n\n_(الإجابة طويلة واتقطعت — اكتب "كمّل")_';
          if (ch.finish === 'SAFETY' || ch.finish === 'RECITATION') acc += '\n\n_(Gemini وقف الإجابة لأسباب الحماية)_';
        }
        if (!acc.trim()) throw new G.GeminiError('مجاش رد. جرّب تاني.', 502);
        modelMsg.text = citesToNames(cleanAnswer(acc), docs);
      } catch (e) {
        if (timedOut && !ctrl.signal.aborted) throw new G.GeminiError('الرد اتأخر أوي. جرّب تاني بعد شوية.', 504);
        throw e;
      } finally {
        clearTimeout(timer);
        ctrl.signal.removeEventListener('abort', onAbort);
      }
    }
  } catch (e) {
    if (old) {
      delete modelMsg.items;
      Object.assign(modelMsg, old);
      fillModel(mEl, modelMsg);
      toast(e.name === 'AbortError' ? 'وقفت، والإجابة القديمة رجعت' : 'الإجابة القديمة لسه موجودة، والجديدة فشلت: ' + (e.message || e), 6000);
    } else if (e.name === 'AbortError') {
      modelMsg.text = (modelMsg.text || '') + '\n\n_(اتوقف)_';
      fillModel(mEl, modelMsg);
    } else {
      // لو الملف اتمسح من سيرفر Gemini نرفعه تاني المرة الجاية
      if (e.status === 403 || (e.status === 404 && !/model/i.test(e.message)) || /file/i.test(e.message)) docs.forEach((d) => (d.gemini = null));
      modelMsg.error = true;
      modelMsg.text = e.message || String(e);
      fillModel(mEl, modelMsg);
    }
  } finally {
    runs.delete(chat);
    syncBusy();
    if ($('#chatsDlg').open) renderChats();
    if (state.cur !== chat && state.chats.includes(chat)) toast('الإجابة خلصت في شات: ' + chatTitle(chat).slice(0, 40));
    scrollBottom();
    await saveChat(chat);
    for (const d of docs) await saveDoc(d);
    updateExportBtn();
  }
}

/* ---------- الإعدادات ---------- */
const modelVer = (id) => parseFloat(id.split('-')[1]) || 0;
const modelIds = () => state.settings.modelIds || [];
const flashModels = () => modelIds().filter((id) => /^gemini-[\d.]+-flash$/.test(id)).sort((a, b) => modelVer(b) - modelVer(a));
const liteModels = () => modelIds().filter((id) => /^gemini-[\d.]+-flash-lite$/.test(id)).sort((a, b) => modelVer(b) - modelVer(a));

// السريع = أحدث flash-lite (بيرد في ثواني)، والأدق = أحدث flash (أبطأ وساعات مزحوم)
function primaryModel() {
  if (state.settings.modelChosen && state.settings.model) return state.settings.model;
  return state.settings.speed === 'accurate'
    ? flashModels()[0] || 'gemini-flash-latest'
    : liteModels()[0] || 'gemini-flash-lite-latest';
}

function fallbackModels() {
  const F = flashModels().slice(0, 2);
  const L = liteModels().slice(0, 2);
  return state.settings.speed === 'accurate'
    ? [...F, ...L, 'gemini-flash-lite-latest', 'gemini-flash-latest']
    : [...L, ...F, 'gemini-flash-lite-latest', 'gemini-flash-latest'];
}

function fillModelList(models) {
  state.models = models;
  state.settings.modelIds = models.map((m) => m.id);
  $('#modelList').innerHTML = models.map((m) => `<option value="${esc(m.id)}">${esc(m.label)}</option>`).join('');
  renderModelInfo();
}

function renderModelInfo() {
  $$('input[name=speed]').forEach((r) => (r.checked = r.value === (state.settings.speed || 'fast')));
  $('#modelInfo').textContent = state.settings.modelChosen
    ? `بيستخدم الموديل اللي اخترته: ${state.settings.model}`
    : `الموديل المستخدم دلوقتي: ${primaryModel()}`;
  $('#resetModel').hidden = !state.settings.modelChosen;
}

$$('input[name=speed]').forEach((r) =>
  r.addEventListener('change', async () => {
    state.settings.speed = r.value;
    state.settings.modelChosen = false;
    state.fallback = null;
    await saveSettings();
    renderModelInfo();
  })
);

async function saveSettings() {
  await db.set('settings', state.settings);
}

$('#toggleKey').onclick = () => {
  const k = $('#apiKey');
  k.type = k.type === 'password' ? 'text' : 'password';
  $('#toggleKey').textContent = k.type === 'password' ? 'إظهار' : 'إخفاء';
};

$('#saveKey').onclick = async () => {
  const key = $('#apiKey').value.trim();
  const st = $('#keyStatus');
  if (!key) return (st.textContent = 'الصق المفتاح الأول');
  st.textContent = 'بيجرب المفتاح…';
  try {
    const models = await G.listModels(key);
    state.settings.key = key;
    fillModelList(models);
    await saveSettings();
    st.textContent = 'المفتاح شغال';
    toast('تمام! المفتاح اتحفظ');
    state.docs.forEach(prefetch);
  } catch (e) {
    st.textContent = e.message || String(e);
  }
};

$('#saveModel').onclick = async () => {
  const m = $('#model').value.trim().replace(/^models\//, '');
  if (!m) return;
  state.settings.model = m;
  state.settings.modelChosen = true;
  state.fallback = null;
  await saveSettings();
  renderModelInfo();
  toast('الموديل اتحفظ: ' + m);
};

$('#resetModel').onclick = async () => {
  state.settings.modelChosen = false;
  $('#model').value = '';
  await saveSettings();
  renderModelInfo();
  toast('رجع للاختيار التلقائي');
};

async function renderStorage() {
  const total = state.docs.reduce((s, d) => s + (d.size || 0), 0);
  let txt = `${state.docs.length} ملف — ${fmtSize(total)}`;
  try {
    const est = await navigator.storage?.estimate?.();
    if (est?.quota) txt += ` · المساحة المتاحة للتطبيق: ${fmtSize(est.quota - est.usage)}`;
  } catch {}
  $('#storageInfo').textContent = txt;
}

$('#clearAll').onclick = async () => {
  if (!confirm('هيتمسح كل الملفات والمحادثات من الموبايل (المفتاح هيفضل). متأكد؟')) return;
  const settings = state.settings;
  const running = [...runs.values()];
  state.chats = [];
  running.forEach((r) => r.ctrl.abort());
  await db.clearAll();
  await db.set('settings', settings);
  state.docs = [];
  state.cur = blankChat();
  thumbs.forEach((u) => URL.revokeObjectURL(u));
  thumbs.clear();
  renderDocs();
  renderStorage();
  toast('اتمسح كل حاجة');
};

/* ---------- البداية ---------- */
function updateNet() {
  $('#netBadge').hidden = navigator.onLine;
}
addEventListener('online', updateNet);
addEventListener('offline', updateNet);

async function init() {
  try {
    state.settings = { ...state.settings, ...((await db.get('settings')) || {}) };
    state.docs = ((await db.allDocs()) || []).sort((a, b) => a.createdAt - b.createdAt);
    for (const [i, d] of state.docs.entries()) {
      const name = freeName(d.name, state.docs.slice(0, i));
      if (name !== d.name) {
        d.name = name;
        saveDoc(d);
      }
    }
    state.chats = (await db.allChats()) || [];
    // الشات الوحيد بتاع النسخة القديمة بيتنقل للشاتات المحفوظة
    const legacy = await db.get('chat');
    if (legacy?.length) {
      const c = { ...blankChat(), messages: legacy };
      await db.putChat(c);
      await db.set('chat', []);
      state.chats.push(c);
    }
    for (const [c, m] of state.chats.flatMap((c) => c.messages.map((m) => [c, m]))) {
      if (m.role !== 'model') continue;
      m.text = dropNotes(m.text);
      if (!m.items && !m.error) m.text = citesToNames(cleanAnswer(m.text), (c.docs || []).map((id) => state.docs.find((d) => d.id === id) || { name: 'ملف محذوف' }), true);
      if (!m.text && !m.items) Object.assign(m, { error: true, text: 'الإجابة متكملتش لأن التطبيق اتقفل.' });
    }
    state.cur = state.chats.reduce((a, b) => (a && a.at > b.at ? a : b), null);
  } catch (e) {
    toast('مشكلة في التخزين: ' + e.message, 6000);
  }
  $('#apiKey').value = state.settings.key || '';
  $('#model').value = state.settings.modelChosen ? state.settings.model : '';
  if (state.settings.key) $('#keyStatus').textContent = 'في مفتاح محفوظ';
  state.cur ||= blankChat();
  syncBusy();
  renderDocs();
  renderModelInfo();
  setMode('ask');
  updateNet();
  if (!state.settings.key) showTab('settings');
  navigator.storage?.persist?.().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    // لما ينزل تحديث نفتح النسخة الجديدة لوحدنا، إلا لو المستخدم في نص حاجة
    if (navigator.serviceWorker.controller) navigator.serviceWorker.addEventListener('controllerchange', () => (runs.size || uploads.size || $('.editing') || input.value || document.querySelector('dialog[open]') ? toast('نزل تحديث، هيشتغل المرة الجاية') : location.reload()), { once: true });
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  if (state.settings.key) {
    // نجهّز الملفات المختارة من دلوقتي علشان أول سؤال يبقى سريع
    state.docs.forEach(prefetch);
    G.listModels(state.settings.key)
      .then((m) => (fillModelList(m), saveSettings()))
      .catch(() => {});
  }
}
init();
