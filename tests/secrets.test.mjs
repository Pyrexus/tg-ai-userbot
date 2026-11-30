import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'
import { test } from 'node:test'

// Bundle the real Worker and Durable Object. Replace platform libraries with
// small local shims; use real WebCrypto and SQLite for secrets and sessions.
test('generated secrets stay private, stable, and compatible with configured values', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'userbot-secrets-'))
  const databases = new Map()
  const durableStorage = new Map()
  t.after(() => {
    for (const db of databases.values()) db.close()
    return rm(temp, { recursive: true, force: true })
  })

  const mockModules = {
    'cloudflare:workers': 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }',
    '@mtcute/web': `export const telegramState = globalThis.__testTelegramState = { lastSession: null }; export class TelegramClient { constructor() { this.onNewMessage = { add() {} }; } async start({ session }) { telegramState.lastSession = session; this._client = { _connected: true }; } async startUpdatesLoop() {} async destroy() {} async getMe() { return { id: 123, username: 'tester', displayName: 'Tester' }; } } export class MemoryStorage {} export class WebCryptoProvider {} export const InputMedia = { sticker: (...args) => args };`,
    '@mtcute/html-parser': 'export const thtml = value => value; export const html = value => value;',
    '@mtcute/wasm': 'export const initSync = () => {};',
    '@mtcute/wasm/mtcute.wasm': 'export default new WebAssembly.Module(Uint8Array.from([0,97,115,109,1,0,0,0]));',
  }
  const stubs = {
    name: 'cloudflare-runtime-stubs',
    setup(esbuild) {
      esbuild.onResolve({ filter: /.*/ }, ({ path }) => Object.hasOwn(mockModules, path)
        ? { path, namespace: 'runtime-stub' } : undefined)
      esbuild.onLoad({ filter: /.*/, namespace: 'runtime-stub' }, ({ path }) => ({ contents: mockModules[path], loader: 'js' }))
    },
  }
  const built = await build({
    entryPoints: [resolve('src/index.ts')], bundle: true, platform: 'node', format: 'esm',
    target: 'node22', write: false, plugins: [stubs],
  })
  const modulePath = join(temp, 'worker.mjs')
  await writeFile(modulePath, built.outputFiles[0].text)
  const runtime = await import(pathToFileURL(modulePath).href)
  const outbound = []
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })

  const start = async (name, overrides = {}) => {
    const path = join(temp, `${name}.sqlite`)
    let db = databases.get(name)
    if (!db) {
      db = new DatabaseSync(path)
      databases.set(name, db)
    }
    const kv = durableStorage.get(name) || new Map()
    durableStorage.set(name, kv)
    const store = {
      get: async key => kv.has(key) ? kv.get(key) : undefined,
      put: async (key, value) => { kv.set(key, value) },
      delete: async key => { kv.delete(key) },
      setAlarm: async () => {}, deleteAlarm: async () => {},
    }
    let pending = Promise.resolve()
    store.transaction = callback => {
      const next = pending.then(() => callback(store))
      pending = next.catch(() => {})
      return next
    }
    const D1 = {
      exec: async sql => db.exec(sql),
      prepare(sql) {
        let args = []
        return {
          bind(...values) { args = values; return this },
          run: async () => db.prepare(sql).run(...args),
          raw: async () => db.prepare(sql).all(...args).map(row => Object.values(row)),
        }
      },
    }
    const env = {
      BOT_TOKEN: 'test-token', API_ID: '123', API_HASH: 'test-hash',
      GROQ_API_KEY: 'test-groq', TAVILY_API_KEY: 'test-tavily', SETUP_KEY: 'test-setup',
      ...overrides, DB: D1,
    }
    const object = new runtime.Userbot({ storage: store }, env)
    const stub = {
      instance: object,
      fetch: (req, init) => object.fetch(new Request(req, init)),
    }
    env.USERBOT = { idFromName: name => name, get: () => stub }
    globalThis.fetch = async (req, init) => {
      const request = new Request(req, init)
      const method = new URL(request.url).pathname.split('/').at(-1)
      const body = request.method === 'POST' ? await request.json() : null
      outbound.push({ method, body })
      return Response.json({ ok: true, result: true, data: [] })
    }
    const worker = (req, init) => runtime.default.fetch(new Request(req, init), env, { waitUntil() {} })
    return { stub, worker, D1 }
  }
  const setup = async worker => {
    const res = await worker('https://example.com/setup?key=test-setup')
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const text = await res.text()
    assert.match(text, /Setup complete/)
    return text.match(/Admin dashboard code: (\S+)/)[1]
  }

  const generated = await start('generated')
  await t.test('setup requires SETUP_KEY and generates one stable secret set', async () => {
    for (const path of ['/setup', '/setup?key=wrong']) {
      assert.equal((await generated.worker(`https://example.com${path}`)).status, 403)
    }
    assert.equal(outbound.length, 0)
    const codes = await Promise.all(Array.from({ length: 6 }, () => setup(generated.worker)))
    assert.match(codes[0], /^\d{8}$/)
    assert.equal(new Set(codes).size, 1)
    const registrations = outbound.filter(call => call.method === 'setWebhook')
    assert.equal(new Set(registrations.map(call => call.body.secret_token)).size, 1)
    assert.match(registrations[0].body.secret_token, /^[a-f0-9]{64}$/)
    assert.equal(await (await generated.worker('https://example.com/config')).text(), 'Solo TG AI Userbot ✅')
  })
  const generatedCode = await setup(generated.worker)
  const generatedWebhook = outbound.find(call => call.method === 'setWebhook').body.secret_token
  await t.test('webhook, dashboard, and backup enforce generated credentials', async () => {
    for (const secret of [undefined, 'wrong', generatedWebhook]) {
      const res = await generated.worker('https://example.com/webhook', {
        method: 'POST', body: '{}', headers: secret ? { 'x-telegram-bot-api-secret-token': secret } : {},
      })
      assert.equal(res.status, secret === generatedWebhook ? 200 : 403)
    }
    for (const route of ['/admin', '/admin/backup']) {
      assert.equal((await generated.worker(`https://example.com${route}?code=wrong`)).status, 401)
      assert.equal((await generated.worker(`https://example.com${route}?code=${generatedCode}`)).status, 200)
    }
  })
  await t.test('session encryption and Telegram admin work; generated values survive logout and recreation', async () => {
    const login = async instance => {
      instance.tg = { exportSession: async () => 'telegram-session-fixture',
        onNewMessage: { add() {} }, startUpdatesLoop: async () => {} }
      await instance.finishLogin(123, async () => ({ ok: true }))
    }
    await login(generated.stub.instance)
    const rows = await generated.D1.prepare('SELECT session FROM users').raw()
    assert.equal(rows.length, 1)
    assert.match(rows[0][0], /^[A-Za-z0-9+/]+=*\.[A-Za-z0-9+/]+=*$/)
    const msg = await generated.stub.fetch('https://do/msg', {
      method: 'POST', body: JSON.stringify({ chatId: 123, messageId: 1, text: `/admin ${generatedCode}` }),
    })
    assert.equal(msg.status, 200)
    assert.match(outbound.at(-1).body.text, /Admin|Control Panel/)
    await generated.stub.fetch('https://do/msg', { method: 'POST', body: JSON.stringify({ chatId: 123, messageId: 2, text: '/logout' }) })
    assert.equal(await setup(generated.worker), generatedCode)
    await login(generated.stub.instance)

    const restarted = await start('generated')
    assert.equal(await setup(restarted.worker), generatedCode)
    await restarted.stub.instance.boot()
    assert.equal(globalThis.__testTelegramState.lastSession, 'telegram-session-fixture')
    assert.equal(outbound.at(-1).body.secret_token, generatedWebhook)
  })

  const legacy = { ADMIN_CODE: 'older-code', WEBHOOK_SECRET: 'older_webhook', SESSION_KEY: 'older-session-key' }
  const configured = await start('configured', legacy)
  await t.test('configured overrides and old AES-GCM sessions remain compatible', async () => {
    assert.equal(await setup(configured.worker), legacy.ADMIN_CODE)
    assert.equal(outbound.at(-1).body.secret_token, legacy.WEBHOOK_SECRET)
    assert.equal((await configured.worker(`https://example.com/admin/backup?code=${legacy.ADMIN_CODE}`)).status, 200)
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', createHash('sha256').update(legacy.SESSION_KEY).digest(), iv)
    const encrypted = Buffer.concat([cipher.update('old-session-fixture'), cipher.final(), cipher.getAuthTag()])
    const oldBlob = `${iv.toString('base64')}.${encrypted.toString('base64')}`
    await configured.D1.prepare("INSERT INTO users (tg_id, session) VALUES ('123', ?)").bind(oldBlob).run()
    await configured.stub.instance.boot()
    assert.equal(globalThis.__testTelegramState.lastSession, 'old-session-fixture')
  })
})
