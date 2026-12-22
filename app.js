import { db } from './db.js';
import * as G from './gemini.js';
import * as P from './pdftools.js';
import { md, esc } from './md.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const state = {
  docs: [],
  settings: { key: '', model: '', speed: 'fast' },
  chat: [],
  mode: 'ask',
  pending: [], // مرفقات السؤال الحالي
  busy: false,
  ctrl: null,
};

/* ---------- أدوات صغيرة ---------- */
const MB = 1024 * 1024;
const fmtSize = (b) => (!b ? '0' : b < MB ? Math.max(1, Math.round(b / 1024)) + ' ك.ب' : (b / MB).toFixed(b < 10 * MB ? 1 : 0) + ' ميجا');
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const keyTag = () => state.settings.key.slice(-6);
const stripExt = (n) => n.replace(/\.[^.]+$/, '');

let toastTimer;
function toast(msg, ms = 3500) {
  const t = $('#toast');
  t.textContent = msg;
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

const isOverLimit = (d) => d.type === 'pdf' && (d.size > P.LIMIT_BYTES || d.pages > P.LIMIT_PAGES);

/* ---------- التبويبات ---------- */
function showTab(name) {
  $$('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + name));
  $$('.tabbar button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  if (name === 'chat') {
    renderChatDocs();
    // أثناء كتابة الإجابة منعيدش رسم المحادثة علشان الرد الشغال ميضيعش
    if (!state.busy) renderMessages();
  }
  if (name === 'settings') renderStorage();
  window.scrollTo(0, name === 'chat' ? document.body.scrollHeight : 0);
}
$$('.tabbar button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
$('#goChat').addEventListener('click', () => showTab('chat'));

/* ---------- إضافة الملفات ---------- */
function setDocBusy(msg) {
  const el = $('#docBusy');
  el.hidden = !msg;
  if (msg) el.innerHTML = `<div class="status row" style="margin:0"><span class="spinner"></span><span>${esc(msg)}</span></div>`;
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
      const doc = { id: uid(), name: f.name, createdAt: Date.now(), selected: true };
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
      prefetch(doc);
      if (isOverLimit(doc)) toast(`"${doc.name}" أكبر من حد Gemini — استخدم زر "تصغير الملف"`, 5000);
    } catch (e) {
      toast(e.message || String(e), 6000);
    }
  }
  setDocBusy(null);
  renderDocs();
}

$('#fileInput').addEventListener('change', (e) => {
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
function renderDocs() {
  const list = $('#docList');
  $('#docsEmpty').hidden = state.docs.length > 0;
  $('#goChat').hidden = !state.docs.some((d) => d.selected);
  list.innerHTML = state.docs
    .map((d) => {
      const over = isOverLimit(d);
      const badge = over ? '<span class="badge bad">أكبر من حد Gemini</span>' : `<span class="upstate">${upLabel(d)}</span>`;
      const thumb = d.type === 'image' ? `<img src="${thumbUrl(d)}" alt="">` : 'PDF';
      return `<article class="doc ${d.selected ? '' : 'off'}" data-id="${d.id}">
        <div class="thumb">${thumb}</div>
        <div>
          <div class="name">${esc(d.name)}</div>
          <div class="meta"><span>${fmtSize(d.size)}</span>${d.type === 'pdf' ? `<span>· ${d.pages} صفحة</span>` : ''}${badge}</div>
        </div>
        <div class="actions">
          <label class="switch"><input type="checkbox" data-act="toggle" ${d.selected ? 'checked' : ''}> استخدمه في الأسئلة</label>
          <span class="spacer"></span>
          <button class="btn ghost small" data-act="view">عرض</button>
          <button class="btn ${over ? 'primary' : 'ghost'} small" data-act="shrink">تصغير الملف</button>
          <button class="btn danger small" data-act="del" aria-label="حذف">حذف</button>
        </div>
      </article>`;
    })
    .join('');
}

$('#docList').addEventListener('click', async (e) => {
  const t = e.target.closest('[data-act]');
  if (!t) return;
  const doc = state.docs.find((d) => d.id === t.closest('.doc').dataset.id);
  if (!doc) return;
  const act = t.dataset.act;
  if (act === 'toggle') {
    doc.selected = t.checked;
    await db.putDoc(doc);
    renderDocs();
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
      <button class="btn primary block" id="doImg">صغّر الصورة</button>`;
    $('#doImg').onclick = async () => {
      const side = +body.querySelector('input[name=isz]:checked').value;
      const r = await P.compressImage(doc.blob, side, side >= 2048 ? 0.8 : 0.7);
      doc.blob = r.blob;
      doc.mime = 'image/jpeg';
      doc.size = r.blob.size;
      doc.gemini = null;
      if (thumbs.has(doc.id)) URL.revokeObjectURL(thumbs.get(doc.id));
      thumbs.delete(doc.id);
      await db.putDoc(doc);
      renderDocs();
      dlg.close();
      toast(`الصورة بقت ${fmtSize(doc.size)}`);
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
        ? '⚠️ الملف ده أكبر من اللي Gemini يقدر يقراه مرة واحدة. اختار طريقة من دول:'
        : '✓ الملف في حدود Gemini. التصغير اختياري — بيسرّع الرفع ويوفر مساحة.'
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
      <button class="btn primary block" id="doCompress">ابدأ الضغط</button>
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
2) لو الإجابة مش موجودة في المستندات (كلها أو جزء منها) قول بوضوح: «المعلومة دي مش موجودة في الملفات اللي بعتها»، وجاوب على الجزء الموجود بس. ممنوع التخمين أو التكملة من عندك.
3) بعد كل معلومة اذكر مصدرها كده: (اسم الملف، صفحة N). رقم الصفحة هو رقم الختم الأحمر [p N] اللي في ركن الصفحة لو موجود — مش رقم الصفحة المطبوع في الكتاب. لو الرقم المطبوع مختلف ممكن تذكره كمان: (صفحة 15 — مطبوع عليها 13). في الصور اذكر اسم الصورة.
4) الأسئلة: لو المستخدم بعت أسئلة (مكتوبة أو في صورة/ملف مرفق مع رسالته) حلّها كلها بالترتيب ومترقمة:
   - اختيار من متعدد: الاختيار الصح + الدليل من الملف.
   - صح وغلط: الحكم + التصحيح لو غلط + الدليل.
   - مقالي: إجابة منظمة من كلام الملف.
   - مسائل: الخطوات باستخدام القوانين والطرق الموجودة في الملف بس.
   ولو سؤال مالوش إجابة في الملفات قول كده صراحة.
5) المرفقات اللي مع رسالة المستخدم نفسها هي الأسئلة، مش مصدر معلومات.
6) لو سأل عن عنوان أو موضوع: قول هو في أنهي ملف، ويبدأ من صفحة كام وينتهي صفحة كام.
7) اكتب بالعربي الواضح والمنظم (عناوين قصيرة ونقط)، وحافظ على المصطلحات زي ما هي في الملف حتى لو بالإنجليزي. لو المستخدم كتب بلغة تانية رد بيها.`;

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
  $('#input').placeholder = mode === 'ask' ? 'اكتب سؤالك أو أرفق صورة 📎' : 'العناوين — كل عنوان في سطر';
  if (!state.chat.length) renderMessages();
}
$$('.segmented button').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));

function renderChatDocs() {
  const sel = state.docs.filter((d) => d.selected);
  $('#chatDocs').innerHTML = sel.length
    ? '<span class="muted">بيجاوب من:</span>' + sel.map((d) => `<span class="badge ${isOverLimit(d) ? 'bad' : ''}" title="${esc(d.name)}">${esc(d.name)}</span>`).join('')
    : '<span class="badge warn">مفيش ملفات مختارة — اختار من تبويب الملفات</span>';
}

function hintCard() {
  if (!state.settings.key) return `<div class="hint-card"><b>خطوة واحدة قبل ما تبدأ:</b> حط مفتاح Gemini المجاني من تبويب <b>الإعدادات</b>.</div>`;
  if (!state.docs.some((d) => d.selected)) return `<div class="hint-card">أضف ملف PDF أو صور من تبويب <b>الملفات</b> الأول.</div>`;
  return state.mode === 'ask'
    ? `<div class="hint-card"><b>اسأل أي سؤال عن ملفاتك</b> — الإجابة هتكون من الملفات بس ومعاها رقم الصفحة (اضغط على رقم الصفحة يفتحها).<br><br>ممكن تكتب الأسئلة أو تصوّر ورقة الأسئلة وترفقها بزر 📎 وتقول "حل الأسئلة دي".</div>`
    : `<div class="hint-card"><b>اكتب العناوين اللي بتدور عليها</b> — كل عنوان في سطر — وهقولك كل عنوان في أنهي ملف ويبدأ من صفحة كام وينتهي صفحة كام.<br><br>مثال:<br>الفصل الأول: المقدمة<br>أنواع الخلايا<br>قانون نيوتن الثاني</div>`;
}

function renderLocate(m) {
  const items = m.items || [];
  if (!items.length) return '<p>مقدرتش أطلع نتيجة. جرّب تكتب العناوين بشكل أوضح.</p>';
  const found = items.filter((i) => i.found).length;
  return (
    `<p class="muted small">لقيت ${found} من ${items.length} عنوان. أرقام الصفحات حسب ترتيب صفحات الملف.</p>` +
    items
      .map((it) => {
        if (!it.found)
          return `<div class="loc miss"><div class="t">✗ ${esc(it.title || '')}</div><div class="how">${esc(it.how_to_find || 'مش موجود في الملفات.')}</div></div>`;
        const doc = findDoc(it.file);
        const s = it.start_page;
        const e = it.end_page;
        const pages = s ? (e && e !== s ? `من صفحة <b>${s}</b> إلى صفحة <b>${e}</b> <span class="muted small">(${Math.abs(e - s) + 1} صفحة)</span>` : `صفحة <b>${s}</b>`) : 'الصفحة مش محددة';
        const printed = it.printed_start ? `<div class="how">رقم الصفحة المطبوع في الكتاب: ${esc(it.printed_start)}${it.printed_end ? ' – ' + esc(it.printed_end) : ''}</div>` : '';
        const matched = it.matched_heading && it.matched_heading.trim() !== (it.title || '').trim() ? `<div class="how">مكتوب في الملف: «${esc(it.matched_heading)}»</div>` : '';
        const btns = doc && s ? `<div class="row"><button class="btn small" data-open="${doc.id}" data-p="${s}">افتح البداية</button>${e && e !== s ? `<button class="btn ghost small" data-open="${doc.id}" data-p="${e}">افتح النهاية</button>` : ''}</div>` : '';
        return `<div class="loc"><div class="t">✓ ${esc(it.title || '')}</div>${matched}<div class="pages">${pages}</div><div class="how">📄 ${esc(it.file || doc?.name || '')}</div>${printed}${it.how_to_find ? `<div class="how">💡 ${esc(it.how_to_find)}</div>` : ''}${btns}</div>`;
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
    el.innerHTML = `<p>⚠️ ${esc(m.text)}</p>`;
    return;
  }
  el.innerHTML = (m.mode === 'locate' && m.items ? renderLocate(m) : md(m.text)) + `<div class="tools"><button class="btn ghost small" data-copy>نسخ</button></div>`;
}

function msgEl(m) {
  const el = document.createElement('div');
  el.className = 'msg ' + (m.role === 'user' ? 'user' : 'model');
  el._msg = m;
  if (m.role === 'user') {
    el.textContent = m.text || '';
    if (m.mode === 'locate') el.insertAdjacentHTML('afterbegin', '<div class="att">📑 البحث عن عناوين:</div>');
    if (m.atts?.length) el.insertAdjacentHTML('beforeend', `<div class="att">📎 ${m.atts.map(esc).join('، ')}</div>`);
  } else fillModel(el, m);
  return el;
}

function renderMessages() {
  const box = $('#messages');
  box.innerHTML = '';
  if (!state.chat.length) {
    box.innerHTML = hintCard();
    return;
  }
  state.chat.forEach((m) => box.appendChild(msgEl(m)));
}

function scrollBottom() {
  window.scrollTo({ top: document.body.scrollHeight });
}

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
    navigator.clipboard?.writeText(m.mode === 'locate' && m.items ? locateAsText(m) : m.text).then(() => toast('اتنسخ'));
  }
});

$('#newChat').addEventListener('click', async () => {
  if (state.busy) return;
  if (state.chat.length && !confirm('تبدأ محادثة جديدة؟ المحادثة الحالية هتتمسح.')) return;
  state.chat = [];
  await db.set('chat', state.chat);
  renderMessages();
});

/* مرفقات السؤال */
function renderAttach() {
  const row = $('#attachRow');
  row.hidden = !state.pending.length;
  row.innerHTML = state.pending.map((a, i) => `<span class="chip">📎 <span class="ellipsis">${esc(a.name)}</span><button type="button" data-rm="${i}" aria-label="شيل">✕</button></span>`).join('');
}
$('#attachRow').addEventListener('click', (e) => {
  const b = e.target.closest('[data-rm]');
  if (!b) return;
  state.pending.splice(+b.dataset.rm, 1);
  renderAttach();
});
$('#qAttach').addEventListener('change', async (e) => {
  for (const f of e.target.files) {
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
  e.target.value = '';
  renderAttach();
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
$('#composer').addEventListener('submit', (e) => {
  e.preventDefault();
  send();
});

function setBusy(b) {
  state.busy = b;
  const btn = $('#sendBtn');
  btn.classList.toggle('stop', b);
  btn.setAttribute('aria-label', b ? 'إيقاف' : 'إرسال');
  btn.innerHTML = b
    ? '<svg viewBox="0 0 24 24" width="18" height="18"><rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor"/></svg>'
    : '<svg viewBox="0 0 24 24" width="22" height="22"><path fill="currentColor" d="M2 21l21-9L2 3v7l15 2-15 2z" transform="scale(-1,1) translate(-24,0)"/></svg>';
}

/* ---------- الرفع لـ Gemini (في الخلفية) ---------- */
// الملف بيترفع أول ما يتضاف، علشان لما تسأل يكون جاهز. والنسخة المرفوعة بتفضل صالحة 48 ساعة.
const uploads = new Map(); // doc.id -> { promise, stage, progress, onStatus }

const isUploaded = (d) => !!d._inline || (d.gemini && d.gemini.keyTag === keyTag() && d.gemini.expiresAt > Date.now() + 10 * 60e3);

function upLabel(d) {
  const j = uploads.get(d.id);
  if (j) return `<span class="badge">⏳ ${j.stage}${j.progress ? ' ' + Math.round(j.progress * 100) + '%' : '…'}</span>`;
  if (isUploaded(d)) return '<span class="badge ok">⚡ جاهز للأسئلة</span>';
  if (d._upErr) return `<span class="badge warn" title="${esc(d._upErr)}">الرفع فشل — هيتعاد مع السؤال</span>`;
  return d.type === 'image' ? '<span class="badge">صورة</span>' : '';
}

function renderUpState(d) {
  const el = document.querySelector(`.doc[data-id="${d.id}"] .upstate`);
  if (el) el.innerHTML = upLabel(d);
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
    job.stage = 'بيرفع';
    job.progress = 0;
    notify(true);
    try {
      const up = await G.uploadFile(state.settings.key, blob, mime, d.name, (p) => ((job.progress = p), notify()));
      d.gemini = { ...up, keyTag: keyTag(), stamped, light };
      d._upErr = null;
      await db.putDoc(d);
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

function buildContents({ docs, fileParts, history, text, attParts, mode }) {
  const intro = [{ text: `المستندات المرجعية (${docs.length}):` }];
  docs.forEach((d, i) => {
    const stamped = d._inline ? d._inline.stamped : d.gemini?.stamped;
    const desc = d.type === 'pdf' ? `PDF، ${d.pages} صفحة${stamped ? '، وعلى كل صفحة ختم أحمر [p N] في الركن السفلي = رقم الصفحة في الملف' : ''}` : 'صورة';
    intro.push({ text: `\n=== الملف ${i + 1}: «${d.name}» — ${desc} ===` });
    intro.push(fileParts[i]);
  });
  intro.push({ text: '\n(دي كل المستندات المرجعية. أي إجابة لازم تكون منها هي بس.)' });

  const contents = [
    { role: 'user', parts: intro },
    { role: 'model', parts: [{ text: 'تمام، قرأت المستندات. هجاوب منها هي بس وهذكر اسم الملف ورقم الصفحة.' }] },
  ];
  const push = (role, parts) => {
    const last = contents[contents.length - 1];
    if (last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };
  history.forEach((m, i) => {
    const next = history[i + 1];
    // نتجاهل الأسئلة اللي ردها كان خطأ (ومعاها الخطأ نفسه)
    if (m.error || (!m.text && !m.items) || (m.role === 'user' && next?.error)) return;
    if (m.role === 'user') {
      const t = (m.mode === 'locate' ? 'حدد مكان العناوين دي:\n' : '') + (m.text || '(أسئلة في مرفق)') + (m.atts?.length ? `\n[كان مرفق مع الرسالة: ${m.atts.join('، ')}]` : '');
      push('user', [{ text: t }]);
    } else push('model', [{ text: m.mode === 'locate' && m.items ? locateAsText(m) : m.text }]);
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

async function send() {
  if (state.busy) {
    state.ctrl?.abort();
    return;
  }
  const text = input.value.trim();
  const atts = state.pending.slice();
  if (!text && !atts.length) return;
  if (!state.settings.key) {
    toast('حط مفتاح Gemini الأول');
    return showTab('settings');
  }
  const docs = state.docs.filter((d) => d.selected);
  if (!docs.length) {
    toast('اختار ملف واحد على الأقل');
    return showTab('files');
  }
  const big = docs.find(isOverLimit);
  if (big) {
    toast(`"${big.name}" أكبر من حد Gemini — صغّره الأول`, 5000);
    showTab('files');
    return openShrink(big);
  }
  if (state.mode === 'locate' && !text) return toast('اكتب العناوين اللي عايز تدور عليها');
  if (!navigator.onLine) return toast('محتاج نت علشان أسأل Gemini');

  const mode = state.mode;
  const { key } = state.settings;
  const history = state.chat.slice(-12);
  const userMsg = { role: 'user', mode, text, atts: atts.map((a) => a.name) };
  const modelMsg = { role: 'model', mode, text: '' };
  if (!state.chat.length) $('#messages').innerHTML = '';
  state.chat.push(userMsg, modelMsg);
  input.value = '';
  autosize();
  state.pending = [];
  renderAttach();

  const box = $('#messages');
  box.appendChild(msgEl(userMsg));
  const mEl = document.createElement('div');
  mEl.className = 'msg model';
  mEl._msg = modelMsg;
  box.appendChild(mEl);
  const status = (s) => {
    mEl.innerHTML = `<div class="status"><span class="spinner"></span><span>${esc(s)}</span></div>`;
    scrollBottom();
  };
  status('بيجهّز…');
  setBusy(true);
  const ctrl = new AbortController();
  state.ctrl = ctrl;

  try {
    const fileParts = await prepareDocs(docs, status, ctrl.signal);
    const attParts = await Promise.all(atts.map((a) => inlinePart(a.blob, a.mime)));
    const contents = buildContents({ docs, fileParts, history, text, attParts, mode });
    const body = {
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents,
      generationConfig: { temperature: 0.2 },
    };
    // لو الموديل مشغول (503) أو خلص حده المجاني (429) أو اتلغى (404) أو علّق، نجرب موديل تاني تلقائيًا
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
        break;
      } catch (e) {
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
        status(`الموديل ${model} ${e.status === 404 ? 'مبقاش متاح' : 'مشغول دلوقتي'} — بجرب ${next}…`);
        model = next;
      }
    }
    if (model !== primary) {
      state.fallback = { from: primary, to: model, at: Date.now() };
      modelMsg.text += `\n\n_(اتجاوب بموديل ${model} لأن الموديل الأساسي ${primary} كان مشغول)_`;
    } else state.fallback = null;
    fillModel(mEl, modelMsg);

    async function ask(model) {
      // مهلة: لو الموديل معلّق ومبيردش، نلغي ونجرب غيره
      const att = new AbortController();
      const onAbort = () => att.abort();
      ctrl.signal.addEventListener('abort', onAbort);
      let timedOut = false;
      let timer = setTimeout(() => {
        timedOut = true;
        att.abort();
      }, mode === 'locate' ? 60e3 : 25e3);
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
        status('بيقرا ويفكّر…');
        let acc = '';
        for await (const ch of G.streamGenerate(key, model, body, att.signal)) {
          clearTimeout(timer); // أول ما الرد يبدأ نلغي المهلة
          if (ch.blocked) throw new Error('Gemini رفض يرد على السؤال ده (' + ch.blocked + ').');
          if (ch.text) {
            acc += ch.text;
            modelMsg.text = acc;
            mEl.innerHTML = md(acc);
            scrollBottom();
          }
          if (ch.finish === 'MAX_TOKENS') acc += '\n\n_(الإجابة طويلة واتقطعت — اكتب "كمّل")_';
          if (ch.finish === 'SAFETY' || ch.finish === 'RECITATION') acc += '\n\n_(Gemini وقف الإجابة لأسباب الحماية)_';
        }
        if (!acc.trim()) throw new G.GeminiError('مجاش رد. جرّب تاني أو غيّر الموديل من الإعدادات.', 502);
        modelMsg.text = acc;
      } catch (e) {
        if (timedOut && !ctrl.signal.aborted) throw new G.GeminiError('الموديل اتأخر جدًا في الرد. جرّب تاني بعد شوية.', 504);
        throw e;
      } finally {
        clearTimeout(timer);
        ctrl.signal.removeEventListener('abort', onAbort);
      }
    }
  } catch (e) {
    if (e.name === 'AbortError') {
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
    setBusy(false);
    state.ctrl = null;
    scrollBottom();
    await db.set('chat', state.chat);
    for (const d of docs) await db.putDoc(d);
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
    st.textContent = `✓ المفتاح شغال — الموديل: ${primaryModel()}`;
    toast('تمام! المفتاح اتحفظ');
    state.docs.forEach(prefetch);
  } catch (e) {
    st.textContent = '✗ ' + (e.message || e);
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
  await db.clearAll();
  await db.set('settings', settings);
  state.docs = [];
  state.chat = [];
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
    state.chat = (await db.get('chat')) || [];
    state.docs = ((await db.allDocs()) || []).sort((a, b) => a.createdAt - b.createdAt);
  } catch (e) {
    toast('مشكلة في التخزين: ' + e.message, 6000);
  }
  $('#apiKey').value = state.settings.key || '';
  $('#model').value = state.settings.modelChosen ? state.settings.model : '';
  if (state.settings.key) $('#keyStatus').textContent = '✓ في مفتاح محفوظ';
  renderDocs();
  renderModelInfo();
  setMode('ask');
  updateNet();
  if (!state.settings.key) showTab('settings');
  navigator.storage?.persist?.().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
  if (state.settings.key) {
    // نجهّز الملفات المختارة من دلوقتي علشان أول سؤال يبقى سريع
    state.docs.forEach(prefetch);
    G.listModels(state.settings.key)
      .then((m) => (fillModelList(m), saveSettings()))
      .catch(() => {});
  }
}
init();
