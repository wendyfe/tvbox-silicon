const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const bigInt = require('big-integer');
const QRCode = require('qrcode');
const { Api, TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const setupPage = require('./setup.html');

const spider = '/spider/telegram/3';
const setupVideo = { vod_id: 'setup', vod_name: 'Telegram 源设置' };
const videoPageSize = 24;
const searchBatchLimit = 5;
const tagSearchBatchLimit = 3;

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

function videoTitle(caption, fallback) {
  for (const line of (caption ?? '').split('\n')) {
    const title = line.replace(/https?:\/\/[^\s]+/gi, '').trim()
      .replace(/^#+\s*(?=[\p{L}\p{N}])/u, '')
      .replace(/第[ \t]*(\d{1,5})[ \t]*([集话話期])/g, '第 $1 $2')
      .replace(/[ \t]+/g, ' ').trim();
    if (title && /[\p{L}\p{N}]/u.test(title)) return title;
  }
  return fallback;
}

function containsMatchingTag(caption, fragment) {
  const tags = (caption ?? '').normalize('NFKC').toLowerCase().match(/#[\p{L}\p{M}\p{N}_]+/gu) ?? [];
  return tags.some(tag => tag.includes(fragment, 1));
}

function describeVideo(message, name, id) {
  const caption = message.message || '';
  const title = videoTitle(caption, name || `Telegram ${message.id}`);
  return { vod_id: id, vod_name: title.slice(0, 160), vod_content: caption };
}

function credentials(body) {
  const id = Number(body.id);
  const hash = String(body.hash ?? '').trim();
  if (!Number.isInteger(id) || id < 1 || id > 2147483647) throw problem(400, '请输入有效的 API ID。');
  if (!/^[a-f0-9]{32}$/i.test(hash)) throw problem(400, 'API Hash 应为 32 位十六进制字符。');
  return { id, hash };
}

function phoneNumber(value) {
  const phone = '+' + String(value ?? '').normalize('NFKC').replace(/[\s-]/g, '').replace(/^\+/, '');
  if (!/^\+[1-9]\d{6,14}$/.test(phone)) throw problem(400, '请输入国家区号和手机号，例如 8613800138000。');
  return phone;
}

function channelFromLink(value) {
  const match = /^https?:\/\/t\.me\/(?:s\/)?([a-z][a-z0-9_]{3,31})\/?(?:[?#][^\s]*)?$/i.exec(String(value ?? '').trim());
  if (!match) throw problem(400, '请输入公开频道的完整链接，例如 https://t.me/example_channel。');
  return match[1].toLowerCase();
}

function savedChannels(config) {
  return config.channels ?? (config.channel ? [config.channel] : []);
}

function channelLabel(config, name) {
  const label = [config.aliases?.[name], config.titles?.[name]].find(value => typeof value === 'string' && value) || name;
  const characters = Array.from(label);
  return characters.length > 12 ? characters.slice(0, 11).join('') + '…' : label;
}

function videoThumb(doc) {
  const sizes = doc.thumbs ?? [];
  return sizes.findLast(size => size instanceof Api.PhotoCachedSize && size.bytes.length <= 256 * 1024)
    ?? sizes.findLast(size => size instanceof Api.PhotoSize && size.size > 0 && size.size <= 256 * 1024)
    ?? sizes.find(size => size instanceof Api.PhotoStrippedSize);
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
  const credentialsFile = path.join(profile, 'telegram-api.json');
  const pendingFile = path.join(profile, 'telegram-verification-pending');
  const cacheDir = path.join(profile, 'telegram-catalog-cache');
  const token = randomBytes(24).toString('hex');
  const settings = `/website/${token}`;
  let current, restoring, login, savingChannel, apiCredentials, savingCredentials;
  let restoreRetryAt = Infinity;
  let stage = 'idle';
  let message;
  let server;
  const thumbnails = new Map();
  const channelPages = new Map();
  const refreshing = new Map();
  let cacheGeneration = 0;
  let lastTrim = 0;
  const origin = () => `http://127.0.0.1:${server.address().port}`;
  const state = () => ({
    stage, message,
    channel: current?.config.channel ? `https://t.me/${current.config.channel}` : undefined,
    channels: current ? savedChannels(current.config) : [],
    aliases: current?.config.aliases,
    titles: current?.config.titles,
    account: current?.account,
    phone: login?.phone,
    hasCredentials: Boolean(current || apiCredentials),
    apiId: current?.config.id ?? apiCredentials?.id,
    qr: stage === 'qr' && login?.qr?.expires > Date.now() ? login.qr : undefined,
    canCancel: Boolean(login && !login.finishing && !login.cancelled),
  });

  async function writeCache(filename, data, generation) {
    const target = path.join(cacheDir, filename);
    const temp = target + '.' + randomBytes(8).toString('hex');
    try {
      if (generation !== cacheGeneration) return;
      await fs.mkdir(cacheDir, { recursive: true });
      await fs.writeFile(temp, data, { mode: 0o600 });
      if (generation === cacheGeneration) {
        await fs.rename(temp, target);
        return true;
      }
    } catch {
      // Cache failures must not prevent browsing.
    } finally {
      await fs.rm(temp, { force: true }).catch(() => {});
    }
  }

  function describe(video, id) {
    const result = describeVideo(video.message, video.name, id);
    if (videoThumb(video.doc)) result.vod_pic = `${origin()}/poster/${token}/${id}.jpg`;
    return result;
  }

  async function channelEntity(account, name) {
    if (!savedChannels(account.config).includes(name)) return;
    if (name === account.config.channel && account.channel) return account.channel;
    return publicChannel(account.client, name);
  }

  async function saveConfig(config, destination = file) {
    const temp = `${destination}.${randomBytes(12).toString('hex')}`;
    try {
      await fs.writeFile(temp, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
      await fs.rename(temp, destination);
    } finally {
      await fs.rm(temp, { force: true });
    }
  }

  async function storedConfig() {
    if (current) return current.config;
    return fs.readFile(file, 'utf8').then(JSON.parse).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }

  async function accountInfo(client) {
    const user = await client.getMe().catch(() => undefined);
    if (!user) return;
    return {
      name: [user.firstName, user.lastName].filter(Boolean).join(' '),
      handle: user.username ? `@${user.username}` : user.id ? `ID ${user.id}` : '',
    };
  }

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

  async function prompt(job, step) {
    if (job.cancelled) throw problem(400, '登录已取消。');
    await fs.writeFile(pendingFile, '', { mode: 0o600 });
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
    apiCredentials = await fs.readFile(credentialsFile, 'utf8').then(JSON.parse).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    let config;
    try { config = JSON.parse(await fs.readFile(file, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const pending = await fs.stat(pendingFile).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (pending) stage = 'interrupted';
      return;
    }
    const client = createTelegram(config);
    try {
      await client.connect();
      if (!await client.checkAuthorization()) throw problem(401, 'Telegram 会话已失效，请清除配置后重新登录。');
      const account = await accountInfo(client);
      let channel;
      message = undefined;
      if (config.channel) {
        try { channel = await publicChannel(client, config.channel); }
        catch { message = '暂时无法读取已保存的频道。可以重新保存链接或选择其他频道。'; }
      }
      current = { client, channel, config, account };
      stage = 'ready';
    } finally {
      if (current?.client !== client) await client.disconnect().catch(() => {});
    }
  }

  function beginRestore() {
    if (current || login) return Promise.resolve();
    if (!restoring || Date.now() >= restoreRetryAt) {
      restoreRetryAt = Infinity;
      restoring = restore().catch(error => {
        stage = 'failed';
        message = errorMessage(error);
        if (error.status !== 401) restoreRetryAt = Date.now() + 30_000;
      });
    }
    return restoring;
  }

  async function signIn(job, config) {
    const { client } = job;
    try {
      awaitTelegram(job);
      const auth = {
        password: () => prompt(job, 'password'),
        onError: error => { throw error; },
      };
      if (job.method === 'qr') {
        await fs.writeFile(pendingFile, '', { mode: 0o600 });
        if (job.cancelled) return;
        await client.connect();
        if (job.cancelled) return;
        const authorized = client.signInUserWithQrCode({ apiId: config.id, apiHash: config.hash }, {
          ...auth, password: () => {
            job.qrAccepted = true;
            clearTimeout(job.qrTimer);
            return auth.password();
          },
          qrCode: async ({ token, expires }) => {
            if (job.cancelled) throw problem(400, '登录已取消。');
            const image = await QRCode.toDataURL(`tg://login?token=${token.toString('base64url')}`, { width: 256, margin: 4 });
            if (job.cancelled) throw problem(400, '登录已取消。');
            if (job.qrAccepted || job.finishing) return;
            clearTimeout(job.networkTimer);
            job.qr = { image, expires: expires * 1000 };
            stage = 'qr';
          },
        });
        await Promise.race([authorized, new Promise((_, reject) => {
          job.stopQR = () => reject(problem(400, '扫码已取消。'));
          job.qrTimer = setTimeout(() => reject(problem(408, '扫码等待超时，请重新生成二维码。')), 180_000);
        })]);
      } else {
        await client.start({
          ...auth, phoneNumber: job.number, phoneCode: () => prompt(job, 'code'),
          firstAndLastNames: () => { throw problem(400, '请先在 Telegram 官方客户端注册。'); },
        });
      }
      if (job.cancelled) return;
      clearTimeout(job.networkTimer);
      job.finishing = true;
      const saved = { id: config.id, hash: config.hash, session: client.session.save() };
      await saveConfig(saved);
      current = { client, config: saved };
      stage = 'ready';
      current.account = await accountInfo(client);
    } catch (error) {
      if (!job.cancelled) { stage = 'failed'; message = errorMessage(error); }
    } finally {
      job.cancelled = true;
      job.reject?.();
      clearTimeout(job.networkTimer);
      clearTimeout(job.qrTimer);
      if (current?.client !== client) await client.disconnect().catch(() => {});
      await fs.rm(pendingFile, { force: true }).catch(() => {});
      if (login === job) login = undefined;
    }
  }

  async function configure(action, body) {
    await beginRestore();
    if (action === 'status') return state();
    if (action === 'save-api') {
      if (login || current || savingCredentials) throw problem(409, '当前不能修改 API 凭据。');
      const config = credentials(body);
      savingCredentials = true;
      try {
        await saveConfig(config, credentialsFile);
        apiCredentials = config;
        stage = 'idle';
        message = undefined;
        return state();
      } finally { savingCredentials = false; }
    }
    if (action === 'refresh-channel' && current) {
      const name = channelFromLink(body.url);
      if (!savedChannels(current.config).includes(name)) throw problem(400, '频道未添加。');
      const snapshot = await refreshFirstPage(name);
      if (!snapshot.cached) throw problem(503, '已连接 Telegram，但保存列表失败，请重试。');
      return { ...state(), checkedAt: snapshot.updated };
    }
    if (action === 'reset' && !login && ['idle', 'interrupted'].includes(stage)) {
      await fs.rm(pendingFile, { force: true });
      stage = 'idle';
      return state();
    }
    if (action === 'start') {
      if (login || current || savingCredentials) throw problem(409, '请先完成或取消当前登录。');
      if (!apiCredentials) throw problem(400, '请先保存 Telegram API 凭据。');
      const config = apiCredentials;
      const method = body.method === 'qr' ? 'qr' : 'phone';
      const number = method === 'phone' ? phoneNumber(body.phone) : undefined;
      const job = {
        client: createTelegram(config), cancelled: false, method, number,
        phone: number ? `${number.slice(0, 3)}••••${number.slice(-4)}` : undefined,
      };
      login = job;
      stage = 'connecting';
      message = undefined;
      void signIn(job, config);
    } else if (action === 'answer') {
      const value = String(body.value ?? '');
      if (!value.trim() || value.length > 256 || !login?.answer || login.cancelled) throw problem(400, '当前没有等待输入的登录步骤。');
      stage = 'connecting';
      awaitTelegram(login);
      login.answer(value);
    } else if (['channel', 'rename-channel', 'remove-channel'].includes(action) && current) {
      if (savingChannel) throw problem(409, '正在保存频道，请稍候。');
      const username = channelFromLink(body.url);
      const { client, config } = current;
      const channels = savedChannels(config);
      const alias = String(body.alias ?? '').trim().replace(/\s+/g, ' ');
      if (Array.from(alias).length > 12) throw problem(400, '短名最多 12 个字符。');
      savingChannel = true;
      try {
        let next = channels;
        let primary = config.channel;
        let entity = current.channel;
        const aliases = { ...config.aliases };
        const titles = { ...config.titles };
        if (action === 'channel') {
          if (channels.includes(username)) throw problem(409, '这个频道已添加。');
          if (channels.length >= 20) throw problem(400, '最多可保存 20 个频道。');
          const added = await publicChannel(client, username);
          titles[username] = added.title;
          next = [...channels, username];
          if (!primary) { primary = username; entity = added; }
        } else {
          if (!channels.includes(username)) throw problem(404, '频道未添加。');
          if (action === 'remove-channel') {
            next = channels.filter(name => name !== username);
            delete titles[username];
            if (username === primary) { primary = next[0]; entity = undefined; }
          }
        }
        if (alias && action !== 'remove-channel') aliases[username] = alias;
        else delete aliases[username];
        const saved = { ...config, channels: next, channel: primary, aliases, titles, legacyChannel: config.legacyChannel ?? config.channel ?? '' };
        await saveConfig(saved);
        Object.assign(current, { config: saved, channel: entity });
        if (action === 'remove-channel') {
          cacheGeneration++;
          thumbnails.clear();
          channelPages.delete(username);
          await fs.rm(path.join(cacheDir, `page-${username}.json`), { force: true }).catch(() => {});
        }
        message = undefined;
      } finally {
        savingChannel = false;
      }
    } else if (action === 'cancel' && login && !login.finishing) {
      login.cancelled = true;
      clearTimeout(login.networkTimer);
      login.reject?.();
      login.stopQR?.();
      await login.client.disconnect().catch(() => {});
      stage = 'idle';
      message = undefined;
    } else if (action === 'logout' && !login && !savingChannel && (current || stage === 'failed')) {
      const client = current?.client;
      if (client) await client.invoke(new Api.auth.LogOut());
      await fs.rm(file, { force: true });
      await fs.rm(credentialsFile, { force: true });
      apiCredentials = undefined;
      current = undefined;
      cacheGeneration++;
      thumbnails.clear();
      channelPages.clear();
      await fs.rm(cacheDir, { recursive: true, force: true }).catch(() => {});
      stage = 'idle';
      message = undefined;
      if (client) await client.disconnect().catch(() => {});
    } else {
      throw problem(400, '此操作当前不可用。');
    }
    return state();
  }

  async function readMessage(id) {
    if (!current) return;
    const account = current;
    const { client, config } = account;
    const match = /^(?:([a-z][a-z0-9_]*)~)?([1-9]\d{0,9})$/i.exec(id);
    if (!match || Number(match[2]) > 2147483647) return;
    const channel = await channelEntity(account, match[1] ?? config.legacyChannel ?? config.channel);
    if (!channel) return;
    const [result] = await client.getMessages(channel, { ids: [Number(match[2])] });
    const video = videoOf(result);
    return video ? { client, message: result, ...video } : undefined;
  }

  async function channelVideos(account, name, { query = '', offsetId = 0, paginate = false, tag = '', excluding } = {}) {
    const channel = await channelEntity(account, name);
    if (!channel) return { items: [] };
    const legacy = (account.config.legacyChannel ?? account.config.channel) === name;
    const items = [];
    let before = offsetId;
    let batches = 0;
    do {
      batches++;
      const start = before;
      const options = { limit: 100, offsetId: start, ...(query && { search: query }) };
      for await (const message of account.client.iterMessages(channel, options)) {
        if (!message?.id || (before && message.id >= before)) continue;
        const video = videoOf(message);
        const id = legacy ? String(message.id) : `${name}~${message.id}`;
        const matches = video && (!tag || (!excluding?.has(id) && containsMatchingTag(message.message, tag)));
        // Keep the first video of the next page outside this page's exclusive offset.
        if (matches && items.length === videoPageSize) return { title: channel.title, items, nextOffset: before };
        before = message.id;
        if (!matches) continue;
        items.push({ date: Number(message.date) || 0, video: describe({ ...video, message }, id) });
        if (!paginate && items.length === videoPageSize) break;
      }
      if (before === start || (!paginate && items.length >= videoPageSize)) break;
    } while (paginate || (query && batches < searchBatchLimit) || (tag && batches < tagSearchBatchLimit));
    return { title: channel.title, items };
  }

  async function channelPage(account, name, page) {
    if (!savedChannels(account.config).includes(name)) return { list: [], pagecount: 1 };
    let pages = channelPages.get(name);
    if (!pages || (page === 1 && !pages.get(1)?.pending)) {
      pages = new Map();
      channelPages.set(name, pages);
    }
    for (let number = 1; number <= page; number++) {
      let entry = pages.get(number);
      if (!entry) {
        const offsetId = number === 1 ? 0 : pages.get(number - 1)?.nextOffset;
        if (offsetId === undefined) return { list: [], pagecount: number - 1 };
        entry = {};
        pages.set(number, entry);
        const record = entry;
        record.pending = channelVideos(account, name, { offsetId, paginate: true }).then(result => {
          record.nextOffset = result.nextOffset;
          record.list = result.items.map(item => item.video);
        }).catch(error => {
          pages.delete(number);
          throw error;
        }).finally(() => { record.pending = undefined; });
      }
      await entry.pending;
      if (number === page) return { list: entry.list, pagecount: entry.nextOffset === undefined ? page : page + 1 };
      if (entry.nextOffset === undefined) return { list: [], pagecount: number };
    }
  }

  function refreshFirstPage(name) {
    if (refreshing.has(name)) return refreshing.get(name);
    const generation = cacheGeneration;
    const pending = (async () => {
      await beginRestore();
      if (!current || !savedChannels(current.config).includes(name)) throw problem(401, '请在配置中心检查 Telegram 登录。');
      const { items, nextOffset } = await channelVideos(current, name, { paginate: true });
      const list = items.map(({ video: { vod_pic, ...video } }) => ({ ...video, poster: Boolean(vod_pic) }));
      const snapshot = { list, nextOffset, updated: Date.now() };
      const cached = await writeCache(`page-${name}.json`, JSON.stringify(snapshot), generation);
      return { ...snapshot, cached };
    })().finally(() => {
      if (refreshing.get(name) === pending) refreshing.delete(name);
    });
    refreshing.set(name, pending);
    return pending;
  }

  async function firstPage(name) {
    const config = await storedConfig();
    if (!config || !savedChannels(config).includes(name)) return { list: [], pagecount: 1 };
    let snapshot = await fs.readFile(path.join(cacheDir, `page-${name}.json`), 'utf8')
      .then(JSON.parse).catch(() => undefined);
    if (!Array.isArray(snapshot?.list)) snapshot = await refreshFirstPage(name);
    else if (Date.now() - snapshot.updated >= 60_000) {
      const fallback = snapshot;
      let timer;
      try {
        snapshot = await Promise.race([
          refreshFirstPage(name),
          new Promise(resolve => { timer = setTimeout(() => resolve(fallback), 8_000); }),
        ]);
      } catch {
        snapshot = fallback;
      } finally {
        clearTimeout(timer);
      }
    }
    const list = snapshot.list.map(({ poster, ...video }) => {
      video.vod_name = videoTitle(video.vod_content, video.vod_name).slice(0, 160);
      if (poster) video.vod_pic = `${origin()}/poster/${token}/${video.vod_id}.jpg`;
      return video;
    });
    channelPages.set(name, new Map([[1, { list, nextOffset: snapshot.nextOffset }]]));
    return { list, pagecount: snapshot.nextOffset === undefined ? 1 : 2 };
  }

  async function catalog(action, body, siteChannel) {
    if (action === 'init') return {};
    if (action === 'home') return siteChannel
      ? { class: [{ type_id: 'videos', type_name: '视频' }], list: [] }
      : { class: [], list: [setupVideo] };
    if (action === 'category' && body.id === 'settings') {
      return { list: Number(body.page || 1) === 1 ? [setupVideo] : [], pagecount: 1 };
    }
    if (action === 'detail' && String(body.id) === 'setup') return {
      list: [{ ...setupVideo, vod_content: `打开配置中心设置登录。 ${origin()}${settings}` }],
    };
    const page = Number(body.page || 1);
    if (action === 'category' && siteChannel && page === 1) return firstPage(siteChannel);
    await beginRestore();
    if (!current?.config.channel) return { list: action === 'search' ? [] : [setupVideo] };
    if (action === 'detail' || action === 'play') {
      const id = String(body.id ?? '');
      const video = await readMessage(id);
      if (!video) return { list: [] };
      if (action === 'play') return {
        parse: 0, url: `${origin()}${spider}/proxy/${token}/${id}/video.mp4`,
      };
      return { list: [{
        ...describe(video, id), vod_play_from: 'Telegram',
        vod_play_url: `播放$${id}`,
      }] };
    }
    if (action !== 'category' && action !== 'search') throw problem(404, '接口不存在。');
    if (!Number.isSafeInteger(page) || page < 1 || (action === 'search' && page !== 1)) return { list: [], pagecount: 1 };
    const query = action === 'search' ? String(body.wd || '').trim().slice(0, 100) : '';
    const account = current;
    const category = String(body.id ?? '');
    const name = siteChannel || (action === 'category' && category.startsWith('channel-') ? category.slice(8) : account.config.channel);
    if (action === 'category') return channelPage(account, name, page);
    if (!query) return { list: [], pagecount: 1 };
    const { items } = await channelVideos(account, name, { query });
    const list = items.map(item => item.video);
    const tag = query.normalize('NFKC').toLowerCase();
    if (list.length < videoPageSize && /^[\p{L}\p{M}\p{N}_]{2,}$/u.test(tag)) {
      const excluding = new Set(list.map(video => video.vod_id));
      const extra = await channelVideos(account, name, { tag, excluding }).catch(() => ({ items: [] }));
      list.push(...extra.items.slice(0, videoPageSize - list.length).map(item => item.video));
    }
    return { list, pagecount: 1 };
  }

  async function readThumbnail(id) {
    const video = await readMessage(id);
    const size = video && videoThumb(video.doc);
    if (!size) throw problem(404, '没有视频缩略图。');
    if (!(size instanceof Api.PhotoSize)) {
      return video.client.downloadMedia(video.message.media, { thumb: size });
    }
    const file = new Api.InputDocumentFileLocation({
      id: video.doc.id, accessHash: video.doc.accessHash, fileReference: video.doc.fileReference, thumbSize: size.type,
    });
    const chunks = [];
    for await (const chunk of video.client.iterDownload({
      file, dcId: video.doc.dcId, fileSize: bigInt(size.size), requestSize: 256 * 1024, limit: 1,
    })) chunks.push(chunk.subarray(0, size.size));
    return Buffer.concat(chunks);
  }

  async function poster(response, id) {
    const match = /^(?:([a-z][a-z0-9_]*)~)?([1-9]\d{0,9})$/i.exec(id);
    const config = match && await storedConfig();
    if (!config || !savedChannels(config).includes(match[1] ?? config.legacyChannel ?? config.channel)) {
      throw problem(404, '没有视频缩略图。');
    }
    let pending = thumbnails.get(id);
    if (!pending) {
      const generation = cacheGeneration;
      pending = (async () => {
        const filename = `poster-${id}`;
        const cached = await fs.readFile(path.join(cacheDir, filename)).catch(() => undefined);
        if (cached?.length) return cached;
        await beginRestore();
        const image = await readThumbnail(id);
        if (Buffer.isBuffer(image) && image.length && image.length <= 256 * 1024) {
          await writeCache(filename, image, generation);
          if (Date.now() - lastTrim > 60_000) {
            lastTrim = Date.now();
            void trimPosters().catch(() => {});
          }
        }
        return image;
      })().catch(error => {
        if (thumbnails.get(id) === pending) thumbnails.delete(id);
        throw error;
      });
      thumbnails.set(id, pending);
      if (thumbnails.size > 48) thumbnails.delete(thumbnails.keys().next().value);
    }
    const image = await pending;
    if (!Buffer.isBuffer(image) || !image.length) throw problem(404, '没有视频缩略图。');
    const webp = image.subarray(8, 12).toString() === 'WEBP';
    response.writeHead(200, {
      'Content-Type': webp ? 'image/webp' : 'image/jpeg',
      'Content-Length': image.length, 'Cache-Control': 'private, max-age=300',
    }).end(image);
  }

  async function trimPosters() {
    const files = (await fs.readdir(cacheDir)).filter(name => /^poster-[a-z0-9_~]+$/i.test(name));
    if (files.length <= 128) return;
    const entries = await Promise.all(files.map(async name => {
      const file = path.join(cacheDir, name);
      const stat = await fs.stat(file).catch(() => undefined);
      return { file, date: stat?.mtimeMs ?? 0 };
    }));
    entries.sort((a, b) => b.date - a.date);
    await Promise.all(entries.slice(128).map(({ file }) => fs.rm(file, { force: true })));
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
    let next = start;
    for (let attempt = 0; next <= end && !abort.signal.aborted; attempt++) {
      try {
        const offset = Math.floor(next / blockSize) * blockSize;
        const blocks = video.client.iterDownload({
          file: video.message.media, offset: bigInt(offset), requestSize: blockSize,
          dcId: video.doc.dcId, limit: Math.ceil((end - offset + 1) / blockSize),
        });
        let skip = next - offset;
        for await (const block of blocks) {
          if (abort.signal.aborted) return;
          const bytes = block.subarray(skip, Math.min(block.length, skip + end - next + 1));
          skip = Math.max(0, skip - block.length);
          if (!bytes.length) continue;
          if (!response.headersSent) response.writeHead(partial ? 206 : 200, headers);
          const writable = response.write(bytes);
          next += bytes.length;
          if (!writable) await once(response, 'drain', { signal: abort.signal });
          if (next > end) break;
        }
        if (next <= end) throw problem(502, 'Telegram 视频数据提前结束。');
      } catch (error) {
        if (abort.signal.aborted) return;
        if (attempt >= 1 || next > end) throw error;
      }
    }
    response.end();
  }

  async function handle(request, response) {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    const json = value => {
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify(value));
    };
    if (request.method === 'GET' && pathname === '/config') {
      const config = await storedConfig();
      const channels = config ? savedChannels(config) : [];
      const sites = [{ key: 'telegram', name: '配置中心', type: 3, api: spider, searchable: 0, quickSearch: 0 }];
      sites.push(...channels.map(name => ({
        key: `telegram-${name}`, name: channelLabel(config, name), type: 3,
        api: `/spider/telegram-${name}/3`, searchable: 1, quickSearch: 1,
      })));
      return json({ video: { sites } });
    }
    if (request.method === 'GET' && pathname === settings) {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; frame-ancestors 'none'",
        'Referrer-Policy': 'no-referrer',
      });
      return response.end(setupPage);
    }
    if (request.method === 'POST' && pathname.startsWith(settings + '/')) {
      if (!request.headers['content-type']?.startsWith('application/json')) throw problem(415, '需要 JSON 请求。');
      return json(await configure(pathname.slice(settings.length + 1), await jsonBody(request)));
    }
    const route = /^\/spider\/telegram(?:-([a-z][a-z0-9_]{3,31}))?\/3\/([a-z]+)$/i.exec(pathname);
    if (request.method === 'POST' && route) {
      return json(await catalog(route[2], await jsonBody(request), route[1]));
    }
    const posterPrefix = `/poster/${token}/`;
    if (request.method === 'GET' && pathname.startsWith(posterPrefix) && pathname.endsWith('.jpg')) {
      return poster(response, pathname.slice(posterPrefix.length, -4));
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
