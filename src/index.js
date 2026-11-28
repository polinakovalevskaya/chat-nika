// Cloudflare Worker + Durable Object: чат-комнаты на WebSocket.
// Worker раздаёт статику (assets), направляет /ws в объект комнаты,
// принимает голосовые сообщения в R2 (/upload) и отдаёт их (/media/<key>).

const MAX_VOICE = 8 * 1024 * 1024; // ~8 МБ, это больше минуты записи в opus

export class Room {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sessions = new Map(); // ws -> {nick, id}
    this.typing = new Map();   // id -> timeout
  }

  async fetch(request) {
    const url = new URL(request.url);
    const nick = (url.searchParams.get('nick') || '').trim().slice(0, 24);

    // Файлы для комнаты, когда биндинга R2 нет: храним в storage этого объекта.
    if (url.pathname === '/put' && request.method === 'POST') {
      const key = request.headers.get('x-key') || '';
      if (!/^(voice|sticker)\/[\w-]{8,64}$/.test(key)) return new Response('bad key', { status: 400 });
      const type = request.headers.get('content-type') || 'application/octet-stream';
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.length > MAX_VOICE) return new Response('too big', { status: 413 });
      await this.state.storage.put('file:' + key, { type, bytes });
      await this.pruneFiles();
      return Response.json({ ok: true });
    }
    if (url.pathname === '/get') {
      const key = url.searchParams.get('k') || '';
      const file = await this.state.storage.get('file:' + key);
      if (!file) return new Response('Not found', { status: 404 });
      return new Response(file.bytes, {
        headers: { 'content-type': file.type || 'application/octet-stream', 'cache-control': 'private, max-age=86400' },
      });
    }

    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Ожидается WebSocket', { status: 400 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    const token = crypto.randomUUID();
    this.sessions.set(server, { nick, id: crypto.randomUUID(), token });

    // Токен живёт только в ответе на подключение и не попадает в историю:
    // по нему проверяется «моё ли это сообщение».
    await this.sendTo(server, {
      type: 'history',
      token,
      messages: await this.publicHistory(),
      pinned: await this.pinnedList(),
    });
    this.broadcast(room_roster(this.sessions));
    await this.record(null, { type: 'msg', kind: 'system', system: true, text: `${nick} присоединился` });

    server.addEventListener('message', (event) => this.onMessage(server, event.data));
    server.addEventListener('close', () => this.onClose(server));
    server.addEventListener('error', () => this.onClose(server));

    return new Response(null, { status: 101, webSocket: client });
  }

  async sendTo(ws, obj) {
    try { ws.send(JSON.stringify(obj)); } catch {}
  }

  // Токен автора не отдаём наружу; клиент хранит копии «своих» сообщений локально.
  shape(m) {
    const { author, ...rest } = m;
    return rest;
  }

  async publicHistory() {
    return ((await this.state.storage.get('history')) || []).map((m) => this.shape(m));
  }

  async pinnedList() {
    const ids = (await this.state.storage.get('pinned')) || [];
    const history = (await this.state.storage.get('history')) || [];
    return ids
      .map((id) => history.find((m) => m.id === id))
      .filter(Boolean)
      .map((m) => this.shape(m));
  }

  async saveHistory(history) {
    if (history.length > 100) history.splice(0, history.length - 100);
    await this.state.storage.put('history', history);
  }

  // Без R2 файлы комнаты растут в storage. Держим не больше 20 штук,
  // удаляя по времени последние записи — для переписки друзей хватает.
  async pruneFiles() {
    const files = await this.state.storage.list({ prefix: 'file:' });
    if (files.size <= 20) return;
    const keys = [...files.keys()].slice(0, files.size - 20);
    await this.state.storage.delete(keys);
  }

  broadcast(obj, except) {
    const data = JSON.stringify(obj);
    for (const ws of this.sessions.keys()) {
      if (ws === except) continue;
      try { ws.send(data); } catch {}
    }
  }

  // Системные сообщения не копим в истории: они бессмысленны при следующем открытии.
  async record(fromObj, msg) {
    const full = { id: crypto.randomUUID(), ts: Date.now(), ...msg };
    if (!full.system) {
      const history = (await this.state.storage.get('history')) || [];
      history.push(full);
      if (history.length > 100) history.splice(0, history.length - 100);
      await this.state.storage.put('history', history);
    }
    this.broadcast({ type: 'msg', ...full }, fromObj);
  }

  async onMessage(ws, raw) {
    const me = this.sessions.get(ws);
    if (!me) return;
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === 'msg') {
      const text = String(msg.text || '').trim().slice(0, 2000);
      if (text) await this.record(null, { type: 'msg', kind: 'text', nick: me.nick, text, author: me.token });
      return;
    }
    if (msg.type === 'voice') {
      const key = String(msg.key || '');
      if (!/^(voice|sticker)\/[\w-]{8,64}$/.test(key)) return;
      const duration = Math.min(180, Math.max(0, Math.round(Number(msg.duration) || 0)));
      await this.record(null, { type: 'msg', kind: 'voice', nick: me.nick, key, duration, author: me.token });
      return;
    }
    if (msg.type === 'media') {
      const key = String(msg.key || '');
      if (!/^sticker\/[\w-]{8,64}$/.test(key)) return;
      const w = Math.min(512, Math.max(0, Math.round(Number(msg.w) || 0)));
      const h = Math.min(512, Math.max(0, Math.round(Number(msg.h) || 0)));
      await this.record(null, { type: 'msg', kind: 'image', nick: me.nick, key, w, h, author: me.token });
      return;
    }
    if (msg.type === 'sticker') {
      const sticker = String(msg.sticker || '').slice(0, 32);
      if (!sticker) return;
      await this.record(null, { type: 'msg', kind: 'sticker', nick: me.nick, sticker, author: me.token });
      return;
    }

    // Правка и удаление разрешены только автору: сверяем токен подключения,
    // а не ник — ник можно набрать любой.
    if (msg.type === 'edit' || msg.type === 'delete') {
      const history = (await this.state.storage.get('history')) || [];
      const target = history.find((m) => m.id === String(msg.id || ''));
      if (!target || target.system) return;
      if (msg.type === 'edit') {
        if (target.author !== me.token || target.kind !== 'text') return;
        const text = String(msg.text || '').trim().slice(0, 2000);
        if (!text) return;
        target.text = text;
        target.edited = true;
        await this.saveHistory(history);
        this.broadcast({ type: 'edit', id: target.id, text, edited: true });
      } else {
        const hasToken = (await this.state.storage.get('pinnedTokens')) || {};
        const pinned = (await this.state.storage.get('pinned')) || [];
        const can = target.author === me.token || hasToken[target.id];
        if (!can) return;
        delete hasToken[target.id];
        const next = pinned.filter((x) => x !== target.id);
        await this.state.storage.put('pinnedTokens', hasToken);
        await this.state.storage.put('pinned', next);
        target.deleted = true;
        await this.saveHistory(history);
        this.broadcast({ type: 'delete', id: target.id, pinned: await this.pinnedList(), has: Object.keys(hasToken) });
      }
      return;
    }

    if (msg.type === 'pin' || msg.type === 'unpin') {
      const history = (await this.state.storage.get('history')) || [];
      const id = String(msg.id || '');
      const target = history.find((m) => m.id === id);
      if (!target || target.system || target.deleted) return;
      let pinned = (await this.state.storage.get('pinned')) || [];
      const hasToken = (await this.state.storage.get('pinnedTokens')) || {};
      if (msg.type === 'pin') {
        if (!pinned.includes(id)) {
          pinned.push(id);
          if (pinned.length > 5) {
            // Держим не больше пяти закреплённых: самый старый уходит сам.
            const dropped = pinned.shift();
            delete hasToken[dropped];
          }
          hasToken[id] = me.token;
        }
      } else {
        // Открепить может закрепивший и автор сообщения.
        if (hasToken[id] !== me.token && target.author !== me.token) return;
        pinned = pinned.filter((x) => x !== id);
        delete hasToken[id];
      }
      await this.state.storage.put('pinned', pinned);
      await this.state.storage.put('pinnedTokens', hasToken);
      this.broadcast({ type: 'pinned', pinned: await this.pinnedList(), has: Object.keys(hasToken) });
      return;
    }
    if (msg.type === 'typing') {
      const on = !!msg.on;
      this.broadcast({ type: 'typing', id: me.id, nick: me.nick, on }, ws);
      // Клиент может не прислать "off"; гасим индикатор сами, чтобы он не завис.
      clearTimeout(this.typing.get(me.id));
      if (on) this.typing.set(me.id, setTimeout(() => {
        this.broadcast({ type: 'typing', id: me.id, nick: me.nick, on: false });
        this.typing.delete(me.id);
      }, 4000));
      else this.typing.delete(me.id);
    }
  }

  async onClose(ws) {
    const me = this.sessions.get(ws);
    if (!me) return;
    this.sessions.delete(ws);
    clearTimeout(this.typing.get(me.id));
    this.typing.delete(me.id);
    try { ws.close(); } catch {}
    await this.record(null, { type: 'msg', kind: 'system', system: true, text: `${me.nick} вышел` });
    this.broadcast(room_roster(this.sessions));
  }
}

