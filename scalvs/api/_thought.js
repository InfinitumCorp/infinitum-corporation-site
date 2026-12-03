// Strip a leading <thought>...</thought> / <think>...</think> block (Gemma 4 emits one before the answer).

const OPEN = /^<(thought|think)>/i;

// Decide on the head of a reply. { done:false } means "keep buffering".
function head(pending) {
  const s = pending.replace(/^\s+/, '');
  const m = OPEN.exec(s);
  if (m) {
    const close = `</${m[1]}>`;
    const at = s.toLowerCase().indexOf(close);
    return at < 0 ? { done: false, out: '' } : { done: true, out: s.slice(at + close.length).replace(/^\s+/, '') };
  }
  const low = s.toLowerCase();
  if (low === '' || '<thought>'.startsWith(low) || '<think>'.startsWith(low)) return { done: false, out: '' };
  return { done: true, out: pending };
}

export function stripThought(text) {
  const r = head(String(text ?? ''));
  return r.done ? r.out : OPEN.test(String(text ?? '').trimStart()) ? '' : String(text ?? '');
}

// Wraps an OpenAI-style SSE body so the leading thought block never reaches the caller.
export function stripThoughtStream(body) {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  return new ReadableStream({
    async start(controller) {
      const reader = body.getReader();
      let buf = '';
      let pending = '';
      let decided = false;
      let template = null;
      const emit = (obj) => controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
      const text = (t) => t && emit({ ...(template || {}), choices: [{ index: 0, delta: { content: t } }] });
      const flush = () => { if (!decided) { decided = true; text(OPEN.test(pending.trimStart()) ? '' : pending); } };
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += (typeof value === 'string' ? value : dec.decode(value, { stream: true })).replace(/\r\n/g, '\n');
          let cut;
          while ((cut = buf.indexOf('\n\n')) >= 0) {
            const line = buf.slice(0, cut).split('\n').find((l) => l.startsWith('data:'));
            buf = buf.slice(cut + 2);
            if (!line) continue;
            const payload = line.slice(5).trim();
            if (payload === '[DONE]') { flush(); controller.enqueue(enc.encode('data: [DONE]\n\n')); continue; }
            let data;
            try { data = JSON.parse(payload); } catch { continue; }
            const c = data?.choices?.[0]?.delta?.content;
            if (decided || typeof c !== 'string') { emit(data); continue; }
            template = { ...data, choices: undefined };
            pending += c;
            const r = head(pending);
            if (r.done) { decided = true; text(r.out); }
          }
        }
        flush();
      } catch { /* upstream broke: end the stream */ }
      reader.cancel().catch(() => {});
      try { controller.close(); } catch { /* closed */ }
    },
    cancel() { body.cancel?.().catch?.(() => {}); },
  });
}
