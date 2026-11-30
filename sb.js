/* sb.js — 폰 앱과 크롬 확장이 같이 쓰는 최소 Supabase REST 클라이언트.
   외부 라이브러리 없이 fetch만 사용합니다. (확장 프로그램은 원격 코드를 불러올 수 없어서) */
(function (g) {
  'use strict';
  const KEEP_MS = 3 * 24 * 60 * 60 * 1000;   // 중간 저장소 보관 기간: 3일
  const BUCKET = 'inbox';
  const PART_BYTES = 45 * 1024 * 1024;         // 조각 크기 (무료 요금제 파일당 상한 50MB보다 작게)
  const MAX_FILE = 500 * 1024 * 1024;          // 파일 하나 최대 (무료 저장 용량 1GB를 고려)
  const MAX_PARTS = 20;
  // 저장 공간 관리 (무료 요금제 전체 1GB)
  const ROOM_HIGH = 700 * 1024 * 1024;         // 이 값을 넘으면
  const ROOM_LOW = 500 * 1024 * 1024;          // 받은 파일을 오래된 순으로 지워 이 값 아래로
  const ROOM_HARD = 950 * 1024 * 1024;         // 지워도 이 값을 넘으면 새 업로드 중단 (1GB 여유)
  // 저장소 안의 실제 파일 목록: 조각이 1개면 path 그대로, 여러 개면 path.p001, path.p002 …
  function partPaths(row) {
    const n = Math.max(1, Math.min(MAX_PARTS, Number(row && row.parts) || 1));
    if (n === 1) return [row.path];
    return Array.from({ length: n }, (_, i) => row.path + '.p' + String(i + 1).padStart(3, '0'));
  }

  // 여러 모양으로 붙여넣어도 https://<프로젝트id>.supabase.co 로 맞춰 줌
  //  - https://abcd.supabase.co/rest/v1/  (Data API 주소)   - abcd.supabase.co   (https 없이)
  //  - https://supabase.com/dashboard/project/abcd/...       (대시보드 주소)
  function normUrl(u) {
    let s = String(u || '').trim().toLowerCase().replace(/\s+/g, '');
    let m = s.match(/supabase\.com\/dashboard\/project\/([a-z0-9]{8,40})(?:[\/?#]|$)/);
    if (m) return 'https://' + m[1] + '.supabase.co';
    if (!/^https?:\/\//.test(s)) s = 'https://' + s;
    m = s.match(/^https?:\/\/([a-z0-9-]+)\.supabase\.co(?::443)?(?:[\/?#].*)?$/);
    if (m) return 'https://' + m[1] + '.supabase.co';
    throw new Error('Project URL은 https://xxxx.supabase.co 모양이어야 합니다. 대시보드 주소창의 project/ 뒤 영문을 xxxx 자리에 넣어도 됩니다.');
  }
  function b64urlDecode(p) {
    p = p.replace(/-/g, '+').replace(/_/g, '/');
    p += '==='.slice((p.length + 3) % 4);
    const bin = atob(p), u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(u);
  }
  function jwtSub(t) { try { return JSON.parse(b64urlDecode(String(t).split('.')[1])).sub || null; } catch (_) { return null; } }
  async function errorOf(r) {
    let t = ''; try { t = await r.text(); } catch (_) {}
    let m = t;
    try { const j = JSON.parse(t); m = j.message || j.error_description || j.msg || j.error || t; } catch (_) {}
    const e = new Error('[' + r.status + '] ' + String(m).slice(0, 300));
    e.status = r.status; e.body = t;
    return e;
  }
  // 저장소 안의 경로: <사용자id>/<시각>-<난수>.<확장자> (영문만, Supabase가 한글 키를 거부하므로)
  function makePath(uid, name) {
    const i = String(name).lastIndexOf('.');
    const ext = i > 0 ? String(name).slice(i + 1).toLowerCase() : '';
    const rnd = Array.from(crypto.getRandomValues(new Uint8Array(6)), b => b.toString(16).padStart(2, '0')).join('');
    return uid + '/' + Date.now() + '-' + rnd + (/^[a-z0-9]{1,10}$/.test(ext) ? '.' + ext : '');
  }

  /* store: { get(): Promise<object>, set(patch): Promise<void> } — 설정과 토큰을 보관 */
  function SB(store) { this.store = store; this._tok = null; }

  SB.prototype.cfg = function () { return this.store.get(); };

  SB.prototype.login = async function (url, key, email, password) {
    url = normUrl(url); key = String(key || '').trim();
    if (!key) throw new Error('API 키(anon 또는 publishable)를 넣어 주세요.');
    const r = await fetch(url + '/auth/v1/token?grant_type=password', {
      method: 'POST', headers: { apikey: key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: String(email || '').trim(), password: String(password || '') })
    });
    if (!r.ok) throw await errorOf(r);
    const j = await r.json();
    await this._saveTok(j, { url, key });
  };

  SB.prototype._clear = async function () { await this.store.set({ access: '', refresh: '', exp: 0, uid: '' }); };
  // 로그아웃: 이 기기의 서버 로그인(세션)만 끊음 → 이 기기에 남은 토큰이 유출돼도 다시 쓸 수 없음.
  // scope=local 을 꼭 붙여야 함 (안 붙이면 Supabase 기본값이 '모든 기기 로그아웃')
  SB.prototype.logout = async function () {
    try {
      const c = await this.cfg(), t = await this.token();
      await fetch(c.url + '/auth/v1/logout?scope=local', { method: 'POST', headers: { apikey: c.key, Authorization: 'Bearer ' + t } });
    } catch (_) {}
    await this._clear();
  };

  // 비밀번호 변경: 지금 비밀번호로 다시 로그인해 본인 확인 → 새 비밀번호로 변경
  // signOutOthers=true 이면 이 기기를 뺀 다른 기기(PC 확장 등)의 로그인을 모두 끊음
  SB.prototype.changePassword = async function (current, next, signOutOthers) {
    current = String(current || ''); next = String(next || '');
    if (next.length < 8) throw new Error('새 비밀번호는 8자 이상으로 정해 주세요.');
    if (next === current) throw new Error('새 비밀번호가 지금 비밀번호와 같습니다.');
    const c = await this.cfg();
    const me = await this.json('/auth/v1/user');
    const email = me && me.email;
    if (!email) throw new Error('계정 이메일을 확인하지 못했습니다.');
    const r = await fetch(c.url + '/auth/v1/token?grant_type=password', {
      method: 'POST', headers: { apikey: c.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: current })
    });
    if (!r.ok) { const e = await errorOf(r); if (r.status === 400) e.message = '지금 비밀번호가 맞지 않습니다.'; throw e; }
    const oldAccess = c.access;
    await this._saveTok(await r.json());
    // 본인 확인용으로 새로 만든 로그인이 있으니, 이전 로그인은 끊어서 남기지 않음
    if (oldAccess) { try { await fetch(c.url + '/auth/v1/logout?scope=local', { method: 'POST', headers: { apikey: c.key, Authorization: 'Bearer ' + oldAccess } }); } catch (_) {} }
    try {
      await this.req('/auth/v1/user', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: next }) });
    } catch (e) {
      if (/weak|short|characters/i.test(e.body || e.message)) e.message = '비밀번호가 너무 약합니다. 더 길게, 숫자·기호를 섞어 주세요.';
      throw e;
    }
    if (signOutOthers) await this.req('/auth/v1/logout?scope=others', { method: 'POST' });
  };

  SB.prototype._saveTok = async function (j, extra) {
    if (!j || !j.access_token || !j.refresh_token) throw new Error('로그인 응답이 올바르지 않습니다.');
    const uid = (j.user && j.user.id) || jwtSub(j.access_token);
    if (!uid) throw new Error('사용자 id를 확인하지 못했습니다.');
    await this.store.set(Object.assign({}, extra || {}, {
      access: j.access_token, refresh: j.refresh_token,
      exp: Date.now() + (Number(j.expires_in) || 3600) * 1000, uid
    }));
  };

  // 동시에 여러 곳에서 불러도 갱신 요청은 한 번만
  SB.prototype.token = function () {
    if (this._tok) return this._tok;
    this._tok = (async () => {
      const c = await this.cfg();
      if (!c.url || !c.key) { const e = new Error('설정이 필요합니다.'); e.needLogin = true; throw e; }
      if (c.access && c.exp > Date.now() + 60000) return c.access;
      if (!c.refresh) { const e = new Error('로그인이 필요합니다.'); e.needLogin = true; throw e; }
      const r = await fetch(c.url + '/auth/v1/token?grant_type=refresh_token', {
        method: 'POST', headers: { apikey: c.key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: c.refresh })
      });
      if (!r.ok) {
        const e = await errorOf(r);
        if (r.status >= 400 && r.status < 500) { await this._clear(); e.needLogin = true; e.message = '로그인이 만료됐습니다. 다시 로그인하세요. ' + e.message; }
        throw e;
      }
      const j = await r.json();
      await this._saveTok(j);
      return j.access_token;
    })().finally(() => { this._tok = null; });
    return this._tok;
  };

  SB.prototype.req = async function (path, opt) {
    opt = opt || {};
    const c = await this.cfg(), t = await this.token();
    const r = await fetch(c.url + path, Object.assign({}, opt, {
      headers: Object.assign({ apikey: c.key, Authorization: 'Bearer ' + t }, opt.headers || {})
    }));
    if (!r.ok) throw await errorOf(r);
    return r;
  };
  SB.prototype.json = async function (path, opt) {
    const r = await this.req(path, opt); const t = await r.text(); return t ? JSON.parse(t) : null;
  };

  /* ---------- 목록 ---------- */
  SB.prototype.listPending = function (limit) {
    return this.json('/rest/v1/files?select=id,name,path,size,parts,created_at&dest=eq.pc&downloaded_at=is.null&order=created_at.asc&limit=' + (limit || 50));
  };
  SB.prototype.listRecent = function (limit) {
    return this.json('/rest/v1/files?select=id,name,path,size,parts,mime,dest,created_at,downloaded_at&order=created_at.desc&limit=' + (limit || 100));
  };
  SB.prototype.countPending = async function () {
    const rows = await this.json('/rest/v1/files?select=id&dest=eq.pc&downloaded_at=is.null&limit=1000');
    return (rows || []).length;
  };
  SB.prototype.getRows = function (ids) {
    const safe = (ids || []).filter(x => /^[0-9a-f-]{36}$/i.test(String(x)));
    if (!safe.length) return Promise.resolve([]);
    return this.json('/rest/v1/files?select=id,name,path,size,parts,mime,dest,created_at,downloaded_at&id=in.(' + safe.join(',') + ')');
  };
  // PC로 다시: '받음' 표시를 지워 새 파일로 되돌림 → 켜져 있는 PC가 자동으로 다시 받음
  SB.prototype.markPending = function (id) {
    return this.req('/rest/v1/files?id=eq.' + encodeURIComponent(id), {
      method: 'PATCH', headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ downloaded_at: null })
    });
  };
  // 파일 내용 받기(조각이면 합쳐서) → Blob. 크기가 안 맞으면 오류
  SB.prototype.fetchBlob = async function (row, onProgress) {
    const paths = SB.partPaths(row), parts = [];
    for (let i = 0; i < paths.length; i++) {
      const url = await this.signedUrl(paths[i], 600);
      const r = await fetch(url);
      if (!r.ok) throw new Error('파일을 받지 못했습니다 (' + r.status + ')');
      parts.push(await r.blob());
      if (onProgress) onProgress((i + 1) / paths.length);
    }
    const b = new Blob(parts, { type: row.mime || 'application/octet-stream' });
    if (b.size !== Number(row.size)) throw new Error('받은 크기가 맞지 않습니다 (' + b.size + ' / ' + row.size + ')');
    return b;
  };
  SB.prototype.insertRow = function (row) {
    return this.req('/rest/v1/files', { method: 'POST', headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' }, body: JSON.stringify(row) });
  };
  SB.prototype.markDownloaded = function (id, when) {
    return this.req('/rest/v1/files?id=eq.' + encodeURIComponent(id), {
      method: 'PATCH', headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ downloaded_at: new Date(when || Date.now()).toISOString() })
    });
  };

  /* ---------- 저장소 ---------- */
  SB.prototype.uploadUrl = async function (path) { const c = await this.cfg(); return c.url + '/storage/v1/object/' + BUCKET + '/' + path; };
  // downloadName을 주면 서버가 "이 이름으로 저장하라"는 헤더(Content-Disposition)를 붙여 보냄
  SB.prototype.signedUrl = async function (path, seconds, downloadName) {
    const c = await this.cfg();
    const j = await this.json('/storage/v1/object/sign/' + BUCKET + '/' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expiresIn: seconds || 600 })
    });
    const s = j && (j.signedURL || j.signedUrl);
    if (!s) throw new Error('다운로드 주소를 만들지 못했습니다.');
    let full = /^https:\/\//.test(s) ? s : c.url + '/storage/v1' + (s.startsWith('/') ? s : '/' + s);
    if (downloadName) full += (full.includes('?') ? '&' : '?') + 'download=' + encodeURIComponent(downloadName);
    return full;
  };
  // 파일과 목록 행을 함께 지움 (파일 먼저, 성공하면 행)
  SB.prototype.removeRows = async function (rows) {
    if (!rows || !rows.length) return 0;
    await this.req('/storage/v1/object/' + BUCKET, {
      method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: rows.flatMap(partPaths) })
    });
    await this.req('/rest/v1/files?id=in.(' + rows.map(r => encodeURIComponent(r.id)).join(',') + ')', { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
    return rows.length;
  };
  // 전체 사용량: 모든 사용자 합계(SQL 함수 storage_total). 함수가 없으면 내 파일 합계로 대신
  SB.prototype.totalUsed = async function () {
    try {
      const v = await this.json('/rest/v1/rpc/storage_total', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0) return n;
    } catch (e) { if (e.needLogin) throw e; }
    const rows = (await this.json('/rest/v1/files?select=size&limit=1000')) || [];
    return rows.reduce((a, r) => a + (Number(r.size) || 0), 0);
  };
  // 공간 확보: (지금 사용량 + 올릴 크기)가 700MB를 넘으면 내가 올린 파일 중 "PC가 이미 받은 것"만
  // 오래된 순으로 지워 500MB 아래로. 아직 안 받은 파일은 절대 지우지 않음.
  SB.prototype.makeRoom = async function (incoming) {
    incoming = Math.max(0, Number(incoming) || 0);
    let total = await this.totalUsed();
    if (total + incoming <= ROOM_HIGH) return { total, removed: 0, freed: 0 };
    const rows = (await this.json('/rest/v1/files?select=id,path,parts,size&downloaded_at=not.is.null&order=created_at.asc&limit=200')) || [];
    const del = []; let freed = 0;
    for (const r of rows) {
      if (total + incoming <= ROOM_LOW) break;
      del.push(r); const n = Number(r.size) || 0; total -= n; freed += n;
    }
    if (del.length) await this.removeRows(del);
    return { total, removed: del.length, freed };
  };

  // 3일 정리: "PC가 이미 받았고" + "올린 지 3일 지난" 파일만 지움. 아직 못 받은 파일은 지우지 않음.
  SB.prototype.cleanup = async function (now) {
    const cut = new Date((now || Date.now()) - KEEP_MS).toISOString();
    const rows = await this.json('/rest/v1/files?select=id,path,parts&downloaded_at=not.is.null&created_at=lt.' + encodeURIComponent(cut) + '&limit=200');
    return this.removeRows(rows || []);
  };

  /* ---------- 사진 이름: 숫자뿐인 JPG는 촬영 시각으로 ----------
     안드로이드 사진 선택 창이 7647.jpg 같은 숫자 이름을 넘겨줄 때가 있어, 사진 속 촬영 정보(EXIF)로 이름을 만듦 */
  function exifDate(buf) {               // buf: 사진 앞부분 ArrayBuffer → 'YYYYMMDD_HHMMSS' 또는 null
    try {
      const v = new DataView(buf), n = v.byteLength;
      if (n < 4 || v.getUint16(0) !== 0xFFD8) return null;
      let o = 2;
      while (o + 4 <= n) {
        if (v.getUint8(o) !== 0xFF) return null;
        const mk = v.getUint8(o + 1);
        if (mk === 0xD9 || mk === 0xDA) return null;
        const len = v.getUint16(o + 2);
        if (len < 2) return null;
        if (mk === 0xE1 && o + 10 <= n && v.getUint32(o + 4) === 0x45786966 && v.getUint16(o + 8) === 0)
          return tiffDate(v, o + 10, Math.min(n, o + 2 + len));
        o += 2 + len;
      }
    } catch (_) {}
    return null;
  }
  function tiffDate(v, t, end) {
    if (t + 8 > end) return null;
    const bo = v.getUint16(t), le = bo === 0x4949 ? true : bo === 0x4D4D ? false : null;
    if (le === null) return null;
    const u16 = (p) => v.getUint16(p, le), u32 = (p) => v.getUint32(p, le);
    const ifd = (off) => {
      const p = t + off; if (off < 8 || p + 2 > end) return null;
      const out = {}, cnt = u16(p);
      for (let i = 0; i < cnt; i++) { const e = p + 2 + i * 12; if (e + 12 > end) break; out[u16(e)] = { type: u16(e + 2), count: u32(e + 4), at: e + 8 }; }
      return out;
    };
    const str = (en) => {
      if (!en || en.type !== 2 || en.count < 19) return null;
      const p = t + u32(en.at); if (p + 19 > end) return null;
      let s = ''; for (let i = 0; i < 19; i++) s += String.fromCharCode(v.getUint8(p + i));
      return s;
    };
    const d0 = ifd(u32(t + 4)); if (!d0) return null;
    let s = null;
    if (d0[0x8769]) { const ex = ifd(u32(d0[0x8769].at)); if (ex) s = str(ex[0x9003]) || str(ex[0x9004]); }   // 촬영 시각 → 디지털화 시각
    if (!s) s = str(d0[0x0132]);                                                                           // 없으면 파일 수정 시각
    const m = s && s.match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
    if (!m || m[1] === '0000' || +m[2] < 1 || +m[2] > 12 || +m[3] < 1 || +m[3] > 31) return null;
    return m[1] + m[2] + m[3] + '_' + m[4] + m[5] + m[6];
  }
  const isNumericJpg = (name) => /^\d+\.jpe?g$/i.test(String(name || ''));
  // 숫자뿐인 JPG 이름이면 촬영 시각 이름으로. 촬영 정보가 없으면 원래 이름 그대로
  async function photoName(file) {
    const name = String(file.name || '');
    if (!isNumericJpg(name)) return name;
    try { const d = exifDate(await file.slice(0, 256 * 1024).arrayBuffer()); if (d) return d + name.slice(name.lastIndexOf('.')).toLowerCase(); } catch (_) {}
    return name;
  }

  /* ---------- 설정 링크: 앱주소#s=<URL·공개키를 담은 값> ----------
     # 뒤 내용은 GitHub 서버로 전송되지 않고 앱 안에서만 읽힘. 이메일·비밀번호는 절대 넣지 않음. */
  function b64urlEncode(str) {
    const u = new TextEncoder().encode(str); let bin = '';
    for (let i = 0; i < u.length; i++) bin += String.fromCharCode(u[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  const KEY_RE = /^[A-Za-z0-9._-]{20,600}$/;   // anon(JWT) 또는 sb_publishable_... 모양
  function makeSetupLink(appUrl, url, key) {
    key = String(key || '').trim();
    if (!KEY_RE.test(key)) throw new Error('API 키 모양이 올바르지 않습니다.');
    if (/^sb_secret_/.test(key)) throw new Error('secret 키는 링크에 넣을 수 없습니다.');
    return String(appUrl).split('#')[0] + '#s=' + b64urlEncode(JSON.stringify({ u: normUrl(url), k: key }));
  }
  // 링크 전체나 앞뒤에 다른 글이 섞인 텍스트(카톡 메시지 등)에서도 찾아냄. 잘못된 값이면 null
  function parseSetupLink(text) {
    const m = String(text || '').match(/#s=([A-Za-z0-9_-]{10,2000})/);
    if (!m) return null;
    try {
      const j = JSON.parse(b64urlDecode(m[1]));
      const url = normUrl(j.u), key = String(j.k || '').trim();
      if (!KEY_RE.test(key) || /^sb_secret_/.test(key)) return null;
      return { url, key };
    } catch (_) { return null; }
  }

  SB.exifDate = exifDate; SB.photoName = photoName;
  SB.makeSetupLink = makeSetupLink; SB.parseSetupLink = parseSetupLink;
  SB.KEEP_MS = KEEP_MS; SB.BUCKET = BUCKET; SB.PART_BYTES = PART_BYTES; SB.ROOM_HIGH = ROOM_HIGH; SB.ROOM_LOW = ROOM_LOW; SB.ROOM_HARD = ROOM_HARD; SB.MAX_FILE = MAX_FILE; SB.partPaths = partPaths;
  SB.normUrl = normUrl; SB.jwtSub = jwtSub; SB.makePath = makePath;
  g.SB = SB;
})(typeof self !== 'undefined' ? self : globalThis);