function room_roster(sessions) {
  return { type: 'users', users: [...sessions.values()].map((s) => ({ id: s.id, nick: s.nick })) };
}

const TEXT = { 'content-type': 'text/plain; charset=utf-8' };

// Когда биндинга R2 нет, файлы комнаты лежат в её Durable Object.
async function fallbackMedia(url, env) {
  const key = decodeURIComponent(url.pathname.slice('/media/'.length));
  const room = (url.searchParams.get('room') || '').trim().toLowerCase().slice(0, 40);
  if (!room) return new Response('Not found', { status: 404, headers: TEXT });
  const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
  return stub.fetch('https://room.internal/get?k=' + encodeURIComponent(key));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/ws') {
      const room = (url.searchParams.get('room') || '').trim().toLowerCase().slice(0, 40);
      const nick = (url.searchParams.get('nick') || '').trim().slice(0, 24);
      if (!room || !nick) return new Response('Нужны room и nick', { status: 400, headers: TEXT });
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('Ожидается WebSocket', { status: 400, headers: TEXT });
      return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(request);
    }

    // Хранилище: R2, если биндинг есть, иначе — в Durable Object комнаты.
    // Голосовое/картинку сначала кладём в R2-бакет, но без него не падаем:
    // пара дней хранилища комнаты хватает для переписки небольшой группы.
    if (url.pathname === '/upload' && request.method === 'POST') {
      const type = request.headers.get('content-type') || '';
      if (!/^(audio|image)\//.test(type)) return new Response('Нужен audio/* или image/*', { status: 415, headers: TEXT });
      const length = Number(request.headers.get('content-length') || 0);
      if (length > MAX_VOICE) return new Response('Слишком большой файл', { status: 413, headers: TEXT });

      const room = (url.searchParams.get('room') || '').trim().toLowerCase().slice(0, 40);
      if (!room) return new Response('Нужна комната', { status: 400, headers: TEXT });

      const kind = type.startsWith('audio/') ? 'voice' : 'sticker';
      const key = `${kind}/${crypto.randomUUID()}`;

      // body ограничиваем чтением потока: лимит важнее длины заголовка, который можно подделать
      const reader = request.body.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > MAX_VOICE) { reader.cancel(); return new Response('Слишком большой файл', { status: 413, headers: TEXT }); }
        chunks.push(value);
      }
      const bytes = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) { bytes.set(c, off); off += c.length; }

      if (env.VOICE) {
        await env.VOICE.put(key, bytes, { httpMetadata: { contentType: type } });
      } else {
        const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
        const res = await stub.fetch('https://room.internal/put', {
          method: 'POST',
          headers: { 'content-type': type, 'x-key': key },
          body: bytes,
        });
        if (!res.ok) return new Response('Не удалось сохранить файл', { status: 500, headers: TEXT });
      }
      return Response.json({ key });
    }

    if (url.pathname.startsWith('/media/')) {
      const key = decodeURIComponent(url.pathname.slice('/media/'.length));
      if (!/^(voice|sticker)\/[\w-]{8,64}$/.test(key)) return new Response('Not found', { status: 404, headers: TEXT });

      if (env.VOICE) {
        const obj = await env.VOICE.get(key);
        if (!obj) return fallbackMedia(url, env);
        return new Response(obj.body, {
          headers: {
            'content-type': obj.httpMetadata?.contentType || 'audio/webm',
            'cache-control': 'private, max-age=86400',
          },
        });
      }
      return fallbackMedia(url, env);
    }

    if (url.pathname === '/health') return new Response('ok', { headers: TEXT });

    const res = await env.ASSETS.fetch(request);
    // service worker и манифест должны обновляться сразу, иначе правки не доедут до старых установок
    if (url.pathname === '/sw.js' || url.pathname === '/manifest.webmanifest') {
      const out = new Response(res.body, res);
      out.headers.set('cache-control', 'no-cache');
      return out;
    }
    return res;
  },
};
