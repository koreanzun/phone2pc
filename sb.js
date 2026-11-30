/* sb.js — 폰 앱과 크롬 확장이 같이 쓰는 최소 Supabase REST 클라이언트.
   외부 라이브러리 없이 fetch만 사용합니다. (확장 프로그램은 원격 코드를 불러올 수 없어서) */
(function (g) {
  'use strict';
  const KEEP_MS = 3 * 24 * 60 * 60 * 1000;   // 중간 저장소 보관 기간: 3일
  const BUCKET = 'inbox';
  const MAX_BYTES = 50 * 1024 * 1024;          // Supabase 무료 요금제 파일당 상한

  function normUrl(u) {
    const s = String(u || '').trim().replace(/\/+$/, '').toLowerCase();
    if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(s)) throw new Error('Project URL은 https://xxxx.supabase.co 형식이어야 합니다.');
    return s;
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
    return this.json('/rest/v1/files?select=id,name,path,size,created_at&downloaded_at=is.null&order=created_at.asc&limit=' + (limit || 50));
  };
  SB.prototype.listRecent = function (limit) {
    return this.json('/rest/v1/files?select=id,name,path,size,created_at,downloaded_at&order=created_at.desc&limit=' + (limit || 100));
  };
  SB.prototype.countPending = async function () {
    const rows = await this.json('/rest/v1/files?select=id&downloaded_at=is.null&limit=1000');
    return (rows || []).length;
  };
  SB.prototype.getRows = function (ids) {
    const safe = (ids || []).filter(x => /^[0-9a-f-]{36}$/i.test(String(x)));
    if (!safe.length) return Promise.resolve([]);
    return this.json('/rest/v1/files?select=id,name,path,size,created_at,downloaded_at&id=in.(' + safe.join(',') + ')');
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
      method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: rows.map(r => r.path) })
    });
    await this.req('/rest/v1/files?id=in.(' + rows.map(r => encodeURIComponent(r.id)).join(',') + ')', { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
    return rows.length;
  };
  // 3일 정리: "PC가 이미 받았고" + "올린 지 3일 지난" 파일만 지움. 아직 못 받은 파일은 지우지 않음.
  SB.prototype.cleanup = async function (now) {
    const cut = new Date((now || Date.now()) - KEEP_MS).toISOString();
    const rows = await this.json('/rest/v1/files?select=id,path&downloaded_at=not.is.null&created_at=lt.' + encodeURIComponent(cut) + '&limit=200');
    return this.removeRows(rows || []);
  };

  SB.KEEP_MS = KEEP_MS; SB.BUCKET = BUCKET; SB.MAX_BYTES = MAX_BYTES;
  SB.normUrl = normUrl; SB.jwtSub = jwtSub; SB.makePath = makePath;
  g.SB = SB;
})(typeof self !== 'undefined' ? self : globalThis);
