import { audience } from "./distribution.mjs";
import { HttpError, string, assert, apkUrl, digest, enc, int, releaseFields, verifyPublishedApk } from "./policy.mjs";
import { apkSource,inspectLink } from "./apk-source.mjs";

export const directBuildRef = (version, sha256) => `urn:fcc:build:${version}:${sha256}`;

const apkObjectKey = apk => `apks/${apk.version_code}/${apk.sha256}.apk`;
const LEGACY_CONTENT_PATHS = ["updates/home.json", "updates/interface.json"];
const releaseRow = row => ({
  revision: row.revision,
  kind: "apk",
  title: row.title,
  notes: row.notes,
  minVersion: row.min_version,
  maxVersion: row.max_version,
  createdAt: row.created_at,
  removedAt: row.removed_at,
  managed: /^(hosted|manual):/.test(row.publish_key),
  deleted: row.apk_url === null,
  hash: row.ob_removed ? null : row.apk_sha256,
  scope: row.scope ?? 0,
  sources: JSON.parse(row.sources ?? "[]"),
  versionCode: row.ob_removed ? null : row.apk_version,
  versionName: row.ob_removed ? null : row.apk_name,
});

const audit = (db, operation, key, actor) => db.prepare(
  operation === "publish"
    ? "INSERT INTO release_audit(revision,action,actor) SELECT r.revision,'publish',? FROM releases r WHERE r.publish_key=? AND NOT EXISTS (SELECT 1 FROM release_audit a WHERE a.revision=r.revision AND a.action='publish')"
    : "INSERT INTO release_audit(revision,action,actor) SELECT revision,'remove',? FROM releases WHERE remove_key=?",
).bind(actor, key);

export async function publicationKey(data, actor, requestId) {
  if (requestId === undefined) return crypto.randomUUID();
  assert(typeof requestId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestId),
    400, "Identificador de publicação inválido.");
  return "request:" + await digest(enc.encode(JSON.stringify([actor, requestId, data])));
}

export async function existingPublication(db, key) {
  return db.prepare("SELECT revision FROM releases WHERE publish_key=?").bind(key).first();
}

export async function adminList(db, before = null) {
  assert(db, 503, "Banco ainda não configurado.");
  const [all, totals] = await Promise.all([
    db.prepare(`SELECT r.*,a.scope,x.code IS NOT NULL ob_removed,
        (SELECT json_group_array(json(j.value)) FROM json_each(a.sources) j
          WHERE NOT EXISTS(SELECT 1 FROM removed_obs s
            WHERE s.code=json_extract(j.value,'$.code') AND s.hash=json_extract(j.value,'$.hash'))) sources
      FROM releases r LEFT JOIN audiences a ON a.publication=r.publish_key
      LEFT JOIN removed_obs x ON x.code=r.apk_version AND x.hash=r.apk_sha256
      WHERE kind='apk' AND (? IS NULL OR revision < ?) ORDER BY revision DESC LIMIT 81`)
      .bind(before, before).all(),
    db.prepare("SELECT count(CASE WHEN removed_at IS NULL THEN 1 END) AS live, count(CASE WHEN removed_at IS NOT NULL THEN 1 END) AS removed FROM releases WHERE kind='apk'").first(),
  ]);
  const releases = all.results.slice(0, 80).map(releaseRow);
  return { releases, totals, nextBefore: all.results.length > 80 ? releases.at(-1).revision : null };
}

export async function saveBuiltApk(db, apk) {
  const query = "INSERT INTO built_apks(version_code,version_name,url,sha256,size,signer_sha256,commit_sha) VALUES (?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING version_code";
  const inserted = await db.prepare(query).bind(apk.versionCode, apk.versionName, apk.url, apk.sha256,
    apk.size, apk.signer, apk.commit).first();
  if (!inserted) {
    const row = await db.prepare("SELECT * FROM built_apks WHERE version_code=?").bind(apk.versionCode).first();
    assert(row && row.version_name === apk.versionName && row.url === apk.url && row.sha256 === apk.sha256 &&
      row.size === apk.size && row.signer_sha256 === apk.signer && row.commit_sha === apk.commit,
    409, "Esse código de versão ou URL já pertence a outro APK.");
  }
  return { registered: true };
}

