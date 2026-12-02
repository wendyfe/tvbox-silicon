const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const bigInt = require('big-integer');
const { Api, TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const setupPage = require('./setup.html');

const spider = '/spider/telegram/3';
const setupVideo = { vod_id: 'setup', vod_name: 'Telegram 源设置' };

function problem(status, message) {
  return Object.assign(new Error(message), { status });
}

async function jsonBody(request) {
  let size = 0;
  const parts = [];
  for await (const part of request) {
    size += part.length;
    if (size > 8192) throw problem(413, '请求太长。');
    parts.push(part);
  }
  if (!size) return {};
  try {
    const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw problem(400, '请求格式无效。');
  }
}

function byteRange(header, size) {
  if (header === undefined) return { start: 0, end: size - 1, partial: false };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end) return null;
  return { start, end, partial: true };
}

function videoOf(message) {
  const doc = message?.document;
  if (!doc) return undefined;
  const name = doc.attributes.find(item => item instanceof Api.DocumentAttributeFilename)?.fileName || '';
  const video = doc.mimeType?.startsWith('video/') ||
    doc.attributes.some(item => item instanceof Api.DocumentAttributeVideo) ||
    /\.(mp4|mkv|mov|webm|m4v|avi)$/i.test(name);
  return video ? { doc, name } : undefined;
}

function describeVideo(message, name) {
  const caption = message.message || '';
  const title = caption.split('\n').find(line => line.trim())?.trim() || name || `Telegram ${message.id}`;
  return { vod_id: String(message.id), vod_name: title.slice(0, 160), vod_content: caption };
}

function credentials(body) {
  const id = Number(body.id);
  const hash = String(body.hash ?? '').trim();
  const phone = String(body.phone ?? '').trim().replace(/[ -]/g, '');
  const channel = String(body.channel ?? '').trim().replace(/^@|^https?:\/\/t\.me\/(?:s\/)?/i, '').replace(/\/$/, '');
  if (!Number.isInteger(id) || id < 1 || id > 2147483647 || !/^[a-f0-9]{32}$/i.test(hash)) {
    throw problem(400, '请输入有效的 API ID 和 API Hash。');
  }
  if (!/^\+[1-9]\d{6,14}$/.test(phone) || !/^[a-z][a-z0-9_]{3,31}$/i.test(channel)) {
    throw problem(400, '请输入带国家区号的手机号和公开频道用户名。');
  }
  return { id, hash, phone, channel };
}

function createTelegram(config) {
  const client = new TelegramClient(new StringSession(config.session || ''), config.id, config.hash, {
    connectionRetries: 2, requestRetries: 1, floodSleepThreshold: 0,
  });
  client.setLogLevel('none');
  return client;
}

async function publicChannel(client, username) {
  const channel = await client.getEntity(username);
  if (!(channel instanceof Api.Channel) ||
      (!channel.username && !channel.usernames?.some(item => item.active))) {
    throw problem(400, '只能读取公开频道或公开超级群组。');
  }
  return channel;
}

function errorMessage(error) {
  if (error.status) return error.message;
  const code = error.errorMessage;
  if (typeof code === 'string' && /^(?:FLOOD_WAIT|PHONE_NUMBER_FLOOD)/.test(code)) {
    return Number.isFinite(error.seconds) ? `Telegram 要求等待 ${error.seconds} 秒再试。` : 'Telegram 限制了请求频率，请稍后再试。';
  }
  const translations = {
    API_ID_INVALID: 'Telegram 拒绝了 API ID 或 API Hash。',
    API_ID_PUBLISHED_FLOOD: 'Telegram 限制了此 API ID。',
    PHONE_NUMBER_BANNED: 'Telegram 已限制此手机号登录。',
    PHONE_CODE_INVALID: '验证码不正确。',
    PHONE_CODE_EXPIRED: '验证码已过期，请重新登录。',
    PASSWORD_HASH_INVALID: '两步验证密码不正确。',
    SESSION_REVOKED: 'Telegram 已撤销此会话。',
    AUTH_KEY_UNREGISTERED: 'Telegram 会话已失效。',
  };
  return translations[code] || 'Telegram 请求失败，请检查网络或登录状态。';
}

