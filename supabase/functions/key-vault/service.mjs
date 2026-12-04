import { createVaultCipher, PROVIDERS } from './crypto.mjs';

const providers = new Set(PROVIDERS);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const publicErrors = new WeakSet();
const fail = (status, code, message, more = {}) => {
  const error = Object.assign(new Error(message), { status, code, ...more });
  publicErrors.add(error); return error;
};
export const unavailable = () => fail(503, 'vault_unavailable', 'خزنة المفاتيح غير جاهزة. جرّب لاحقًا.');
const invalid = () => fail(400, 'invalid_request', 'طلب خزنة المفاتيح غير صالح.');
const invalidKey = () => fail(400, 'invalid_key', 'مفتاح الخدمة غير صالح.');
const revisionValid = value => Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER;

export function allowedVaultOrigins(extra = '') {
  const values = ['https://el3omdaz.github.io', 'http://127.0.0.1:4781', 'http://localhost:4781', 'http://127.0.0.1:4782', 'http://localhost:4782', ...String(extra).split(',').map(value => value.trim()).filter(Boolean)];
  const result = new Set();
  for (const value of values) {
    try {
      const url = new URL(value);
      if (url.origin === value && ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) result.add(value);
    } catch { /* Malformed origins never widen access. */ }
  }
  return result;
}