function officialSigner(expectedSigner) {
  assert(typeof expectedSigner === "string" && /^[0-9a-f]{64}$/.test(expectedSigner),
    503, "Certificado oficial não configurado.");
  return expectedSigner;
}

const buildInfo = row => ({
  versionCode: row.version_code, versionName: row.version_name, sha256: row.sha256,
  size: row.size, commit: row.commit_sha,
});

const inactiveOb = "Escolha uma OB liberada e ativa em OB das Versões.";

export async function approvedBuilds(db, expectedSigner) {
  const result = await db.prepare(`SELECT b.* FROM publishable_apks b
    WHERE b.signer_sha256=? AND b.version_code > 1
      AND b.url=('urn:fcc:build:' || b.version_code || ':' || b.sha256)
      AND NOT EXISTS (SELECT 1 FROM releases r WHERE r.kind='apk' AND r.apk_version=b.version_code)
    ORDER BY b.version_code DESC LIMIT 50`).bind(officialSigner(expectedSigner)).all();
  return { builds: result.results.map(buildInfo) };
}

async function directBuild(db, raw, expectedSigner, origin) {
  const signer = officialSigner(expectedSigner);
  const url = apkSource(raw.url, origin);
  const version = int(raw.versionCode, 2);
  const row = await db.prepare("SELECT * FROM visible_apks WHERE version_code=? AND signer_sha256=?")
    .bind(version, signer).first();
  assert(row && row.url === directBuildRef(row.version_code, row.sha256), 404, "Esse APK ainda não foi conferido pela compilação oficial.");
  return { row, url };
}

export async function previewDirectApk(db, raw, expectedSigner, origin) {
  const { row, url } = await directBuild(db, raw, expectedSigner, origin);
  return { ...buildInfo(row), host: new URL(url).hostname };
}

export async function publishManualApk(db, raw, actor, expectedSigner, origin, fetcher) {
  const hosted = raw.delivery === "hosted";
  const version = int(raw.versionCode, 1);
  const file = hosted && await db.prepare(`SELECT b.* FROM built_apks b JOIN staged s ON s.code=b.version_code AND s.hash=b.sha256
    WHERE s.code=? AND b.signer_sha256=?`).bind(version,expectedSigner).first();
  assert(!hosted || file,404,"A compilação ainda não terminou.");
  const built=await db.prepare("SELECT * FROM publishable_apks WHERE version_code=? AND signer_sha256=?")
    .bind(version,officialSigner(expectedSigner)).first();
  assert(built,409,inactiveOb);
  const url = hosted ? origin+"/api/v1/apk/"+version+"/"+file.sha256 : apkSource(raw.url, origin);
  const name = hosted ? file.version_name : string(raw.versionName, 1, 50);
  const data = releaseFields({ ...raw, minVersion: 1, maxVersion: Math.max(1, version - 1) });
  const scope = raw.scope ?? 0;
  const key = (hosted ? "hosted:" : "manual:") + officialSigner(expectedSigner) + ":" +
    await publicationKey({ ...data, version, name, url, scope }, actor, raw.requestId);
  const previous = await existingPublication(db, key);
  if (previous) return { revision: previous.revision };
  const sources = await audience(db,scope,version);
  const {size,sha256} = hosted ? file : await inspectLink(fetcher,url);
  if(!hosted){
    assert(built.sha256===sha256 && built.size===size && built.version_name===name && built.signer_sha256===expectedSigner,409,"Link diferente da compilação assinada.");
  }
  const insert = db.prepare(`INSERT INTO releases(publish_key,kind,mode,title,notes,min_version,max_version,apk_version,apk_name,apk_url,apk_sha256,apk_size)
    SELECT ?,'apk','notice',?,?,1,?,?,?,?,?,? FROM publishable_apks
    WHERE version_code=? AND sha256=? AND signer_sha256=?
    ON CONFLICT(publish_key) DO NOTHING RETURNING revision`)
    .bind(key, data.title, data.notes, data.maxVersion, version, name, url, sha256, size, version, sha256, expectedSigner);
  const [result] = await db.batch([insert, audit(db, "publish", key, actor),
    db.prepare("INSERT OR IGNORE INTO audiences(publication,scope,sources) SELECT publish_key,?,? FROM releases WHERE publish_key=?")
      .bind(scope,JSON.stringify(sources),key)]);
  const release = result.results[0] ?? await existingPublication(db, key);
  assert(release, 409, inactiveOb);
  return { revision: release.revision };
}

