// Server-only provider-key encryption. No key material belongs in browser code.
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
export const PROVIDERS = Object.freeze(['kie', 'openrouter', 'piapi', 'openai', 'anthropic', 'google']);
const providerSet = new Set(PROVIDERS);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validRevision = value => Number.isSafeInteger(value) && value > 0;
const unavailable = () => Object.assign(new Error('خزنة المفاتيح غير جاهزة. جرّب لاحقًا.'), { status: 503, code: 'vault_unavailable' });

export function base64(bytes) {
  let value = '';
  for (const byte of bytes) value += String.fromCharCode(byte);
  return btoa(value);
}
export function decodeBase64(value) {
  if (typeof value !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw unavailable();
  const bytes = Uint8Array.from(atob(value), character => character.charCodeAt(0));
  if (base64(bytes) !== value) throw unavailable();
  return bytes;
}
function context(userId, provider, revision) {
  if (!uuid.test(userId) || !providerSet.has(provider) || !validRevision(revision)) throw unavailable();
  return encoder.encode(JSON.stringify(['nawa-provider-key-v1', userId.toLowerCase(), provider, revision]));
}
export async function createVaultCipher(master, { crypto = globalThis.crypto } = {}) {
  try {
    const bytes = decodeBase64(master);
    if (bytes.length !== 32) throw unavailable();
    const key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
    bytes.fill(0);
    return {
      async encrypt({ userId, provider, revision, value }) {
        const nonce = crypto.getRandomValues(new Uint8Array(12));
        const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: context(userId, provider, revision), tagLength: 128 }, key, encoder.encode(value));
        return { ciphertext: base64(new Uint8Array(encrypted)), nonce: base64(nonce), key_version: 1 };
      },
      async decrypt({ userId, provider, revision, ciphertext, nonce, key_version }) {
        try {
          if (key_version !== 1) throw unavailable();
          const iv = decodeBase64(nonce), bytes = decodeBase64(ciphertext);
          if (iv.length !== 12 || bytes.length < 17 || bytes.length > 4112) throw unavailable();
          const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: context(userId, provider, revision), tagLength: 128 }, key, bytes);
          return decoder.decode(clear);
        } catch { throw unavailable(); }
      },
    };
  } catch { throw unavailable(); }
}
