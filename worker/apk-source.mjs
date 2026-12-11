import { assert, HttpError } from "./policy.mjs";

export function apkSource(value, siteOrigin) {
  assert(typeof value === "string" && value.length <= 2048, 400, "Informe um link HTTPS direto para o APK.");
  const raw = value.trim();
  assert(/^https:\/\//i.test(raw) && !/[\x00-\x20\x7f\\]/u.test(raw), 400, "Informe um link HTTPS direto para o APK.");
  let url;
  try { url = new URL(raw); } catch { throw new HttpError(400, "Link do APK inválido."); }
  const host = url.hostname;
  assert(url.protocol === "https:" && !url.port && !url.username && !url.password && !url.hash &&
    url.href.length <= 2048 && url.origin !== siteOrigin &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/.test(host) &&
    !/(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid|example|onion)$/.test(host) &&
    !host.endsWith(".home.arpa"), 400, "Use o link HTTPS público do arquivo, sem senha na URL.");
  return url.href;
}