async function requestBody(request) {
  if (!/^application\/json(?:;|$)/i.test(request.headers.get('content-type') || '')) throw fail(415, 'unsupported_media_type', 'أرسل طلب JSON.');
  const length = request.headers.get('content-length');
  if (length && (!/^\d+$/.test(length) || Number(length) > 16_384)) throw fail(413, 'request_too_large', 'طلب المفاتيح أكبر من الحد المسموح.');
  const reader = request.body?.getReader();
  if (!reader) throw invalid();
  const chunks = []; let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > 16_384) { await reader.cancel(); throw fail(413, 'request_too_large', 'طلب المفاتيح أكبر من الحد المسموح.'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  let input;
  try { input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw invalid(); }
  if (!input || Array.isArray(input) || typeof input !== 'object') throw invalid();
  const fields = { list: ['action'], get: ['action', 'provider'], save: ['action', 'provider', 'key', 'expectedRevision'], remove: ['action', 'provider', 'expectedRevision'] };
  if (!Object.hasOwn(fields, input.action) || Object.keys(input).some(key => !fields[input.action].includes(key))) throw invalid();
  if (input.action !== 'list' && !providers.has(input.provider)) throw invalid();
  if (['save', 'remove'].includes(input.action) && !revisionValid(input.expectedRevision)) throw invalid();
  if (input.action === 'save' && (typeof input.key !== 'string' || !input.key.length || input.key.length > 4096 || /[^\x21-\x7e]/.test(input.key))) throw invalidKey();
  return input;
}

export function createVaultHandler({ authenticate, repository, masterKey, allowedOrigins = allowedVaultOrigins() }) {
  // Resolve configuration lazily so a missing key yields a safe 503 response,
  // rather than crashing startup or falling back to plaintext persistence.
  let cipher;
  const encryption = () => cipher ||= createVaultCipher(masterKey).catch(() => { cipher = undefined; throw unavailable(); });
  const publicEntry = async (row, userId, provider) => {
    if (!row) return { provider, key: null, revision: 0, deleted: true, updatedAt: null };
    if (row.user_id !== userId || row.provider !== provider || !providers.has(row.provider) || !Number.isSafeInteger(row.revision) || row.revision < 1 || typeof row.deleted !== 'boolean') throw unavailable();
    let key = null;
    if (!row.deleted) key = await (await encryption()).decrypt({ userId, provider: row.provider, revision: row.revision, ...row });
    return { provider: row.provider, key, revision: row.revision, deleted: row.deleted, updatedAt: row.updated_at };
  };
  return async request => {
    const origin = request.headers.get('origin');
    const headers = { 'Cache-Control': 'no-store, private', 'Pragma': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Vary': 'Origin',
      ...(origin && allowedOrigins.has(origin) ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info', 'Access-Control-Allow-Methods': 'POST, OPTIONS' } : {}) };
    const response = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json; charset=utf-8' }) } });
    try {
      if (origin && !allowedOrigins.has(origin)) throw fail(403, 'origin_not_allowed', 'هذا الأصل غير مسموح لخزنة المفاتيح.');
      if (request.method === 'OPTIONS') return response(204);
      if (request.method !== 'POST') throw fail(405, 'method_not_allowed', 'طريقة الطلب غير مدعومة.');
      const authorization = request.headers.get('authorization') || '';
      if (authorization.length > 16_384 || !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/i.test(authorization)) throw fail(401, 'unauthorized', 'سجّل الدخول لحفظ مفاتيحك بحسابك.');
      // authenticate MUST verify the token with Supabase Auth; format is not auth.
      const user = await authenticate(authorization.slice(7));
      if (!user || !uuid.test(user.id)) throw fail(401, 'unauthorized', 'انتهت الجلسة أو تعذّر التحقق منها. سجّل الدخول مجددًا.');
      const userId = user.id.toLowerCase();
      const input = await requestBody(request);
      await encryption();
      if (input.action === 'list') {
        const rows = await repository.list(userId);
        if (!Array.isArray(rows) || rows.length > PROVIDERS.length || new Set(rows.map(row => row.provider)).size !== rows.length) throw unavailable();
        return response(200, { entries: await Promise.all(rows.map(row => publicEntry(row, userId, row.provider))) });
      }
      if (input.action === 'get') return response(200, { entry: await publicEntry(await repository.get(userId, input.provider), userId, input.provider) });
      const deleted = input.action === 'remove';
      const encrypted = deleted ? { ciphertext: null, nonce: null, key_version: 1 }
        : await (await encryption()).encrypt({ userId, provider: input.provider, revision: input.expectedRevision + 1, value: input.key });
      const result = await repository.write({ userId, provider: input.provider, expectedRevision: input.expectedRevision, deleted, ...encrypted });
      if (result.conflict) throw fail(409, 'revision_conflict', 'تغيّر المفتاح على جهاز آخر. حدّث الحالة قبل الحفظ.', { currentRevision: result.currentRevision });
      const entry = await publicEntry(result.row, userId, input.provider);
      if (entry.revision !== input.expectedRevision + 1 || entry.deleted !== deleted) throw unavailable();
      return response(200, { entry });
    } catch (error) {
      // Never echo caller input, JWTs, keys, database diagnostics or stack traces.
      const known = error && publicErrors.has(error);
      return response(known ? error.status : 503, { error: known ? error.message : 'تعذّر الاتصال بخزنة المفاتيح. جرّب لاحقًا.', code: known ? error.code : 'vault_unavailable',
        ...(known && error.code === 'revision_conflict' && revisionValid(error.currentRevision) ? { currentRevision: error.currentRevision } : {}) });
    }
  };
}

export function createSupabaseVaultRepository(client) {
  const columns = 'user_id,provider,ciphertext,nonce,key_version,revision,deleted,updated_at';
  const table = () => client.from('nawa_provider_keys');
  const check = result => { if (result.error) throw unavailable(); return result.data; };
  const get = async (userId, provider) => check(await table().select(columns).eq('user_id', userId).eq('provider', provider).maybeSingle());
  return {
    get,
    list: async userId => check(await table().select(columns).eq('user_id', userId).order('provider').limit(7)),
    async write(value) {
      const result = await client.rpc('nawa_write_provider_key', { p_user_id: value.userId, p_provider: value.provider,
        p_expected_revision: value.expectedRevision, p_ciphertext: value.ciphertext, p_nonce: value.nonce, p_key_version: value.key_version, p_deleted: value.deleted });
      if (result.error?.code === '40001') return { conflict: true, currentRevision: (await get(value.userId, value.provider))?.revision || 0 };
      const data = check(result); const row = Array.isArray(data) ? data[0] : data;
      if (!row) throw unavailable();
      return { row };
    },
  };
}
