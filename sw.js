/* 서비스워커: 앱 설치 + 안드로이드 '공유' 메뉴로 받은 파일을 잠시 보관 */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

function idb() {
  return new Promise((res, rej) => {
    const o = indexedDB.open('share', 1);
    o.onupgradeneeded = () => o.result.createObjectStore('kv');
    o.onsuccess = () => res(o.result);
    o.onerror = () => rej(o.error);
  });
}
async function addPending(files) {
  const d = await idb();
  await new Promise((res, rej) => {
    const tx = d.transaction('kv', 'readwrite'), st = tx.objectStore('kv'), g = st.get('pending');
    g.onsuccess = () => st.put((g.result || []).concat(files), 'pending');
    tx.oncomplete = res; tx.onerror = () => rej(tx.error);
  });
  d.close();
}

self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'POST' || !u.pathname.endsWith('/share-target')) return; // 나머지 요청은 그대로 통과
  e.respondWith((async () => {
    try {
      const fd = await e.request.formData();
      const files = fd.getAll('files').filter((f) => f && typeof f === 'object' && 'size' in f);
      if (files.length) await addPending(files);
    } catch (_) {}
    return Response.redirect(new URL('./?shared=1', self.registration.scope).href, 303);
  })());
});