export async function publishDirectApk(db, raw, actor, expectedSigner, origin) {
  const { row, url } = await directBuild(db, raw, expectedSigner, origin);
  const version = row.version_code;
  assert(raw.sha256 === row.sha256, 409, "A compilação mudou. Recarregue o painel.");
  const data = releaseFields({ ...raw, maxVersion: raw.maxVersion ?? version - 1 });
  assert(data.maxVersion < version, 400, "O APK novo deve ter número interno maior do que cada versão alvo.");
  const key = await publicationKey({ ...data, kind: "apk-direct", version, url, sha256: row.sha256 }, actor, raw.requestId);
  const previous = await existingPublication(db, key);
  if (previous) return { revision: previous.revision };
  // The official build stays immutable. The download URL is separate so older
  // clients never see direct offers they cannot validate.
  const insert = db.prepare(`INSERT INTO releases(publish_key,kind,mode,title,notes,min_version,max_version,commit_sha,apk_version,apk_name,apk_url,apk_sha256,apk_size)
    SELECT ?,'apk','notice',?,?,?,?,b.commit_sha,b.version_code,b.version_name,?,b.sha256,b.size
    FROM publishable_apks b WHERE b.version_code=? AND b.signer_sha256=? AND b.sha256=?
    AND NOT EXISTS (SELECT 1 FROM releases r WHERE r.kind='apk' AND r.apk_version=b.version_code)
    ON CONFLICT(publish_key) DO NOTHING RETURNING revision`).bind(
    key, data.title, data.notes, data.minVersion, data.maxVersion, url, version, expectedSigner, row.sha256,
  );
  const [result] = await db.batch([
    insert,
    audit(db, "publish", key, actor),
  ]);
  const release = result.results[0] ?? await existingPublication(db, key);
  assert(release, 409, "Essa versão não está mais disponível. Escolha outra versão.");
  return { revision: release.revision };
}

async function approvedApk(db, url, expectedSigner) {
  const canonical = apkUrl(url);
  assert(typeof expectedSigner === "string" && /^[0-9a-f]{64}$/.test(expectedSigner), 503,
    "Certificado oficial não configurado.");
  const row = await db.prepare("SELECT * FROM visible_apks WHERE url=? AND signer_sha256=?").bind(canonical, expectedSigner).first();
  assert(row, 404, "Não há APK registrado e autorizado para esse link.");
  return row;
}

export async function previewApk(db, url, expectedSigner, fetcher = fetch) {
  const row = await approvedApk(db, url, expectedSigner);
  await verifyPublishedApk(row, fetcher);
  return { versionCode: row.version_code, versionName: row.version_name, sha256: row.sha256, size: row.size, commit: row.commit_sha };
}