async function start() {
  const profile = process.env.NODE_PATH;
  if (!profile || !path.isAbsolute(profile)) throw new Error('CatPaw profile is missing');
  const file = path.join(profile, 'telegram-session.json');
  const token = randomBytes(24).toString('hex');
  const settings = `/website/${token}`;
  let current, restoring, login;
  let stage = 'idle';
  let message;
  let server;
  const origin = () => `http://127.0.0.1:${server.address().port}`;
  const state = () => ({ stage, message });

  function awaitTelegram(job) {
    clearTimeout(job.networkTimer);
    job.networkTimer = setTimeout(() => {
      if (login !== job || job.cancelled) return;
      job.cancelled = true;
      stage = 'failed';
      message = '连接 Telegram 超时。请确认这台 iPhone 能访问 Telegram，然后再试。';
      void job.client.disconnect().catch(() => {});
    }, 30_000);
  }

  function prompt(job, step) {
    if (job.cancelled) throw problem(400, '登录已取消。');
    clearTimeout(job.networkTimer);
    stage = step;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(problem(408, '登录输入超时，请重新登录。')), 180_000);
      job.answer = value => { clearTimeout(timer); job.answer = undefined; resolve(value); };
      job.reject = () => { clearTimeout(timer); reject(problem(400, '登录已取消。')); };
    });
  }

  async function restore() {
    let config;
    try { config = JSON.parse(await fs.readFile(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    const client = createTelegram(config);
    try {
      await client.connect();
      if (!await client.checkAuthorization()) throw problem(401, 'Telegram 会话已失效，请清除配置后重新登录。');
      const channel = await publicChannel(client, config.channel);
      current = { client, channel };
      stage = 'ready';
    } finally {
      if (current?.client !== client) await client.disconnect().catch(() => {});
    }
  }

  function beginRestore() {
    if (!restoring) restoring = restore().catch(error => {
      stage = 'failed';
      message = errorMessage(error);
    });
    return restoring;
  }

  async function signIn(job, config) {
    const { client } = job;
    try {
      awaitTelegram(job);
      await client.start({
        phoneNumber: config.phone,
        phoneCode: () => prompt(job, 'code'),
        password: () => prompt(job, 'password'),
        onError: error => { throw error; },
      });
      if (job.cancelled) return;
      const channel = await publicChannel(client, config.channel);
      if (job.cancelled) return;
      const temp = `${file}.${job.id}`;
      try {
        await fs.writeFile(temp, JSON.stringify({
          id: config.id, hash: config.hash, channel: config.channel, session: client.session.save(),
        }), { mode: 0o600, flag: 'wx' });
        if (job.cancelled) return;
        await fs.rename(temp, file);
      } finally {
        await fs.rm(temp, { force: true });
      }
      if (job.cancelled) {
        await fs.rm(file, { force: true });
        return;
      }
      current = { client, channel };
      stage = 'ready';
    } catch (error) {
      if (!job.cancelled) { stage = 'failed'; message = errorMessage(error); }
    } finally {
      clearTimeout(job.networkTimer);
      if (current?.client !== client) await client.disconnect().catch(() => {});
      if (login === job) login = undefined;
    }
  }

  async function configure(action, body) {
    await beginRestore();
    if (action === 'status') return state();
    if (action === 'start') {
      if (login || current) throw problem(409, '请先完成或取消当前登录。');
      const config = credentials(body);
      const job = { id: randomBytes(12).toString('hex'), client: createTelegram(config), cancelled: false };
      login = job;
      stage = 'connecting';
      message = undefined;
      void signIn(job, config);
    } else if (action === 'answer') {
      const value = String(body.value ?? '');
      if (!value.trim() || value.length > 256 || !login?.answer) throw problem(400, '当前没有等待输入的登录步骤。');
      stage = 'connecting';
      awaitTelegram(login);
      login.answer(value);
    } else if (action === 'cancel' && login) {
      login.cancelled = true;
      clearTimeout(login.networkTimer);
      login.reject?.();
      await login.client.disconnect().catch(() => {});
      stage = 'idle';
    } else if (action === 'logout' && !login && (current || stage === 'failed')) {
      const client = current?.client;
      if (client) await client.invoke(new Api.auth.LogOut());
      await fs.rm(file, { force: true });
      current = undefined;
      stage = 'idle';
      message = undefined;
      if (client) await client.disconnect().catch(() => {});
    } else {
      throw problem(400, '此操作当前不可用。');
    }
    return state();
  }

  async function readMessage(id) {
    if (!current || !/^[1-9]\d{0,9}$/.test(id) || Number(id) > 2147483647) return;
    const { client, channel } = current;
    const [result] = await client.getMessages(channel, { ids: [Number(id)] });
    const video = videoOf(result);
    return video ? { client, message: result, ...video } : undefined;
  }

  async function catalog(action, body) {
    if (action === 'init') return {};
    if (action === 'home') return {
      class: [{ type_id: 'latest', type_name: '最新' }],
      list: [setupVideo],
    };
    if (action === 'detail' && String(body.id) === 'setup') return {
      list: [{ ...setupVideo, vod_content: `打开配置中心设置登录。 ${origin()}${settings}` }],
    };
    await beginRestore();
    if (!current) return { list: action === 'search' ? [] : [setupVideo] };
    if (action === 'detail' || action === 'play') {
      const id = String(body.id ?? '');
      const video = await readMessage(id);
      if (!video) return { list: [] };
      if (action === 'play') return {
        parse: 0, url: `${origin()}${spider}/proxy/${token}/${id}/video.mp4`,
      };
      return { list: [{
        ...describeVideo(video.message, video.name), vod_play_from: 'Telegram',
        vod_play_url: `播放$${id}`,
      }] };
    }
    if (action !== 'category' && action !== 'search') throw problem(404, '接口不存在。');
    const page = Number(body.page || 1);
    if (page !== 1) return { list: [], pagecount: 1 };
    const query = action === 'search' ? String(body.wd || '').trim().slice(0, 100) : '';
    const list = [];
    for await (const item of current.client.iterMessages(current.channel, { limit: 100, ...(query && { search: query }) })) {
      const video = videoOf(item);
      if (video) list.push(describeVideo(item, video.name));
      if (list.length >= 24) break;
    }
    return { list, pagecount: 1 };
  }

  async function media(request, response, id) {
    await beginRestore();
    const video = await readMessage(id);
    if (!video) throw problem(404, '视频不存在。');
    const size = Number(video.doc.size);
    if (!Number.isSafeInteger(size) || size < 1) throw problem(502, 'Telegram 未返回文件大小。');
    const range = byteRange(request.headers.range, size);
    if (!range) {
      response.writeHead(416, { 'Content-Range': `bytes */${size}` });
      response.end();
      return;
    }
    const { start, end, partial } = range;
    const headers = {
      'Content-Type': video.doc.mimeType || 'application/octet-stream',
      'Content-Length': end - start + 1,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    };
    if (partial) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    if (request.method === 'HEAD') {
      response.writeHead(partial ? 206 : 200, headers).end();
      return;
    }
    const abort = new AbortController();
    response.once('close', () => abort.abort());
    const blockSize = 512 * 1024;
    const offset = Math.floor(start / blockSize) * blockSize;
    const blocks = video.client.iterDownload({
      file: video.message.media, offset: bigInt(offset), requestSize: blockSize,
      dcId: video.doc.dcId, limit: Math.ceil((end - offset + 1) / blockSize),
    });
    let skip = start - offset;
    let remaining = end - start + 1;
    for await (const block of blocks) {
      if (abort.signal.aborted) return;
      const bytes = block.subarray(skip, Math.min(block.length, skip + remaining));
      skip = 0;
      if (!bytes.length) continue;
      if (!response.headersSent) response.writeHead(partial ? 206 : 200, headers);
      if (!response.write(bytes)) await once(response, 'drain', { signal: abort.signal });
      remaining -= bytes.length;
      if (remaining === 0) break;
    }
    if (remaining !== 0) throw problem(502, 'Telegram 视频数据提前结束。');
    response.end();
  }

  async function handle(request, response) {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    const json = value => {
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify(value));
    };
    if (request.method === 'GET' && pathname === '/config') return json({
      video: { sites: [{ key: 'telegram', name: 'Telegram', type: 3, api: spider, searchable: 1, quickSearch: 1 }] },
    });
    if (request.method === 'GET' && pathname === settings) {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
        'Referrer-Policy': 'no-referrer',
      });
      return response.end(setupPage);
    }
    if (request.method === 'POST' && pathname.startsWith(settings + '/')) {
      if (!request.headers['content-type']?.startsWith('application/json')) throw problem(415, '需要 JSON 请求。');
      return json(await configure(pathname.slice(settings.length + 1), await jsonBody(request)));
    }
    if (request.method === 'POST' && pathname.startsWith(spider + '/')) {
      return json(await catalog(pathname.slice(spider.length + 1), await jsonBody(request)));
    }
    const mediaPrefix = `${spider}/proxy/${token}/`;
    if (['GET', 'HEAD'].includes(request.method) && pathname.startsWith(mediaPrefix)) {
      const [id, name, extra] = pathname.slice(mediaPrefix.length).split('/');
      if (name === 'video.mp4' && !extra) return media(request, response, id);
    }
    throw problem(404, '接口不存在。');
  }

  const factory = globalThis.catServerFactory || http.createServer;
  server = factory((request, response) => {
    void handle(request, response).catch(error => {
      if (response.destroyed) return;
      if (response.headersSent) return response.destroy();
      response.writeHead(error.status || 502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ message: errorMessage(error) }));
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server;
}

module.exports = { start, byteRange };
