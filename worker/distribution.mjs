import {sign} from "node:crypto";
import {assert, int, string, enc, base64url, HttpError, apkInput, safeHash} from "./policy.mjs";
import {verifiedBuild} from "./build-proof.mjs";

const initialized = new WeakMap();
export async function setup(db) {
  if (!initialized.has(db)) {
    const sql = [
      "CREATE TABLE IF NOT EXISTS staged (code INTEGER PRIMARY KEY, hash TEXT NOT NULL, parts INTEGER NOT NULL, ready INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS audiences (publication TEXT PRIMARY KEY, scope INTEGER NOT NULL, sources TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS release_identities (code INTEGER NOT NULL, hash TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(code,hash))",
      "CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, code INTEGER NOT NULL, hash TEXT NOT NULL, public_key TEXT NOT NULL, seen INTEGER NOT NULL, signed INTEGER NOT NULL, expires INTEGER NOT NULL)",
      "CREATE INDEX IF NOT EXISTS device_seen ON devices(seen DESC,id)",
      "CREATE TABLE IF NOT EXISTS jobs (code INTEGER PRIMARY KEY, name TEXT NOT NULL, run TEXT, created INTEGER NOT NULL)",
    ];
    initialized.set(db, db.batch(sql.map(s => db.prepare(s))).catch(e => {initialized.delete(db); throw e;}));
  }
  await initialized.get(db);
}

const repo = "https://api.github.com/repos/Jonathha/free-claude-code";
const headers = token => ({"User-Agent":"FCC-Releases", Accept:"application/vnd.github+json",
  "X-GitHub-Api-Version":"2026-03-10", Authorization:"Bearer "+token, "Content-Type":"application/json"});
let cached, workflowCheck;
export const connected = env => !!(env.GITHUB_APP_ID && env.GITHUB_INSTALLATION_ID && env.GITHUB_APP_KEY);
async function access(env, fetcher) {
  assert(connected(env),503,"Configure o GitHub App no Worker para gerar APKs.");
  const now = Math.floor(Date.now()/1000);
  const identity = env.GITHUB_APP_ID + ":" + env.GITHUB_INSTALLATION_ID;
  if (cached?.id === identity && cached.until > now) return cached.token;
  const part = obj => base64url(enc.encode(JSON.stringify(obj)));
  const jwt = part({alg:"RS256",typ:"JWT"})+"."+part({iat:now-60,exp:now+480,iss:env.GITHUB_APP_ID});
  const pem = env.GITHUB_APP_KEY.trim().replace(/\\n/g,"\n");
  const signingKey = pem.startsWith("-----BEGIN") ? pem : "-----BEGIN PRIVATE KEY-----\n"+pem.replace(/-/g,"+").replace(/_/g,"/").padEnd(Math.ceil(pem.length/4)*4,"=")+"\n-----END PRIVATE KEY-----";
  let signature;
  try { signature = sign("RSA-SHA256",enc.encode(jwt),signingKey); }
  catch { throw new HttpError(503,"Confira a chave privada do GitHub App no Worker."); }
  const res = await fetcher("https://api.github.com/app/installations/"+encodeURIComponent(env.GITHUB_INSTALLATION_ID)+"/access_tokens",
    {method:"POST",headers:headers(jwt+"."+base64url(signature)),redirect:"error",
      body:JSON.stringify({repositories:["free-claude-code"],permissions:{actions:"write"}})});
  assert(res.ok,502,"Confira a instalação e as permissões do GitHub App.");
  const {token} = await res.json();
  assert(token,502,"A instalação não retornou acesso.");
  cached = {token,until:now+3000,id:identity};
  return token;
}