async function cachePublishedApk(bucket, row, fetcher) {
  assert(bucket && typeof bucket.put === "function", 503, "Armazenamento de APK do site não configurado.");
  const key = apkObjectKey(row);
  const existing = await bucket.head(key);
  if (existing?.customMetadata?.sha256 === row.sha256 && existing.size === row.size) return key;

  const response = await fetcher(row.url, {
    redirect: "follow",
    signal: AbortSignal.timeout(180_000),
    headers: { "Accept-Encoding": "identity" },
  });
  assert(response.ok && response.body, 502, "O site não conseguiu baixar o APK do GitHub.");
  let finalOrigin;
  try { finalOrigin = new URL(response.url || row.url).origin; } catch { finalOrigin = ""; }
  assert(finalOrigin === "https://release-assets.githubusercontent.com" || finalOrigin === "https://objects.githubusercontent.com",
    502, "O GitHub encaminhou o APK para uma origem não autorizada.");
  const length = response.headers.get("Content-Length");
  assert(length === null || Number(length) === row.size, 409, "O tamanho do APK baixado diverge do registro validado.");
  await bucket.put(key, response.body, {
    httpMetadata: {
      contentType: "application/vnd.android.package-archive",
      cacheControl: "private, no-store",
      contentDisposition: `attachment; filename="free-claude-code-${row.version_code}.apk"`,
    },
    customMetadata: { sha256: row.sha256, versionCode: String(row.version_code) },
  });
  const stored = await bucket.head(key);
  assert(stored && stored.size === row.size && stored.customMetadata?.sha256 === row.sha256,
    503, "O APK armazenado no site não corresponde ao arquivo validado.");
  return key;
}

export async function publishApk(db, raw, actor, expectedSigner, bucket, fetcher = fetch) {
  assert(raw && typeof raw === "object" && !Array.isArray(raw), 400, "Objeto inválido.");
  const row = await approvedApk(db, raw.url, expectedSigner);
  const version = int(row.version_code, 1);
  const data = releaseFields({ ...raw, maxVersion: raw.maxVersion ?? version - 1 });
  assert(data.maxVersion < version, 400, "O APK novo deve ter número interno maior do que cada versão alvo.");
  assert(data.minVersion < version, 400, "A versão inicial precisa ser anterior ao APK novo.");
  const key = await publicationKey({ ...data, kind: "apk", version, url: row.url, sha256: row.sha256 }, actor, raw.requestId);
  const previous = await existingPublication(db, key);
  if (previous) return { revision: previous.revision };
  const duplicate = await db.prepare("SELECT revision FROM releases WHERE kind='apk' AND apk_version=?")
    .bind(version).first();
  assert(!duplicate, 409, "Esse APK já foi publicado.");

  assert(!await db.prepare("SELECT 1 FROM r2_removals WHERE code=? AND hash=?").bind(version,row.sha256).first(),
    409, "APK apagado do R2. Gere uma nova versão.");
  assert(await db.prepare("SELECT 1 FROM publishable_apks WHERE version_code=? AND sha256=?")
    .bind(version,row.sha256).first(),409,inactiveOb);
  await verifyPublishedApk(row, fetcher);
  await cachePublishedApk(bucket, row, fetcher);
  const statement = db.prepare(`INSERT INTO releases(publish_key,kind,mode,title,notes,min_version,max_version,commit_sha,apk_version,apk_name,apk_url,apk_sha256,apk_size)
    SELECT ?,'apk','notice',?,?,?,?,commit_sha,version_code,version_name,url,sha256,size
    FROM publishable_apks WHERE version_code=? AND signer_sha256=? AND url=? ON CONFLICT(publish_key) DO NOTHING RETURNING revision`);
  const [first] = await db.batch([
    statement.bind(key, data.title, data.notes, data.minVersion, data.maxVersion, version, expectedSigner, row.url),
    audit(db, "publish", key, actor),
  ]);
  const release = first.results[0] ?? await existingPublication(db, key);
  assert(release, 409, inactiveOb);
  return { revision: release.revision };
}

