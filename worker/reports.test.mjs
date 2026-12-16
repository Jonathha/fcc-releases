import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { makeHandler } from "./index.mjs";
import { base64url, digest, enc } from "./policy.mjs";
import {
  brtDay,
  containsEmoji,
  countGraphemes,
  MAX_ERROR_CHARS,
  MAX_ERROR_LINES,
  MAX_MESSAGE_GRAPHEMES,
  secondsUntilBrtMidnight,
  validateErrorLogs,
  validateMessage,
  validateScreenLogs,
} from "./report-validation.mjs";
import {
  buildReportCardModel,
  computeVirtualWindow,
  splitLogLines,
} from "../public/reports-view.js";

const vectors = JSON.parse(readFileSync(new URL("./report-vectors.json", import.meta.url), "utf8"));
const migrations = [
  "0001_releases.sql",
  "0002_admin_sessions.sql",
  "0003_admin_accounts.sql",
  "0004_github_connection.sql",
  "0005_security_limits.sql",
  "0006_apk_only.sql",
  "0007_problem_reports.sql",
].map(name => readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8")).join("\n");

const SITE = "https://fcc-releases.example.test";
const CODE = 140;
const COMMIT = "a".repeat(40);
const SIGNER = "c".repeat(64);
const APK = enc.encode("signed apk fixture");
const APK_HASH = await digest(APK);
const TEAM = "https://fcc-test.cloudflareaccess.com";
const AUD = "test-fcc-releases-admin";
const EMAIL = "owner@example.test";

const accessKey = await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true,
  ["sign", "verify"],
);
const accessJwk = { ...await crypto.subtle.exportKey("jwk", accessKey.publicKey), kid: "test" };
const signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const updateJwk = await crypto.subtle.exportKey("jwk", signing.privateKey);
const buildPublic = base64url(await crypto.subtle.exportKey("spki", accessKey.publicKey));

