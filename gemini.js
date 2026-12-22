// التعامل مع Gemini API مباشرة من الموبايل (بدون سيرفر وسيط)
const BASE = 'https://generativelanguage.googleapis.com';

export class GeminiError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.status = status;
  }
}

export function friendly(status, detail = '') {
  if (status === 400 && /api key/i.test(detail)) return 'مفتاح الـ API غلط. راجعه في الإعدادات.';
  if (status === 400) return 'Gemini رفض الطلب: ' + detail;
  if (status === 401 || status === 403) return 'المفتاح مش مسموح له بالخدمة دي. ' + detail;
  if (status === 404) return 'الموديل أو الملف مش موجود. اختار موديل تاني من الإعدادات. ' + detail;
  if (status === 413) return 'الملف كبير جدًا على Gemini. استخدم زر "تصغير الملف".';
  if (status === 429) return 'وصلت لحد الاستخدام المجاني مؤقتًا. استنى دقيقة وجرّب تاني، أو قلّل عدد الملفات المختارة.';
  if (status >= 500) return 'سيرفر Gemini مشغول دلوقتي. جرّب تاني بعد شوية.';
  return detail || 'حصل خطأ (' + status + ')';
}

async function check(res) {
  if (res.ok) return res;
  let detail = '';
  try {
    detail = (await res.json()).error?.message || '';
  } catch {}
  throw new GeminiError(friendly(res.status, detail), res.status);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function listModels(key) {
  const res = await check(await fetch(`${BASE}/v1beta/models?pageSize=200`, { headers: { 'x-goog-api-key': key } }));
  const j = await res.json();
  return (j.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent') && /gemini/i.test(m.name))
    .map((m) => ({ id: m.name.replace(/^models\//, ''), label: m.displayName || m.name }));
}

// رفع ملف لـ Gemini Files API (بيفضل موجود 48 ساعة)
export async function uploadFile(key, blob, mime, displayName, onProgress) {
  const start = await check(
    await fetch(`${BASE}/upload/v1beta/files`, {
      method: 'POST',
      headers: {
        'x-goog-api-key': key,
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': String(blob.size),
        'X-Goog-Upload-Header-Content-Type': mime,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ file: { display_name: displayName.slice(0, 120) } }),
    })
  );
  const uploadUrl = start.headers.get('x-goog-upload-url');
  if (!uploadUrl) throw new GeminiError('NO_UPLOAD_URL');

  let file = await new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', uploadUrl);
    x.setRequestHeader('X-Goog-Upload-Offset', '0');
    x.setRequestHeader('X-Goog-Upload-Command', 'upload, finalize');
    x.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
    x.onload = () => {
      if (x.status >= 200 && x.status < 300) {
        try {
          resolve(JSON.parse(x.responseText).file);
        } catch (e) {
          reject(e);
        }
      } else {
        let d = '';
        try {
          d = JSON.parse(x.responseText).error.message;
        } catch {}
        reject(new GeminiError(friendly(x.status, d), x.status));
      }
    };
    x.onerror = () => reject(new GeminiError('انقطع الاتصال أثناء رفع الملف. اتأكد من النت.'));
    x.send(blob);
  });

  for (let i = 0; file.state === 'PROCESSING' && i < 150; i++) {
    await sleep(2000);
    const r = await check(await fetch(`${BASE}/v1beta/${file.name}`, { headers: { 'x-goog-api-key': key } }));
    file = await r.json();
  }
  if (file.state === 'FAILED') throw new GeminiError('Gemini مقدرش يقرا الملف ده. جرّب تصغّره أو تقسمه.');
  if (file.state === 'PROCESSING') throw new GeminiError('Gemini لسه بيجهز الملف. جرّب تاني بعد دقيقة.');
  return {
    name: file.name,
    uri: file.uri,
    mime: file.mimeType || mime,
    expiresAt: file.expirationTime ? Date.parse(file.expirationTime) : Date.now() + 46 * 3600e3,
  };
}

// إجابة متدفقة (بتظهر كلمة كلمة)
export async function* streamGenerate(key, model, body, signal) {
  const res = await check(
    await fetch(`${BASE}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    })
  );
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      let j;
      try {
        j = JSON.parse(line.slice(5).trim());
      } catch {
        continue;
      }
      if (j.error) throw new GeminiError(friendly(j.error.code || 0, j.error.message), j.error.code || 0);
      const c = j.candidates?.[0];
      const text = (c?.content?.parts || [])
        .filter((p) => !p.thought)
        .map((p) => p.text || '')
        .join('');
      yield { text, finish: c?.finishReason, blocked: j.promptFeedback?.blockReason };
    }
  }
}

export async function generate(key, model, body, signal) {
  const res = await check(
    await fetch(`${BASE}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    })
  );
  const j = await res.json();
  if (j.promptFeedback?.blockReason) throw new GeminiError('Gemini رفض يرد على الطلب ده (' + j.promptFeedback.blockReason + ').');
  const c = j.candidates?.[0];
  return (c?.content?.parts || [])
    .filter((p) => !p.thought)
    .map((p) => p.text || '')
    .join('');
}