export async function dispatch(env, body, fetcher) {
  const code = int(body.versionCode,2,999999999), name = string(body.versionName,1,50);
  const db = env.DB;
  assert(!await db.prepare("SELECT 1 FROM built_apks WHERE version_code=?").bind(code).first(),409,"Este código já tem um APK assinado. Escolha outro.");
  const token = await access(env,fetcher);
  const lock = await db.prepare("INSERT OR IGNORE INTO jobs(code,name,created) VALUES (?,?,unixepoch()) RETURNING code").bind(code,name).first();
  assert(lock,409,"Já existe uma solicitação para este código. Atualize a lista.");
  const result = await fetcher(repo+"/actions/workflows/git-runtime.yml/dispatches",{
    method:"POST",headers:headers(token),redirect:"error",
    body:JSON.stringify({ref:"main",inputs:{build_release:"true",release_version_code:String(code),release_version_name:name}})});
  if (!result.ok) {
    await db.prepare("DELETE FROM jobs WHERE code=? AND run IS NULL").bind(code).all();
    const github = result.status===422 ? await result.json().catch(()=>null) : null;
    const detail = typeof github?.message==="string"
      ? github.message.split(token).join("[oculto]").replace(/\s+/g," ").trim().slice(0,240) : "";
    throw new HttpError(502,"O GitHub recusou a compilação (HTTP "+result.status+")."+(detail ? " "+detail : ""));
  }
  const id = result.status === 204 ? null : (await result.json()).workflow_run_id;
  if (id) await db.prepare("UPDATE jobs SET run=? WHERE code=?").bind(String(id),code).all();
  return {requested:true,run:id??null};
}

export async function builds(env,fetcher) {
  const db = env.DB;
  const {results:files} = await db.prepare(`SELECT s.code,s.hash,s.ready,b.version_name AS name,b.size,
    EXISTS(SELECT 1 FROM releases r WHERE r.apk_version=s.code AND r.apk_sha256=s.hash AND r.removed_at IS NULL AND r.publish_key GLOB 'hosted:*') AS live
    FROM staged s JOIN built_apks b ON b.version_code=s.code AND b.sha256=s.hash ORDER BY s.code DESC`).all();
  const {results:jobs} = await db.prepare("SELECT * FROM jobs ORDER BY created DESC LIMIT 20").all();
  const configured = connected(env);
  let error;
  if (configured) {
    try {
      const token = await access(env,fetcher);
      if (jobs.length || workflowCheck?.token!==token || workflowCheck.until<=Date.now()) {
        const response = await fetcher(repo+"/actions/workflows/git-runtime.yml/runs?event=workflow_dispatch&branch=main&per_page="+(jobs.length?100:1),
          {headers:headers(token),redirect:"error"});
        assert(response.ok,502,"Falha na consulta.");
        const runs = (await response.json()).workflow_runs;
        assert(Array.isArray(runs),502,"Resposta do GitHub inválida.");
        workflowCheck = {token,until:Date.now()+60000};
        for (const job of jobs) {
          const run = runs.find(r => job.run ? String(r.id)===job.run : r.display_title==="FCC release "+job.code && Date.parse(r.created_at)>=job.created*1000-5000);
          job.status = run?.conclusion ?? run?.status ?? "unknown";
          if (run?.status==="completed" || (!run && Date.now()/1000-job.created>21600)) {
            await db.prepare("DELETE FROM jobs WHERE code=? AND created=?").bind(job.code,job.created).all();
          }
        }
      }
    } catch {workflowCheck=undefined;error="Não foi possível consultar o GitHub App.";}
  }
  return {files,jobs,connected:configured&&!error,error};
}

const chunkSize = 32*1024*1024;
const object = (hash,index) => "releases/"+hash+"/"+index;
export async function receivePart(req,env,index) {
  let proof;
  try { proof=JSON.parse(req.headers.get("X-Build-Proof")||"null"); }
  catch { throw new HttpError(400,"Metadados de compilação inválidos."); }
  const raw = await verifiedBuild(proof,env.APK_BUILD_PUBLIC_KEY);
  const apk = apkInput(raw,env.APK_CERT_SHA256,()=>null);
  const parts = Math.ceil(apk.size/chunkSize);
  assert(Array.isArray(raw.parts) && raw.parts.length===parts && index<parts,400,"Partes inválidas.");
  const hash = safeHash(raw.parts[index]);
  const size = Math.min(chunkSize,apk.size-index*chunkSize);
  assert(req.body && Number(req.headers.get("Content-Length"))===size,400,"Tamanho incorreto.");
  const file = await env.APK_STORE.put(object(apk.sha256,index),req.body,{sha256:hash});
  assert(file?.size===size,502,"Falha ao salvar a parte.");
  return {received:index};
}