function database() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys=ON;" + migrations);
  const statement = (sql, args = []) => {
    const read = () => sqlite.prepare(sql);
    return {
      bind: (...values) => statement(sql, values),
      all: async () => ({ results: read().all(...args) }),
      first: async () => read().get(...args) ?? null,
      run: async () => read().run(...args),
      sync: () => ({ results: read().all(...args) }),
    };
  };
  return {
    prepare: statement,
    batch: async statements => {
      sqlite.exec("BEGIN");
      try {
        const result = statements.map(item => item.sync());
        sqlite.exec("COMMIT");
        return result;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

async function accessToken() {
  const header = base64url(enc.encode(JSON.stringify({ alg: "RS256", kid: "test" })));
  const now = Math.floor(Date.now() / 1000);
  const payload = base64url(enc.encode(JSON.stringify({ iss: TEAM, aud: [AUD], iat: now - 10, exp: now + 600, email: EMAIL })));
  const data = header + "." + payload;
  return data + "." + base64url(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", accessKey.privateKey, enc.encode(data)));
}

function reportFixture(androidHandler) {
  const db = database();
  const fetcher = async (url) => {
    if (androidHandler && String(url).startsWith("https://android.googleapis.com/attestation/")) {
      return androidHandler(String(url));
    }
    if (String(url) === TEAM + "/cdn-cgi/access/certs") {
      return Response.json({ keys: [accessJwk] });
    }
    throw new Error("Unexpected fetch: " + url);
  };
  const env = {
    DB: db,
    ADMIN_EMAIL: EMAIL,
    ACCESS_TEAM_ORIGIN: TEAM,
    ACCESS_AUD: AUD,
    UPDATE_SIGNING_JWK: JSON.stringify(updateJwk),
    APK_BUILD_PUBLIC_KEY: buildPublic,
    APK_CERT_SHA256: SIGNER,
    PUBLIC_RATE_LIMIT: { limit: async () => ({ success: true }) },
    ASSETS: { fetch: async req => new Response(new URL(req.url).pathname) },
  };
  const handler = makeHandler(fetcher);
  const request = async (path, { method = "GET", body, auth = false, origin = SITE, headers = {} } = {}) =>
    handler(new Request(SITE + path, {
      method,
      headers: {
        "CF-Connecting-IP": "192.0.2.25",
        ...(auth ? { "Cf-Access-Jwt-Assertion": await accessToken() } : {}),
        ...(origin ? { Origin: origin } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), env);
  return { env, db, request };
}

async function syntheticChain(t, identity, code) {
  const cwd = mkdtempSync(tmpdir() + "/fcc-rep-test-");
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const openssl = (...args) => execFileSync("openssl", args, { cwd, stdio: "pipe" });
  const hex = n => n.toString(16).padStart(2, "0");
  const der = (tag, data) => {
    const n = data.length / 2;
    const size = n > 255 ? "82" + hex(n >> 8) + hex(n & 255) : n >= 128 ? "81" + hex(n) : hex(n);
    return tag + size + data;
  };
  const seq = v => der("30", v);
  const oct = v => der("04", v);
  const appId = oct(Buffer.from("com.aistudio.freeclaudecode.qx7mwp").toString("hex"));
  const pkg = seq(appId + der("02", hex(code)));
  const challenge = await digest(enc.encode("fcc-device-v1:" + identity));
  const keyArgs = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
  openssl("req", "-x509", ...keyArgs, "-subj", "/CN=LocalRoot", "-addext", "basicConstraints=critical,CA:TRUE", "-keyout", "ca.key", "-out", "ca.pem");
  openssl("req", "-new", ...keyArgs, "-subj", "/CN=Phone", "-keyout", "leaf.key", "-out", "leaf.csr");
  const ca = openssl("x509", "-in", "ca.pem", "-outform", "DER").toString("base64");
  const app = seq(der("31", pkg) + der("31", oct(SIGNER)));
  const boot = der("bf8540", der("30", oct("ab".repeat(32)) + "0101ff" + "0a0100" + oct("cd".repeat(32))));
  const desc = seq("0201030a01010201040a0101" + oct(challenge) + "0400" + seq(der("bf8545", oct(app))) + seq(boot));
  writeFileSync(cwd + "/ext", "basicConstraints=CA:FALSE\n1.3.6.1.4.1.11129.2.1.17=DER:" + desc + "\n");
  const leaf = openssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-set_serial", "1", "-extfile", "ext", "-outform", "DER");
  return { root: readFileSync(cwd + "/ca.pem", "utf8"), key: readFileSync(cwd + "/leaf.key"), chain: [leaf.toString("base64"), ca] };
}

async function seedObAndDevice({ db, request }, deviceId, code = CODE, expiresMs = Date.now() + 86_400_000 * 30) {
  await request("/api/admin/devices", { auth: true });
  await db.prepare("INSERT OR IGNORE INTO built_apks(version_code,version_name,url,sha256,size,signer_sha256,commit_sha) VALUES(?,?,?,?,?,?,?)")
    .bind(code, "1.0." + code, "urn:fcc:build:" + code + ":" + APK_HASH, APK_HASH, APK.length, SIGNER, COMMIT).run();
  await db.prepare("INSERT OR REPLACE INTO ob_policy(code,hash,name,state,metadata) VALUES(?,?,?,'active','{}')")
    .bind(code, APK_HASH, "OB" + code).run();
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const now = Date.now();
  await db.prepare("INSERT OR REPLACE INTO devices(id,code,hash,public_key,seen,signed,expires) VALUES(?,?,?,?,?,?,?)")
    .bind(deviceId, code, APK_HASH, keys.publicKey.export({ type: "spki", format: "pem" }), now, now, expiresMs).run();
  return keys;
}

async function signReportPayload({
  deviceId,
  code = CODE,
  hash = APK_HASH,
  privateKey,
  time = Date.now(),
  requestId = randomUUID(),
  manufacturer = "Google",
  model = "Pixel 8",
  androidVersion = "15",
  androidSdk = 35,
  appVersion = "1.0.140",
  message = "",
  errorLogs = "",
  screenLogs = "",
  chain,
}) {
  const parts = [manufacturer, model, androidVersion, String(androidSdk), appVersion, message, errorLogs, screenLogs];
  const canonical = parts.map(part => `${enc.encode(part).byteLength}:${part}`).join("\n");
  const payloadHash = await digest(enc.encode(canonical));
  const identity = `${deviceId}:${code}:${hash}`;
  const signingInput = `fcc-report-v1:${identity}:${time}:${requestId.toLowerCase()}:${payloadHash}`;
  const signature = sign("sha256", Buffer.from(signingInput), privateKey).toString("base64");
  return {
    id: deviceId,
    code,
    hash,
    time,
    requestId,
    manufacturer,
    model,
    androidVersion,
    androidSdk,
    appVersion,
    message,
    errorLogs,
    screenLogs,
    signature,
    ...(chain ? { chain } : {}),
  };
}

test("shared Unicode grapheme, emoji, and America/Sao_Paulo day vectors match Worker validation", () => {
  for (const item of vectors.graphemes) {
    assert.equal(countGraphemes(item.text), item.count, `grapheme count mismatch for ${JSON.stringify(item.text)}`);
  }
  for (const item of vectors.emojiChecks) {
    assert.equal(containsEmoji(item.text), item.hasEmoji, `emoji check mismatch for ${JSON.stringify(item.text)}`);
  }
  for (const item of vectors.brtDays) {
    const ms = Date.parse(item.utc);
    assert.equal(brtDay(ms), item.day, `BRT day mismatch for ${item.utc}`);
    assert.equal(secondsUntilBrtMidnight(ms), item.secondsUntilMidnight, `midnight countdown mismatch for ${item.utc}`);
  }
});

test("Worker validates message grapheme count, emoji rejection, and strict log limits without silent truncation", () => {
  assert.deepEqual(validateMessage(""), { message: "", graphemes: 0 });
  const nfd1000 = "e\u0301".repeat(MAX_MESSAGE_GRAPHEMES);
  assert.equal(nfd1000.length, 2000);
  assert.deepEqual(validateMessage(nfd1000), { message: nfd1000, graphemes: MAX_MESSAGE_GRAPHEMES });
  assert.throws(() => validateMessage(nfd1000 + "a"), e => e.status === 400 && e.code === "MESSAGE_TOO_LONG");
  assert.throws(() => validateMessage("Texto com emoji 👍"), e => e.status === 400 && e.code === "EMOJI_NOT_ALLOWED");
  assert.throws(() => validateMessage("Bandeira 🇧🇷"), e => e.status === 400 && e.code === "EMOJI_NOT_ALLOWED");

  const maxCharsLog = "x".repeat(MAX_ERROR_CHARS);
  assert.deepEqual(validateErrorLogs(maxCharsLog), { errorLogs: maxCharsLog, lines: 1, chars: MAX_ERROR_CHARS });
  assert.throws(() => validateErrorLogs("x".repeat(MAX_ERROR_CHARS + 1)), e => e.status === 400 && e.code === "ERROR_LOGS_TOO_LARGE");

  const maxLinesLog = Array.from({ length: MAX_ERROR_LINES }, () => "e").join("\n");
  assert.deepEqual(validateErrorLogs(maxLinesLog), { errorLogs: maxLinesLog, lines: MAX_ERROR_LINES, chars: maxLinesLog.length });
  assert.throws(() => validateErrorLogs(maxLinesLog + "\ne"), e => e.status === 400 && e.code === "ERROR_LOGS_TOO_LARGE");

  const hugeScreenLogs = Array.from({ length: 5000 }, (_, i) => `screen ${i}: ok`).join("\n");
  const validatedScreen = validateScreenLogs(hugeScreenLogs);
  assert.equal(validatedScreen.lines, 5000);
  assert.equal(validatedScreen.chars, hugeScreenLogs.length);
});

test("POST /api/v1/reports requires attestation (428 -> chain -> 201), stores empty message and full screen logs", async (t) => {
  const deviceId = "a".repeat(64);
  const identity = `${deviceId}:${CODE}:${APK_HASH}`;
  const { root, key, chain } = await syntheticChain(t, identity, CODE);
  const { db, request } = reportFixture(url => Response.json(url.endsWith("/root") ? [root] : { entries: {} }));

  await request("/api/admin/devices", { auth: true });
  await db.prepare("INSERT INTO built_apks(version_code,version_name,url,sha256,size,signer_sha256,commit_sha) VALUES(?,?,?,?,?,?,?)")
    .bind(CODE, "1.0." + CODE, "urn:fcc:build:" + CODE + ":" + APK_HASH, APK_HASH, APK.length, SIGNER, COMMIT).run();
  await db.prepare("INSERT INTO ob_policy(code,hash,name,state,metadata) VALUES(?,?,?,'active','{}') ON CONFLICT(code,hash) DO UPDATE SET state='active'").bind(CODE, APK_HASH, "OB140").run();

  const bodyNoChain = await signReportPayload({
    deviceId,
    privateKey: key,
    message: "",
    errorLogs: "",
    screenLogs: "home -> settings -> help\n".repeat(700),
  });
  assert.equal((await request("/api/v1/reports", { method: "POST", body: bodyNoChain })).status, 428);

  const bodyWithChain = { ...bodyNoChain, chain };
  const accepted = await request("/api/v1/reports", { method: "POST", body: bodyWithChain });
  assert.equal(accepted.status, 201);
  const json = await accepted.json();
  assert.equal(json.ok, true);
  assert.equal(json.accepted, true);
  assert.equal(json.id, 1);

  const stored = await db.prepare("SELECT * FROM problem_reports WHERE id = 1").first();
  assert.equal(stored.message, "");
  assert.equal(stored.message_graphemes, 0);
  assert.ok(stored.screen_chars > 10_000);
  assert.equal(stored.screen_lines, 701);
});

test("daily quota of 3 reports enforces idempotency, blocks 4th with 429, resists key re-attestation, and resets at 00:00 BRT", async (t) => {
  const realDateNow = Date.now;
  let fakeNow = Date.parse("2026-12-16T02:59:58.000Z"); // 23:59:58 BRT on 2026-12-15
  Date.now = () => fakeNow;
  t.after(() => { Date.now = realDateNow; });

  const { db, request } = reportFixture();
  const deviceId = "b".repeat(64);
  let keys = await seedObAndDevice({ db, request }, deviceId, CODE, fakeNow + 86_400_000 * 30);

  const firstId = randomUUID();
  const send = async (opts = {}) => {
    const payload = await signReportPayload({
      deviceId,
      privateKey: keys.privateKey,
      time: fakeNow,
      errorLogs: "ERROR linha 1\nERROR linha 2",
      screenLogs: "screen step",
      ...opts,
    });
    return request("/api/v1/reports", { method: "POST", body: payload });
  };

  // Report 1 + idempotent retry with same requestId should consume only 1 slot.
  const r1 = await send({ requestId: firstId, message: "Primeiro problema" });
  assert.equal(r1.status, 201);
  const r1Retry = await send({ requestId: firstId, message: "Primeiro problema" });
  assert.equal(r1Retry.status, 200);
  assert.equal((await r1Retry.json()).duplicate, true);

  // Reports 2 and 3.
  assert.equal((await send({ message: "Segundo problema" })).status, 201);
  assert.equal((await send({ message: "Terceiro problema" })).status, 201);

  // 4th report on the same BRT day returns 429 with Retry-After and does not insert.
  const r4 = await send({ message: "Quarto problema" });
  assert.equal(r4.status, 429);
  assert.equal(r4.headers.get("Retry-After"), "2");
  assert.equal((await r4.json()).code, "DAILY_LIMIT_REACHED");

  // Re-registering/clearing app KeyStore key on the same deviceId must NOT reset daily quota.
  keys = await seedObAndDevice({ db, request }, deviceId, CODE, fakeNow + 86_400_000 * 30);
  const r4Reattested = await send({ message: "Tentativa após limpar dados" });
  assert.equal(r4Reattested.status, 429);

  // Advance clock by 2 seconds to 00:00:00 America/Sao_Paulo (2026-12-16).
  fakeNow = Date.parse("2026-12-16T03:00:00.000Z");
  const nextDayReport = await send({ message: "Novo dia BRT" });
  assert.equal(nextDayReport.status, 201);
  assert.equal((await nextDayReport.json()).brtDay, "2026-12-16");

  // Concurrency guard: burst 6 simultaneous requests on day 2 with quota remaining 2 -> at most 3 total for day 2.
  const burst = await Promise.all(
    Array.from({ length: 6 }, (_, idx) => send({ message: `Rajada ${idx}` })),
  );
  const createdCount = burst.filter(res => res.status === 201).length;
  const limitedCount = burst.filter(res => res.status === 429).length;
  assert.equal(createdCount, 2);
  assert.equal(limitedCount, 4);
  const day2Rows = await db.prepare("SELECT count(*) n FROM problem_reports WHERE device_id=? AND brt_day='2026-12-16'").bind(deviceId).first();
  assert.equal(day2Rows.n, 3);
});

test("Worker enforces OB/device bans (423/451) and rejects invalid oversized or emoji direct HTTP payloads", async () => {
  const { db, request } = reportFixture();
  const deviceId = "d".repeat(64);
  const keys = await seedObAndDevice({ db, request }, deviceId);

  const emojiPayload = await signReportPayload({ deviceId, privateKey: keys.privateKey, message: "Falhou 🔥" });
  const emojiRes = await request("/api/v1/reports", { method: "POST", body: emojiPayload });
  assert.equal(emojiRes.status, 400);
  assert.equal((await emojiRes.json()).code, "EMOJI_NOT_ALLOWED");

  const oversizedErrors = await signReportPayload({
    deviceId,
    privateKey: keys.privateKey,
    errorLogs: "a".repeat(MAX_ERROR_CHARS + 1),
  });
  const oversizedRes = await request("/api/v1/reports", { method: "POST", body: oversizedErrors });
  assert.equal(oversizedRes.status, 400);
  assert.equal((await oversizedRes.json()).code, "ERROR_LOGS_TOO_LARGE");

  await request("/api/admin/ban", { auth: true, method: "POST", body: { id: deviceId, banned: true } });
  const bannedPayload = await signReportPayload({ deviceId, privateKey: keys.privateKey, message: "Sem emoji" });
  assert.equal((await request("/api/v1/reports", { method: "POST", body: bannedPayload })).status, 451);
});

test("Admin reports endpoints enforce auth, preserve multi-reports per device, search safely, paginate, and download raw logs", async () => {
  const { db, request } = reportFixture();
  assert.equal((await request("/api/admin/reports")).status, 401);
  assert.equal((await request("/api/admin/reports/1")).status, 401);
  assert.equal((await request("/api/admin/reports/1/download?type=errors")).status, 401);

  const devA = "1".repeat(64);
  const devB = "2".repeat(64);
  const keysA = await seedObAndDevice({ db, request }, devA);
  const keysB = await seedObAndDevice({ db, request }, devB);

  const baseTime = Date.now();
  await request("/api/v1/reports", {
    method: "POST",
    body: await signReportPayload({
      deviceId: devA,
      privateKey: keysA.privateKey,
      time: baseTime - 3000,
      model: "Pixel 7",
      message: "Erro 100%_especial no login",
      errorLogs: "E1: SocketTimeoutException",
      screenLogs: "Main -> Settings",
    }),
  });
  await request("/api/v1/reports", {
    method: "POST",
    body: await signReportPayload({
      deviceId: devA,
      privateKey: keysA.privateKey,
      time: baseTime - 2000,
      model: "Pixel 7",
      message: "",
      errorLogs: "E2: OutOfMemoryError",
      screenLogs: "Settings -> Help",
    }),
  });
  await request("/api/v1/reports", {
    method: "POST",
    body: await signReportPayload({
      deviceId: devB,
      privateKey: keysB.privateKey,
      time: baseTime - 1000,
      model: "Galaxy S24",
      message: "Tela congelou",
      errorLogs: "",
      screenLogs: "Chat -> Export",
    }),
  });

  // Page 1 limit 2 -> newest first (#3 then #2), with cursor for #1.
  const page1Res = await request("/api/admin/reports?limit=2", { auth: true });
  assert.equal(page1Res.status, 200);
  const page1 = await page1Res.json();
  assert.equal(page1.totalCount, 3);
  assert.equal(page1.reports.length, 2);
  assert.equal(page1.reports[0].model, "Galaxy S24");
  assert.equal(page1.reports[0].hasErrors, false);
  assert.equal(page1.reports[1].model, "Pixel 7");
  assert.equal(page1.reports[1].message, "");
  assert.equal(page1.reports[1].hasErrors, true);
  assert.ok(page1.nextBefore);

  const page2Res = await request(`/api/admin/reports?limit=2&before=${encodeURIComponent(page1.nextBefore)}`, { auth: true });
  assert.equal(page2Res.status, 200);
  const page2 = await page2Res.json();
  assert.equal(page2.reports.length, 1);
  assert.equal(page2.reports[0].message, "Erro 100%_especial no login");
  assert.equal(page2.nextBefore, null);

  // Escaped LIKE search matches literal "100%_especial" only, not wildcard "%".
  const escapedSearch = await (await request(`/api/admin/reports?q=${encodeURIComponent("100%_especial")}`, { auth: true })).json();
  assert.equal(escapedSearch.totalCount, 1);
  assert.equal(escapedSearch.reports[0].deviceId, devA);

  const detailRes = await request(`/api/admin/reports/${page1.reports[1].id}`, { auth: true });
  assert.equal(detailRes.status, 200);
  const detail = await detailRes.json();
  assert.equal(detail.errorLogs, "E2: OutOfMemoryError");
  assert.equal(detail.screenLogs, "Settings -> Help");

  const downloadErr = await request(`/api/admin/reports/${page1.reports[1].id}/download?type=errors`, { auth: true });
  assert.equal(downloadErr.status, 200);
  assert.equal(downloadErr.headers.get("Content-Type"), "text/plain; charset=utf-8");
  assert.match(downloadErr.headers.get("Content-Disposition"), /relatorio-\d+-erros\.txt/);
  assert.equal(await downloadErr.text(), "E2: OutOfMemoryError");

  const downloadScreen = await request(`/api/admin/reports/${page1.reports[0].id}/download?type=screen`, { auth: true });
  assert.equal(downloadScreen.status, 200);
  assert.equal(await downloadScreen.text(), "Chat -> Export");

  assert.equal((await request(`/api/admin/reports/${page1.reports[0].id}/download?type=other`, { auth: true })).status, 400);
});

test("reports-view helpers omit empty messages and virtualize variable-height multi-thousand-line logs", () => {
  const withoutMsg = buildReportCardModel({
    id: 10,
    deviceId: "a".repeat(64),
    brtDay: "2026-12-16",
    receivedAt: Date.parse("2026-12-16T15:00:00Z"),
    manufacturer: "Google",
    model: "Pixel 9",
    androidVersion: "15",
    androidSdk: 35,
    appVersion: "1.0.140",
    appCode: 140,
    message: "",
    hasErrors: false,
    errorSummary: "",
    errorLines: 0,
    errorChars: 0,
    screenLines: 120,
    screenChars: 4200,
  });
  assert.equal(withoutMsg.message, null);
  assert.equal(withoutMsg.errorSummary, null);

  const lines = splitLogLines(Array.from({ length: 12000 }, (_, i) => `L${i + 1}`).join("\n"));
  assert.equal(lines.length, 12000);

  const measured = new Map([[0, 44], [1, 66], [5000, 88]]);
  const topWin = computeVirtualWindow({
    scrollTop: 0,
    viewportHeight: 400,
    totalLines: lines.length,
    measuredHeights: measured,
    defaultLineHeight: 22,
    overscan: 10,
  });
  assert.equal(topWin.startIndex, 0);
  assert.ok(topWin.endIndex < 50);
  assert.equal(topWin.topSpacerPx, 0);
  assert.ok(topWin.bottomSpacerPx > 200_000);

  const midWin = computeVirtualWindow({
    scrollTop: 110_000,
    viewportHeight: 400,
    totalLines: lines.length,
    measuredHeights: measured,
    defaultLineHeight: 22,
    overscan: 10,
  });
  assert.ok(midWin.startIndex > 4900 && midWin.startIndex < 5010);
  assert.ok(midWin.endIndex > midWin.startIndex && midWin.endIndex < 5050);
  assert.ok(midWin.topSpacerPx > 100_000);
  assert.ok(midWin.bottomSpacerPx > 100_000);
});
