import { assert, dec, enc, from64, HttpError } from "./policy.mjs";

const domain = enc.encode("FCC-build-v1\n");
const opaque = (value, limit) => typeof value === "string" && value.length <= limit &&
  /^[A-Za-z0-9_-]+$/.test(value);

export async function verifiedBuild(body, pinnedKey) {
  assert(opaque(pinnedKey, 900), 503, "A chave pública das compilações não está configurada.");
  assert(body && opaque(body.payload, 2_000) && opaque(body.signature, 700), 400, "Prova de compilação inválida.");
  let key;
  try {
    key = await crypto.subtle.importKey("spki", from64(pinnedKey),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  } catch { throw new HttpError(503, "A chave pública das compilações é inválida."); }
  try {
    const payload = from64(body.payload);
    const message = new Uint8Array(domain.length + payload.length);
    message.set(domain);
    message.set(payload, domain.length);
    const signature = from64(body.signature);
    assert(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, message),
      401, "A prova não foi assinada pela compilação oficial.");
    return JSON.parse(dec.decode(payload));
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, "Prova de compilação inválida.");
  }
}