export async function retract(db, revision, actor, bucket) {
  const key = crypto.randomUUID();
  const [result] = await db.batch([
    db.prepare("UPDATE releases SET removed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),remove_key=? WHERE revision=? AND kind='apk' AND removed_at IS NULL RETURNING revision").bind(key, revision),
    audit(db, "remove", key, actor),
  ]);
  if (!result.results.length) {
    const row = await db.prepare("SELECT revision FROM releases WHERE revision=? AND kind='apk'").bind(revision).first();
    assert(row, 404, "Atualização não encontrada.");
  }
  const row = await db.prepare(`SELECT r.apk_version,r.apk_sha256 FROM releases r
    JOIN built_apks b ON b.version_code=r.apk_version AND b.url=r.apk_url AND r.publish_key NOT GLOB 'manual:*' AND r.publish_key NOT GLOB 'hosted:*'
    WHERE r.revision=? AND r.kind='apk'`)
    .bind(revision).first();
  if (row && bucket?.delete) await bucket.delete(apkObjectKey({ version_code: row.apk_version, sha256: row.apk_sha256 }));
  return { removed: true };
}

export async function purgeReleases(db, raw) {
  const revisions = raw?.revisions;
  assert(Array.isArray(revisions) && revisions.length >= 1 && revisions.length <= 5 &&
    new Set(revisions).size === revisions.length, 400, "Selecione de uma a cinco publicações distintas.");
  revisions.forEach(value => int(value, 1));
  // All statements share the same eligibility check within a single D1 transaction.
  const batch = `WITH eligible AS MATERIALIZED (
    SELECT revision,publish_key,apk_version,apk_sha256 FROM releases
    WHERE kind='apk' AND removed_at IS NOT NULL AND apk_url IS NULL
      AND revision IN (SELECT value FROM json_each(?))
  ), chosen AS (
    SELECT * FROM eligible WHERE (SELECT count(*) FROM eligible)=?
  ) `;
  const scoped = sql => db.prepare(batch+sql).bind(JSON.stringify(revisions),revisions.length);
  const [, , , result] = await db.batch([
    // Keep only the installed version's identity, not its publication or offer.
    scoped(`INSERT INTO release_identities (code,hash,revision)
      SELECT apk_version,apk_sha256,revision FROM chosen
      WHERE apk_version>0 AND apk_sha256 IS NOT NULL
      ON CONFLICT(code,hash) DO UPDATE SET revision=max(release_identities.revision,excluded.revision)`),
    scoped("DELETE FROM audiences WHERE publication IN (SELECT publish_key FROM chosen)"),
    scoped("DELETE FROM release_audit WHERE revision IN (SELECT revision FROM chosen)"),
    scoped("DELETE FROM releases WHERE revision IN (SELECT revision FROM chosen) RETURNING revision"),
  ]);
  assert(result.results.length === revisions.length, 409, "A seleção mudou. Só publicações com o link excluído podem ser apagadas.");
  return { purged: result.results.map(row => row.revision) };
}

const publicRow = row => ({ revision: row.revision, kind: "apk", title: row.title, notes: row.notes,
  createdAt: row.created_at, versionCode: row.apk_version, versionName: row.apk_name });

export async function publicList(db, before = null) {
  const [all, latest] = await Promise.all([
    db.prepare("SELECT * FROM releases WHERE kind='apk' AND removed_at IS NULL AND NOT EXISTS(SELECT 1 FROM ob_policy o WHERE o.code=releases.apk_version AND o.hash=releases.apk_sha256 AND o.state<>'active') AND (? IS NULL OR revision < ?) ORDER BY revision DESC LIMIT 51")
      .bind(before, before).all(),
    db.prepare("SELECT * FROM releases WHERE kind='apk' AND removed_at IS NULL AND NOT EXISTS(SELECT 1 FROM ob_policy o WHERE o.code=releases.apk_version AND o.hash=releases.apk_sha256 AND o.state<>'active') ORDER BY apk_version DESC,revision DESC LIMIT 1").first(),
  ]);
  const releases = all.results.slice(0, 50).map(publicRow);
  return { releases, latestApk: latest ? publicRow(latest) : null,
    nextBefore: all.results.length > 50 ? releases.at(-1).revision : null };
}

