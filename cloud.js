/* ==========================================================
   云端同步（Supabase）
   - 无依赖：直接用 fetch 调 Auth 和 PostgREST
   - 本地优先：断网也能写，联网后补传
   - 身份约定：本地 u1 永远是"本机主人"，u2 永远是"对方"
     同步时按 auth uid 对号，不按谁先建房
   - 合并规则：按 upd 取新的；del=true 是墓碑
   ========================================================== */
(function () {
  const LS = 'pair100.cloud';

  // 默认就是你们自己的项目；想换项目，在「我们 → 连接云端」里重新填即可
  const DEFAULT_CFG = {
    url: 'https://ppmjmdjuegraompapwby.supabase.co',
    key: 'sb_publishable_icSmKvIAlKdzUR5D9Z8FRA_p4UJC5Sx',
  };

  const Cloud = {
    cfg: null,        // { url, key }
    session: null,    // { access, refresh, uid, exp }
    space: null,      // { id, code }
    peer: null,       // { name, emoji, user_id }
    last: 0,
    err: '',
    busy: false,

    load() {
      try {
        const raw = localStorage.getItem(LS);
        if (!raw) return;
        const s = JSON.parse(raw);
        this.cfg = s.cfg || null;
        this.session = s.session || null;
        this.space = s.space || null;
        this.peer = s.peer || null;
        this.last = s.last || 0;
      } catch (e) { /* 忽略 */ }
    },
    persist() {
      try {
        localStorage.setItem(LS, JSON.stringify({
          cfg: this.cfg, session: this.session, space: this.space,
          peer: this.peer, last: this.last,
        }));
      } catch (e) { /* 忽略 */ }
    },
    configured() { return !!(this.cfg && this.cfg.url && this.cfg.key); },
    online() { return !!(this.cfg && this.session && this.space); },

    /* ---------- 底层 ---------- */
    async _fetch(path, opts) {
      const r = await fetch(this.cfg.url + path, opts || {});
      const text = await r.text();
      let body = null;
      try { body = text ? JSON.parse(text) : null; } catch (e) { body = text; }
      if (!r.ok) {
        const msg = (body && (body.msg || body.message || body.error_description)) || ('HTTP ' + r.status);
        const e = new Error(msg);
        e.status = r.status; e.code = body && (body.code || body.error_code);
        throw e;
      }
      return body;
    },
    _authHeaders() { return { apikey: this.cfg.key, 'Content-Type': 'application/json' }; },
    _headers() {
      return {
        apikey: this.cfg.key,
        Authorization: 'Bearer ' + (this.session ? this.session.access : this.cfg.key),
        'Content-Type': 'application/json',
      };
    },

    /* ---------- 登录 ---------- */
    async signIn() {
      if (this.session && this.session.exp > Date.now()) return this.session;
      if (this.session && this.session.refresh) {
        try {
          const j = await this._fetch('/auth/v1/token?grant_type=refresh_token', {
            method: 'POST', headers: this._authHeaders(),
            body: JSON.stringify({ refresh_token: this.session.refresh }),
          });
          this.session = this._pack(j); this.persist(); return this.session;
        } catch (e) { /* 刷新失败就重新匿名登录 */ }
      }
      const j = await this._fetch('/auth/v1/signup', {
        method: 'POST', headers: this._authHeaders(),
        body: JSON.stringify({ data: {}, gotrue_meta_security: {} }),
      });
      this.session = this._pack(j); this.persist(); return this.session;
    },
    _pack(j) {
      const s = j.session || j;
      const uid = (j.user && j.user.id) || (s.user && s.user.id);
      return {
        access: s.access_token, refresh: s.refresh_token, uid,
        exp: Date.now() + ((s.expires_in || 3600) * 1000) - 60000,
      };
    },

    /* ---------- 建房 / 加入 ---------- */
    async createSpace(name, emoji, since) {
      const rows = await this._fetch('/rest/v1/rpc/create_space', {
        method: 'POST', headers: this._headers(),
        body: JSON.stringify({ p_name: name, p_emoji: emoji, p_since: since }),
      });
      const row = Array.isArray(rows) ? rows[0] : rows;
      this.space = { id: row.space_id, code: row.code };
      this.persist();
      return this.space;
    },
    async joinSpace(code, name, emoji) {
      const rows = await this._fetch('/rest/v1/rpc/join_space', {
        method: 'POST', headers: this._headers(),
        body: JSON.stringify({ p_code: (code || '').trim().toUpperCase(), p_name: name, p_emoji: emoji }),
      });
      const row = Array.isArray(rows) ? rows[0] : rows;
      this.space = { id: row.space_id, code: row.code };
      this.persist();
      return this.space;
    },
    async loadMembers() {
      return (await this._fetch(
        '/rest/v1/members?select=user_id,name,emoji&space_id=eq.' + this.space.id,
        { headers: this._headers() })) || [];
    },

    /* ---------- 同步 ---------- */
    async sync(db) {
      if (!this.online()) return { ok: false, reason: 'offline' };
      if (this.busy) return { ok: false, reason: 'busy' };
      this.busy = true;
      try {
        await this.signIn();
        const members = await this.loadMembers();
        const me = members.find(m => m.user_id === this.session.uid) || null;
        const peer = members.find(m => m.user_id !== this.session.uid) || null;
        this.peer = peer ? { name: peer.name, emoji: peer.emoji, user_id: peer.user_id } : null;

        const map = { u1: this.session.uid, u2: peer ? peer.user_id : null };

        // 先拉 → 合并 → 再把合并后的状态推上去。
        // 顺序很重要：先推会把对方刚删掉的东西又推回去。
        const remote = await this._pull();
        this._merge(db, remote, map);
        await this._push(db, map);
        this._applyMembers(db, me, peer);

        this.last = Date.now(); this.err = ''; this.persist();
        return { ok: true, t: this.last };
      } catch (e) {
        this.err = e.message || String(e);
        return { ok: false, error: this.err };
      } finally {
        this.busy = false;
      }
    },

    async _push(db, map) {
      const sid = this.space.id;
      const nowIso = new Date().toISOString();
      const UPSERT = 'resolution=merge-duplicates,return=minimal';

      // 我的名字 / 头像
      try {
        await this._fetch('/rest/v1/members?space_id=eq.' + sid + '&user_id=eq.' + this.session.uid, {
          method: 'PATCH', headers: { ...this._headers(), Prefer: 'return=minimal' },
          body: JSON.stringify({ name: db.users.u1.name, emoji: db.users.u1.emoji, since: db.since }),
        });
      } catch (e) { /* 名字同步失败不影响主流程 */ }

      // 清单
      const items = (db.items || []).map(i => ({
        space_id: sid, id: i.id, n: i.n, title: i.title, descr: i.desc || '',
        sec: i.sec, dur: i.dur, cost: i.cost || '0', upd: i.upd || nowIso, del: false,
      }));
      Object.keys(db.dead.items || {}).forEach(id => {
        items.push({ space_id: sid, id, n: null, title: null, descr: null, sec: null,
          dur: null, cost: null, upd: db.dead.items[id], del: true });
      });
      if (items.length) {
        await this._fetch('/rest/v1/items?on_conflict=space_id,id', {
          method: 'POST', headers: { ...this._headers(), Prefer: UPSERT },
          body: JSON.stringify(items),
        });
      }

      // 两个勾
      const checks = [];
      Object.keys(db.checks || {}).forEach(itemId => {
        Object.keys(db.checks[itemId]).forEach(uid => {
          if (uid !== 'u1' || !map[uid]) return;
          const c = db.checks[itemId][uid];
          checks.push({ space_id: sid, item_id: itemId, user_id: map[uid],
            at: c.at || null, upd: c.upd || c.at || nowIso, del: false });
        });
      });
      Object.keys(db.dead.checks || {}).forEach(k => {
        const [itemId, uid] = k.split(':');
        if (uid !== 'u1' || !map[uid]) return;
        checks.push({ space_id: sid, item_id: itemId, user_id: map[uid], at: null,
          upd: db.dead.checks[k], del: true });
      });
      if (checks.length) {
        await this._fetch('/rest/v1/checks?on_conflict=space_id,item_id,user_id', {
          method: 'POST', headers: { ...this._headers(), Prefer: UPSERT },
          body: JSON.stringify(checks),
        });
      }

      // 我的私密笔记
      const notes = [];
      Object.keys(db.notes || {}).forEach(itemId => {
        const n = db.notes[itemId].u1;
        if (!n) return;
        notes.push({ space_id: sid, item_id: itemId, user_id: this.session.uid,
          note: n.t || '', upd: n.upd || nowIso });
      });
      if (notes.length) {
        await this._fetch('/rest/v1/notes?on_conflict=space_id,item_id,user_id', {
          method: 'POST', headers: { ...this._headers(), Prefer: UPSERT },
          body: JSON.stringify(notes),
        });
      }

      // 我的日记
      const entries = (db.entries || []).map(e => ({
        space_id: sid, id: e.id, user_id: this.session.uid, date: e.date, at: e.at,
        body: e.text || '', mood: e.mood || '', photos: e.photos || [],
        item_id: e.itemId || null, upd: e.upd || e.at || nowIso, del: false,
      }));
      Object.keys(db.dead.entries || {}).forEach(id => {
        entries.push({ space_id: sid, id, user_id: this.session.uid, date: null, at: null,
          body: '', mood: '', photos: [], item_id: null, upd: db.dead.entries[id], del: true });
      });
      if (entries.length) {
        await this._fetch('/rest/v1/entries?on_conflict=space_id,id', {
          method: 'POST', headers: { ...this._headers(), Prefer: UPSERT },
          body: JSON.stringify(entries),
        });
      }
    },

    async _pull() {
      const sid = this.space.id;
      const q = (t, sel) => this._fetch(
        '/rest/v1/' + t + '?select=' + sel + '&space_id=eq.' + sid, { headers: this._headers() });
      const [items, checks, notes, entries] = await Promise.all([
        q('items', 'id,n,title,descr,sec,dur,cost,upd,del'),
        q('checks', 'item_id,user_id,at,upd,del'),
        q('notes', 'item_id,user_id,note,upd'),
        q('entries', 'id,date,at,body,mood,photos,item_id,upd,del'),
      ]);
      return { items: items || [], checks: checks || [], notes: notes || [], entries: entries || [] };
    },

    _merge(db, remote, map) {
      const slotOf = uid => (uid === map.u1 ? 'u1' : (map.u2 && uid === map.u2 ? 'u2' : null));

      // 清单
      const byId = {};
      (db.items || []).forEach(i => (byId[i.id] = i));
      (remote.items || []).forEach(r => {
        const cur = byId[r.id];
        if (r.del) {
          if (cur && (!cur.upd || r.upd > cur.upd)) {
            db.items = db.items.filter(x => x.id !== r.id);
            delete db.checks[r.id]; delete db.notes[r.id]; delete byId[r.id];
          }
          return;
        }
        if (!cur || !cur.upd || r.upd > cur.upd) {
          const next = { id: r.id, n: r.n, title: r.title, desc: r.descr || '',
            sec: r.sec, dur: r.dur, cost: r.cost || '0', upd: r.upd };
          if (cur) Object.assign(cur, next); else { db.items.push(next); byId[r.id] = next; }
        }
      });

      // 两个勾
      (remote.checks || []).forEach(r => {
        const slot = slotOf(r.user_id);
        if (!slot) return;
        db.checks[r.item_id] = db.checks[r.item_id] || {};
        const cur = db.checks[r.item_id][slot];
        const cu = cur && cur.upd;
        if (r.del) {
          if (cur && (!cu || r.upd > cu)) delete db.checks[r.item_id][slot];
        } else if (!cur || !cu || r.upd > cu) {
          db.checks[r.item_id][slot] = { at: r.at, upd: r.upd };
        }
        if (!Object.keys(db.checks[r.item_id]).length) delete db.checks[r.item_id];
      });

      // 私密笔记（服务端只会返回我自己的）
      (remote.notes || []).forEach(r => {
        if (slotOf(r.user_id) !== 'u1') return;
        db.notes[r.item_id] = db.notes[r.item_id] || {};
        const cur = db.notes[r.item_id].u1;
        if (!cur || !cur.upd || r.upd > cur.upd) db.notes[r.item_id].u1 = { t: r.note, upd: r.upd };
      });

      // 日记（服务端只会返回我自己的）
      const byE = {};
      (db.entries || []).forEach(e => (byE[e.id] = e));
      (remote.entries || []).forEach(r => {
        if (slotOf(r.user_id) !== 'u1') return;
        const cur = byE[r.id];
        if (r.del) {
          if (cur && (!cur.upd || r.upd > cur.upd)) {
            db.entries = db.entries.filter(x => x.id !== r.id); delete byE[r.id];
          }
          return;
        }
        if (!cur || !cur.upd || r.upd > cur.upd) {
          const e = { id: r.id, authorId: 'u1', date: r.date, at: r.at, text: r.body || '',
            mood: r.mood || '', photos: r.photos || [], itemId: r.item_id || '', upd: r.upd };
          if (cur) Object.assign(cur, e); else { db.entries.push(e); byE[r.id] = e; }
        }
      });
    },

    _applyMembers(db, me, peer) {
      if (me) {
        db.users.u1.name = me.name || db.users.u1.name;
        db.users.u1.emoji = me.emoji || db.users.u1.emoji;
      }
      if (peer) {
        db.users.u2.name = peer.name || db.users.u2.name;
        db.users.u2.emoji = peer.emoji || db.users.u2.emoji;
      }
    },
  };

  Cloud.load();
  if (!Cloud.cfg && DEFAULT_CFG.url) Cloud.cfg = DEFAULT_CFG;
  window.Cloud = Cloud;
})();