export async function finishUpload(env,apk,parts) {
  assert(Array.isArray(parts) && parts.length===Math.ceil(apk.size/chunkSize),400,"Quantidade de partes inválida.");
  for (const [index,hash] of parts.entries()) {
    const file=await env.APK_STORE.head(object(apk.sha256,index));
    assert(file?.checksums?.sha256 && Array.from(new Uint8Array(file.checksums.sha256),x=>x.toString(16).padStart(2,"0")).join("")===safeHash(hash),409,"Envio incompleto.");
  }
  await env.DB.prepare("INSERT OR REPLACE INTO staged(code,hash,parts,ready) VALUES (?,?,?,unixepoch())")
    .bind(apk.versionCode,apk.sha256,parts.length).all();
}

export async function stagedFile(env,code,hash,admin=false,sourceCode=0,source="") {
  const row=await env.DB.prepare(`SELECT s.parts,b.size FROM staged s JOIN built_apks b ON b.version_code=s.code AND b.sha256=s.hash
    WHERE s.code=? AND s.hash=? AND (? OR EXISTS(SELECT 1 FROM releases r LEFT JOIN audiences a ON a.publication=r.publish_key
    WHERE r.apk_version=s.code AND r.apk_sha256=s.hash AND r.removed_at IS NULL AND r.publish_key GLOB 'hosted:*'
    AND (coalesce(a.scope,0)=0 OR EXISTS(SELECT 1 FROM json_each(a.sources) j
      WHERE json_extract(j.value,'$.code')=? AND json_extract(j.value,'$.hash')=?))))`).bind(code,hash,admin?1:0,sourceCode,source).first();
  if (!row) return null;
  let index=0,reader;
  const body=new ReadableStream({
    async pull(controller) {
      while (index<row.parts || reader) {
        if (!reader) reader=(await env.APK_STORE.get(object(hash,index++))).body.getReader();
        const {value,done}=await reader.read();
        if (!done) {controller.enqueue(value);return;}
        reader=null;
      }
      controller.close();
    },
    cancel(reason){return reader?.cancel(reason);}
  });
  return {size:row.size,body};
}

export async function audience(db,scope,version) {
  assert([0,1,3].includes(scope),400,"Público inválido.");
  if (!scope) return [];
  const {results}=await db.prepare(`SELECT apk_version AS code,apk_sha256 AS hash FROM
    (SELECT apk_version,apk_sha256,row_number() OVER (PARTITION BY apk_version ORDER BY revision DESC) AS pos
    FROM (
      SELECT apk_version,apk_sha256,revision FROM releases WHERE kind='apk'
      UNION ALL SELECT code,hash,revision FROM release_identities
    ) WHERE apk_version<? AND apk_sha256 IS NOT NULL)
    WHERE pos=1 ORDER BY apk_version DESC LIMIT ?`).bind(version,scope).all();
  assert(results.length,409,"Não há versão anterior registrada para esse público.");
  return results;
}

export async function changeRelease(db,revision,action,actor) {
  const row=await db.prepare("SELECT * FROM releases WHERE revision=? AND kind='apk'").bind(revision).first();
  assert(row && (action==="delete" || /^(hosted|manual):/.test(row.publish_key)),404,"Publicação indisponível.");
  assert(["pause","resume","delete"].includes(action),400,"Ação inválida.");
  const sql=action==="delete" ? "UPDATE releases SET apk_url=NULL,removed_at=COALESCE(removed_at,datetime('now'))" :
    action==="pause" ? "UPDATE releases SET removed_at=datetime('now')" : "UPDATE releases SET removed_at=NULL";
  const [updated]=await db.batch([
    db.prepare(sql+" WHERE revision=? AND apk_url IS NOT NULL RETURNING revision").bind(revision),
    db.prepare("INSERT INTO release_audit(revision,action,actor) SELECT revision,?,? FROM releases WHERE revision=?").bind(action==="resume"?"publish":"remove",actor,revision)
  ]);
  assert(updated.results.length,409,"O link já foi excluído.");
  return {ok:true};
}