export async function publicUpdate(db, version, expectedSigner, origin, protocol = 3, clientRevision = 0, hash = "") {
  const apk = typeof expectedSigner === "string" && /^[0-9a-f]{64}$/.test(expectedSigner)
    ? await db.prepare(`SELECT r.*, CASE WHEN b.url<>r.apk_url THEN r.apk_url END AS direct_url
      FROM releases r JOIN built_apks b ON b.version_code=r.apk_version
        AND b.sha256=r.apk_sha256 AND b.size=r.apk_size AND b.version_name=r.apk_name
      WHERE r.publish_key NOT GLOB 'manual:*' AND r.publish_key NOT GLOB 'hosted:*' AND r.kind='apk' AND r.removed_at IS NULL AND NOT EXISTS(SELECT 1 FROM ob_policy o WHERE o.code=r.apk_version AND o.hash=r.apk_sha256 AND o.state<>'active') AND ? BETWEEN r.min_version AND r.max_version
        AND r.apk_version > ? AND b.signer_sha256=? AND (b.url=r.apk_url OR (? >= 4 AND b.url=('urn:fcc:build:' || b.version_code || ':' || b.sha256)))
      UNION ALL
      SELECT r.*, r.apk_url AS direct_url FROM releases r
      LEFT JOIN audiences a ON a.publication=r.publish_key
      WHERE r.kind='apk' AND r.removed_at IS NULL AND NOT EXISTS(SELECT 1 FROM ob_policy o WHERE o.code=r.apk_version AND o.hash=r.apk_sha256 AND o.state<>'active') AND ((instr(r.publish_key,?)=1 AND ? >= 4) OR (instr(r.publish_key,?)=1 AND ? >= 3)) AND r.apk_version > ?
      AND (coalesce(a.scope,0)=0 OR EXISTS(SELECT 1 FROM json_each(a.sources) j
        WHERE json_extract(j.value,'$.code')=? AND json_extract(j.value,'$.hash')=?))
      ORDER BY apk_version DESC,revision DESC LIMIT 1`)
      .bind(version, version, expectedSigner, protocol, `manual:${expectedSigner}:`, protocol, `hosted:${expectedSigner}:`, protocol, version, version, hash).first()
    : null;
  const timestamp = Math.floor(Date.now() / 1000);
  return {
    schema: protocol,
    issuedAt: timestamp,
    expiresAt: timestamp + 300,
    forVersionCode: version,
    apk: apk ? {
      versionCode: apk.apk_version,
      versionName: apk.apk_name,
      title: apk.title,
      notes: apk.notes,
      url: apk.direct_url ?? (protocol >= 3 ? `${origin}/api/v1/apk/${apk.apk_version}/${apk.apk_sha256}` : apk.apk_url),
      sha256: apk.apk_sha256,
      size: apk.apk_size,
      signerSha256: expectedSigner,
    } : null,
    content: protocol === 2 ? {
      revision: clientRevision + 1,
      mode: "silent",
      title: "",
      notes: "",
      files: [],
      withdrawn: LEGACY_CONTENT_PATHS.map(path => ({ path, revision: clientRevision + 1 })),
    } : null,
  };
}

export async function readPublishedApk(db, bucket, version, sha) {
  const row = await db.prepare(`SELECT r.apk_version,r.apk_sha256,r.apk_size FROM releases r
    JOIN built_apks b ON b.version_code=r.apk_version AND b.url=r.apk_url AND r.publish_key NOT GLOB 'manual:*' AND r.publish_key NOT GLOB 'hosted:*'
    WHERE r.kind='apk' AND r.removed_at IS NULL AND NOT EXISTS(SELECT 1 FROM ob_policy o WHERE o.code=r.apk_version AND o.hash=r.apk_sha256 AND o.state<>'active') AND r.apk_version=? AND r.apk_sha256=?`)
    .bind(version, sha).first();
  assert(row, 404, "APK não encontrado.");
  const object = await bucket?.get(apkObjectKey({ version_code: row.apk_version, sha256: row.apk_sha256 }));
  assert(object && object.size === row.apk_size && object.customMetadata?.sha256 === row.apk_sha256,
    404, "APK não encontrado.");
  return object;
}
