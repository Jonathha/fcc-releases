import {createHash} from "node:crypto";
import { assert, HttpError } from "./policy.mjs";

export function apkSource(value, siteOrigin) {
  assert(typeof value === "string" && value.length <= 2048, 400, "Informe um link HTTPS direto para o APK.");
  const raw = value.trim();
  assert(/^https:\/\//i.test(raw) && !/[\x00-\x20\x7f\\]/u.test(raw), 400, "Informe um link HTTPS direto para o APK.");
  let url;
  try { url = new URL(raw); } catch { throw new HttpError(400, "Link do APK inválido."); }
  const host = url.hostname;
  assert(url.protocol === "https:" && !url.username && !url.password &&
    url.href.length <= 2048 && url.origin !== siteOrigin &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/.test(host) &&
    !/(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid|example|onion)$/.test(host) &&
    !host.endsWith(".home.arpa"), 400, "Use o link HTTPS público do arquivo, sem senha na URL.");
  return url.href;
}

export async function inspectLink(fetcher,url) {
  assert(!new URL(url).port && !url.includes("#"),400,"O Android exige HTTPS na porta padrão e sem fragmento.");
  let size = 0, sha256;
  const header = [];
  try {
    const response = await fetcher(url, { redirect: "error", signal: AbortSignal.timeout(90000) });
    assert(response.status === 200 && response.body, 400, "O link não retornou o APK.");
    const hash = createHash("sha256");
    for await (const chunk of response.body) {
      size += chunk.length;
      assert(size <= 250_000_000, 400, "O APK excede 250 MB.");
      if (header.length < 4) {
        header.push(...chunk.subarray(0, 4 - header.length));
        assert(header.length < 4 || header.join() === "80,75,3,4", 400, "O link não aponta diretamente para um APK.");
      }
      hash.update(chunk);
    }

    assert(size > 4, 400, "Arquivo vazio ou incompleto.");
    sha256 = hash.digest("hex");
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, "Não foi possível baixar o APK. Confira o link direto, sem login ou redirecionamento.");
  }
  return {size,sha256};
}
