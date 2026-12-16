const C = 'tk-v2';
const BLOCK_SIZE = 524288;
const WINDOW_SIZE = 4 * 1024 * 1024;

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(C).then((c) => c.addAll(['./', './manifest.webmanifest', './icon-192.png'])));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== C).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

async function getStreamClient(clientId) {
  if (clientId) {
    const c = await self.clients.get(clientId);
    if (c) return c;
  }
  const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  return list[0] || null;
}

function requestStreamChunk(client, streamId, start, end) {
  return new Promise((resolve, reject) => {
    const mc = new MessageChannel();
    const timer = setTimeout(() => reject(new Error('Stream chunk timeout')), 30000);
    mc.port1.onmessage = (ev) => {
      clearTimeout(timer);
      if (ev.data?.error) reject(new Error(ev.data.error));
      else resolve(ev.data.bytes);
    };
    client.postMessage({ type: 'TG_STREAM_CHUNK', streamId, start, end }, [mc.port2]);
  });
}

function handleStream(e, url) {
  const streamId = url.pathname.split('/__tg_stream__/')[1].split('/')[0];
  const total = parseInt(url.searchParams.get('size'), 10);
  const mime = url.searchParams.get('mime') || 'application/octet-stream';
  if (!total || total <= 0 || !streamId) {
    return Promise.resolve(new Response('Invalid stream request', { status: 400 }));
  }

  const rangeHeader = e.request.headers.get('Range');
  let start = 0;
  let end = total - 1;
  let status = 200;

  if (rangeHeader) {
    const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
    if (!m) {
      return Promise.resolve(new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } }));
    }
    const [, a, b] = m;
    if (a === '' && b !== '') {
      start = Math.max(0, total - parseInt(b, 10));
      end = total - 1;
    } else if (b !== '') {
      start = parseInt(a, 10) || 0;
      end = Math.min(total - 1, parseInt(b, 10));
    } else {
      start = parseInt(a, 10) || 0;
      end = Math.min(total - 1, start + WINDOW_SIZE - 1);
    }
    status = 206;
  }

  if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= total || start > end) {
    return Promise.resolve(new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } }));
  }

  let pos = start;
  let cancelled = false;
  const stream = new ReadableStream({
    async pull(controller) {
      if (cancelled || pos > end) {
        try { controller.close(); } catch {}
        return;
      }
      const blockEnd = Math.min(end, (Math.floor(pos / BLOCK_SIZE) + 1) * BLOCK_SIZE - 1);
      try {
        const client = await getStreamClient(e.clientId);
        if (!client) throw new Error('No active client for stream');
        const bytes = await requestStreamChunk(client, streamId, pos, blockEnd);
        if (cancelled) return;
        const chunk = new Uint8Array(bytes);
        if (!chunk.byteLength) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
        pos += chunk.byteLength;
        if (pos > end) controller.close();
      } catch (err) {
        if (!cancelled) controller.error(err);
      }
    },
    cancel() {
      cancelled = true;
    },
  });

  const headers = {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Content-Length': String(end - start + 1),
    'Cache-Control': 'no-store',
  };
  if (status === 206) {
    headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
  }
  return Promise.resolve(new Response(stream, { status, headers }));
}

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || !e.request.url.startsWith(self.location.origin)) return;
  const url = new URL(e.request.url);
  if (url.pathname.includes('/__tg_stream__/')) {
    e.respondWith(handleStream(e, url));
    return;
  }
  e.respondWith(
    fetch(e.request)
      .then((r) => {
        const cp = r.clone();
        caches.open(C).then((c) => c.put(e.request, cp));
        return r;
      })
      .catch(() => caches.match(e.request))
  );
});

