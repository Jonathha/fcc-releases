export class HttpError extends Error {
  constructor(status, message, retryAfter, code) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
    if (code) this.code = code;
  }
}

export const assert = (condition, status, message) => {
  if (!condition) throw new HttpError(status, message);
};

export const enc = new TextEncoder();
export const dec = new TextDecoder("utf-8", { fatal: true });
export const base64url = value => btoa(String.fromCharCode(...new Uint8Array(value)))
  .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
export const from64 = value => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
export const digest = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
  byte => byte.toString(16).padStart(2, "0")).join("");

export const int = (value, min, max = 2_147_483_647) => {
  assert(Number.isSafeInteger(value) && value >= min && value <= max, 400, "Número fora do intervalo.");
  return value;
};

export const queryInt = (raw, min) => {
  assert(typeof raw === "string" && /^(0|[1-9][0-9]{0,9})$/.test(raw), 400, "Número inválido.");
  return int(Number(raw), min);
};

export const string = (value, min, max) => {
  assert(typeof value === "string" && value.trim().length >= min && value.length <= max &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value), 400, "Texto inválido.");
  return value.trim();
};

export const safeHash = value => {
  assert(typeof value === "string" && /^[0-9a-f]{64}$/.test(value), 400, "SHA-256 inválido.");
  return value;
};

export async function boundedBytes(request, limit) {
  const type = request.headers.get("Content-Type")?.split(";")[0]?.trim()?.toLowerCase();
  assert(type === "application/json", 415, "Envie JSON.");
  const length = request.headers.get("Content-Length");
  assert(length === null || Number(length) <= limit, 413, "Requisição muito grande.");
  assert(request.body, 400, "Corpo obrigatório.");
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new HttpError(413, "Requisição muito grande.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

export async function boundedBody(request, limit = 12_000) {
  const bytes=await boundedBytes(request,limit);
  try {
    return JSON.parse(dec.decode(bytes));
  } catch {
    throw new HttpError(400, "JSON inválido.");
  }
}

export function sameOrigin(request) {
  assert(request.headers.get("Origin") === new URL(request.url).origin, 403, "Origem não autorizada.");
}

export async function verifySecret(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string" || expected.length < 32 || actual.length > 400) return false;
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(actual)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let difference = 0;
  for (let i = 0; i < x.length; i++) difference |= x[i] ^ y[i];
  return difference === 0;
}

export const releaseFields = body => {
  const minVersion = int(body.minVersion, 1);
  const maxVersion = int(body.maxVersion, minVersion);
  return {
    minVersion,
    maxVersion,
    title: string(body.title, 1, 100),
    notes: string(body.notes ?? "", 0, 2_000),
  };
};

const apkPrefix = "/Jonathha/fcc-releases/releases/download/";

export function apkUrl(value) {
  const raw = string(value, 1, 500);
  let url;
  try { url = new URL(raw); } catch { throw new HttpError(400, "URL de APK inválida."); }
  const tail = url.pathname.slice(apkPrefix.length);
  assert(url.origin === "https://github.com" && url.href === raw && !url.username && !url.password &&
    !url.search && !url.hash && url.pathname.startsWith(apkPrefix) &&
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.apk$/.test(tail), 400,
  "Use o link de um APK publicado em uma release do repositório oficial.");
  return raw;
}

export function apkInput(raw, expectedSigner, normalizeUrl = apkUrl) {
  assert(raw && typeof raw === "object" && !Array.isArray(raw), 400, "Objeto inválido.");
  const signer = safeHash(raw.signerSha256);
  assert(typeof expectedSigner === "string" && signer === expectedSigner, 400, "O certificado do APK não está autorizado.");
  assert(typeof raw.commit === "string" && /^[0-9a-f]{40}$/.test(raw.commit), 400, "Commit da compilação inválido.");
  return {
    versionCode: int(raw.versionCode, 1),
    versionName: string(raw.versionName, 1, 50),
    url: normalizeUrl(raw.url),
    sha256: safeHash(raw.sha256),
    size: int(raw.size, 1, 250_000_000),
    signer,
    commit: raw.commit,
  };
}

const githubApi = (path, fetcher) => fetcher("https://api.github.com" + path, {
  redirect: "error",
  signal: AbortSignal.timeout(7_500),
  headers: { Accept: "application/vnd.github+json", "User-Agent": "fcc-releases", "X-GitHub-Api-Version": "2022-11-28" },
});

export async function verifyPublishedApk(apk, fetcher = fetch) {
  const url = new URL(apk.url);
  const parts = url.pathname.slice(apkPrefix.length).split("/");
  assert(parts.length === 2 && /^[A-Za-z0-9_.-]+$/.test(parts[0]), 400, "Tag do APK inválida.");
  const response = await githubApi("/repos/Jonathha/fcc-releases/releases/tags/" + encodeURIComponent(parts[0]), fetcher);
  assert(response.ok, 502, "Não foi possível confirmar o APK publicado no GitHub.");
  const release = await response.json();
  assert(release?.draft === false && Array.isArray(release.assets), 502, "O APK não pertence a uma release pública confirmada.");
  const asset = release.assets.find(item => item?.browser_download_url === apk.url);
  assert(asset?.state === "uploaded" && asset.size === apk.size && asset.digest === "sha256:" + apk.sha256,
    409, "Tamanho ou SHA-256 do APK diverge do arquivo publicado no GitHub.");
}
