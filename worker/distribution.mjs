import {cloudSchema} from "./cloud.mjs";
import {apkSource,inspectLink} from "./apk-source.mjs";
import {sign} from "node:crypto";
import {assert, int, string, enc, base64url, HttpError, apkInput, safeHash} from "./policy.mjs";
import {verifiedBuild} from "./build-proof.mjs";

import {schema,recordRun,storedRelease} from "./operations.mjs";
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
      ...cloudSchema,
      ...schema
    ];
    initialized.set(db, db.batch(sql.map(s => db.prepare(s))).catch(e => {initialized.delete(db); throw e;}));
  }
  await initialized.get(db);
}

const repo = "https://api.github.com/repos/Jonathha/free-claude-code";
const headers = token => ({"User-Agent":"FCC-Releases", Accept:"application/vnd.github+json",
  "X-GitHub-Api-Version":"2026-03-10", Authorization:"Bearer "+token, "Content-Type":"application/json"});
let cached;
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

// D1 limits compound SELECTs to five terms; compare individual maxima instead.
const nextCode=`max(1,
  coalesce((SELECT max(code) FROM jobs),1),
  coalesce((SELECT max(version_code) FROM built_apks),1),
  coalesce((SELECT max(apk_version) FROM releases),1),
  coalesce((SELECT max(code) FROM release_identities),1),
  coalesce((SELECT max(code) FROM devices),1)
)+1`;
const versionLimit=999999999;
const nextVersionCode=async db=>(await db.prepare("SELECT "+nextCode+" code").first()).code;

export async function dispatch(env, body, fetcher) {
  const mode=body.versionMode, method=body.method??"r2",db=env.DB;
  assert(body.runTests===undefined || typeof body.runTests==="boolean",400,"Opção de testes inválida.");
  const runTests=body.runTests===true?"true":"false";
  assert(mode===undefined || mode==="auto" || mode==="manual",400,"Modo de versão inválido.");
  assert(method==="r2",400,"Novas compilações são enviadas apenas ao R2. Atualize o painel.");
  const next=await nextVersionCode(db);
  assert(next<=versionLimit,409,"Não há um código Android maior disponível.");
  const code=int(mode==="auto"?next:mode==="manual"?body.versionCode:body.versionCode??next,next,versionLimit);
  const name=string(mode==="auto"?String(code):mode==="manual"?body.versionName:body.ob??body.versionName,1,50);
  const ob=mode?string(body.ob??"OB "+code,1,50):name;
  assert(!/[\r\n\t]/.test(name+ob),400,"Nome ou versão inválida.");
  const detail=ob===name?null:JSON.stringify({ob});
  const token = await access(env,fetcher);
  const [lock]=await db.batch([
    db.prepare(`INSERT OR IGNORE INTO jobs(code,name,created)
      SELECT ?,?,unixepoch() WHERE ?>=(${nextCode}) RETURNING code`).bind(code,name,code),
    db.prepare(`INSERT OR IGNORE INTO build_events
      SELECT ?,?,'queued',?,0 WHERE EXISTS(SELECT 1 FROM jobs WHERE code=?)`).bind(code,method,detail,code)
  ]);
  assert(lock.results.length,409,"O próximo código mudou. Confira o valor atualizado antes de tentar novamente.");
  let result;
  try { result = await fetcher(repo+"/actions/workflows/git-runtime.yml/dispatches",{
    method:"POST",headers:headers(token),redirect:"error",
    body:JSON.stringify({ref:"main",inputs:{build_release:"true",release_version_code:String(code),release_version_name:name,delivery:method,run_tests:runTests,run_updater_tests:runTests}})});
  } catch {
    await db.prepare("UPDATE build_events SET status='unknown' WHERE code=? AND status='queued'").bind(code).all();
    throw new HttpError(502,"Envio sem confirmação. Consulte a execução antes de gerar outro APK.");
  }
  if (!result.ok) {
    await db.prepare("UPDATE build_events SET status='failure' WHERE code=?").bind(code).all();
    const github = result.status===422 ? await result.json().catch(()=>null) : null;
    const detail = typeof github?.message==="string"
      ? github.message.split(token).join("[oculto]").replace(/\s+/g," ").trim().slice(0,240) : "";
    throw new HttpError(502,"O GitHub recusou a compilação (HTTP "+result.status+")."+(detail ? " "+detail : ""));
  }
  const id = result.status === 204 ? null : (await result.json()).workflow_run_id;
  if (id) await db.prepare("UPDATE jobs SET run=? WHERE code=?").bind(String(id),code).all();
  return {requested:true,run:id??null,code};
}

export async function builds(env,fetcher,sync=false) {
  const db = env.DB;
  const {results:files} = await db.prepare(`SELECT s.code,s.hash,s.ready,b.version_name AS name,b.size,
    o.name AS ob,coalesce(o.state,'active') AS state,
    EXISTS(SELECT 1 FROM releases r WHERE r.apk_version=s.code AND r.apk_sha256=s.hash AND r.removed_at IS NULL AND r.publish_key GLOB 'hosted:*' AND NOT EXISTS(SELECT 1 FROM ob_policy o WHERE o.code=s.code AND o.hash=s.hash AND o.state<>'active')) AS live
    FROM staged s JOIN visible_apks b ON b.version_code=s.code AND b.sha256=s.hash
    LEFT JOIN ob_policy o ON o.code=s.code AND o.hash=s.hash
    ORDER BY s.code DESC`).all();
  const {results:jobs} = await db.prepare(`SELECT j.*,e.method,e.status,
      json_extract(o.metadata,'$.location') location,json_extract(e.detail,'$.ob') ob
    FROM jobs j LEFT JOIN build_events e USING(code)
    LEFT JOIN built_apks b ON b.version_code=j.code
    LEFT JOIN ob_policy o ON o.code=j.code AND e.method='external' AND o.hash=b.sha256
    WHERE NOT EXISTS(SELECT 1 FROM removed_obs x WHERE x.code=j.code AND x.hash=b.sha256)
    ORDER BY j.code DESC LIMIT 30`).all();
  const {results:eligible}=await db.prepare(`SELECT b.version_code code,b.sha256 hash,b.version_name name,coalesce(o.name,b.version_name) ob
    FROM publishable_apks b LEFT JOIN ob_policy o ON o.code=b.version_code AND o.hash=b.sha256
    WHERE b.signer_sha256=? AND b.version_code>1 ORDER BY b.version_code DESC`).bind(env.APK_CERT_SHA256??"").all();
  const configured = connected(env);
  let error;
  const pending=jobs.filter(j=>!files.some(f=>f.code===j.code)&&(!j.status||["unknown","queued","requested","in_progress","waiting","pending"].includes(j.status)));
  if (configured && sync && pending.length) {
    try {
      const token = await access(env,fetcher);
      const response = await fetcher(repo+"/actions/workflows/git-runtime.yml/runs?event=workflow_dispatch&branch=main&per_page=100",
        {headers:headers(token),redirect:"error"});
      assert(response.ok,502,"Falha na consulta.");
      const runs = (await response.json()).workflow_runs;
      assert(Array.isArray(runs),502,"Resposta do GitHub inválida.");
      for (const job of pending) {
        const run = runs.find(r => job.run ? String(r.id)===job.run : r.display_title==="FCC release "+job.code && Date.parse(r.created_at)>=job.created*1000-5000);
        if(run){
          const state=await recordRun(db,job.code,run);
          if(state)Object.assign(job,state);
        }
      }
    } catch {error="Não foi possível consultar o GitHub App.";}
  }
  return {files,jobs,eligible,connected:configured,error,nextVersionCode:await nextVersionCode(db)};
}

const chunkSize = 32*1024*1024;
const object = (hash,index) => "releases/"+hash+"/"+index;
async function removed(db,hash){
  return db.prepare("SELECT 1 FROM r2_removals WHERE hash=? AND parts>0").bind(hash).first();
}

// Seal D1 first. In case of a timeout the recorded object keys remain available
// for a retry, while no publication or private download can reach missing parts.
export async function removeR2(env,body,actor){
  const db=env.DB, bucket=env.APK_STORE;
  const code=int(body?.code,1), hash=safeHash(body?.hash);
  assert(bucket?.delete && bucket.head,503,"Armazenamento indisponível.");
  const match=`apk_version=? AND apk_sha256=? AND ${storedRelease("releases")}
    AND EXISTS(SELECT 1 FROM r2_removals d WHERE d.code=releases.apk_version AND d.hash=releases.apk_sha256)`;
  const results=await db.batch([
    db.prepare(`INSERT OR IGNORE INTO r2_removals(code,hash,parts,actor,requested)
      SELECT b.version_code,b.sha256,coalesce(s.parts,0),?,unixepoch()
      FROM built_apks b LEFT JOIN staged s ON s.code=b.version_code AND s.hash=b.sha256
      WHERE b.version_code=? AND b.sha256=? AND (s.parts BETWEEN 1 AND 8 OR EXISTS(
        SELECT 1 FROM releases r WHERE r.apk_version=b.version_code AND r.apk_sha256=b.sha256
        AND r.removed_at IS NULL AND ${storedRelease("r")}))
      AND NOT EXISTS(SELECT 1 FROM staged other WHERE other.hash=b.sha256 AND other.code<>b.version_code)`)
      .bind(actor,code,hash),
    db.prepare(`INSERT INTO release_audit(revision,action,actor)
      SELECT revision,'remove',? FROM releases WHERE apk_url IS NOT NULL AND ${match}`).bind(actor,code,hash),
    db.prepare(`UPDATE releases SET removed_at=coalesce(removed_at,datetime('now')),apk_url=NULL
      WHERE ${match}`).bind(code,hash),
    db.prepare(`DELETE FROM staged WHERE code=? AND hash=? AND EXISTS(
      SELECT 1 FROM r2_removals WHERE code=? AND hash=?)`).bind(code,hash,code,hash),
    db.prepare(`UPDATE build_events SET status='deleting' WHERE code=? AND method='r2'
      AND EXISTS(SELECT 1 FROM r2_removals WHERE code=? AND hash=? AND finished IS NULL)`).bind(code,code,hash),
    db.prepare("SELECT parts,finished FROM r2_removals WHERE code=? AND hash=?").bind(code,hash)
  ]);
  const row=results.at(-1).results[0];
  assert(row,409,"APK não encontrado no R2 ou compartilhado com outra versão. Atualize a lista.");
  if(row.finished!==null)return {deleted:true};
  const keys=row.parts?Array.from({length:row.parts},(_,i)=>object(hash,i)):[`apks/${code}/${hash}.apk`];
  try {
    for(const key of keys)await bucket.delete(key);
    for(const key of keys)if(await bucket.head(key))throw new Error();
    await db.batch([
      db.prepare("UPDATE r2_removals SET finished=unixepoch() WHERE code=? AND hash=? AND finished IS NULL").bind(code,hash),
      db.prepare("UPDATE build_events SET status='deleted' WHERE code=? AND method='r2'").bind(code)
    ]);
  } catch {
    throw new HttpError(503,"Distribuição interrompida. Exclusão pendente no R2. Tente novamente em OB das Versões.");
  }
  return {deleted:true};
}

export async function receivePart(req,env,index) {
  let proof;
  try { proof=JSON.parse(req.headers.get("X-Build-Proof")||"null"); }
  catch { throw new HttpError(400,"Metadados de compilação inválidos."); }
  const raw = await verifiedBuild(proof,env.APK_BUILD_PUBLIC_KEY);
  const apk = apkInput(raw,env.APK_CERT_SHA256,()=>null);
  assert(!await removed(env.DB,apk.sha256),409,"APK excluído do R2.");
  const parts = Math.ceil(apk.size/chunkSize);
  assert(Array.isArray(raw.parts) && raw.parts.length===parts && index<parts,400,"Partes inválidas.");
  const hash = safeHash(raw.parts[index]);
  const size = Math.min(chunkSize,apk.size-index*chunkSize);
  const length=req.headers.get("Content-Length");
  assert(req.body && (length===null || Number(length)===size),400,"Tamanho incorreto.");
  assert(env.APK_STORE,503,"Bucket APK_STORE indisponível.");
  // R2 requires a known length even when the incoming request is chunked.
  const fixed=length===null ? new FixedLengthStream(size) : null;
  let file;
  try{
    const write=env.APK_STORE.put(object(apk.sha256,index),fixed?.readable??req.body,{sha256:hash});
    [file]=await Promise.all([write,fixed && req.body.pipeTo(fixed.writable)]);
  }catch{
    throw new HttpError(502,"R2 não confirmou a parte "+index+". Confira o tamanho, o SHA-256 e o bucket.");
  }
  assert(file?.size===size,502,"Falha ao salvar a parte.");
  if(await removed(env.DB,apk.sha256)){
    await env.APK_STORE.delete(object(apk.sha256,index));
    throw new HttpError(409,"APK excluído do R2.");
  }
  return {received:index};
}

export async function finishUpload(env,apk,parts) {
  assert(Array.isArray(parts) && parts.length===Math.ceil(apk.size/chunkSize),400,"Quantidade de partes inválida.");
  for (const [index,hash] of parts.entries()) {
    const file=await env.APK_STORE.head(object(apk.sha256,index));
    assert(file?.size===Math.min(chunkSize,apk.size-index*chunkSize) && file?.checksums?.sha256 && Array.from(new Uint8Array(file.checksums.sha256),x=>x.toString(16).padStart(2,"0")).join("")===safeHash(hash),409,"Envio incompleto.");
  }

}

export async function stagedFile(env,code,hash,admin=false,sourceCode=0,source="",offset=0) {
  const row=await env.DB.prepare(`SELECT s.parts,b.size FROM staged s JOIN built_apks b ON b.version_code=s.code AND b.sha256=s.hash
    WHERE s.code=? AND s.hash=? AND (? OR EXISTS(SELECT 1 FROM releases r LEFT JOIN audiences a ON a.publication=r.publish_key
    WHERE r.apk_version=s.code AND r.apk_sha256=s.hash AND r.removed_at IS NULL AND r.publish_key GLOB 'hosted:*'
    AND (coalesce(a.scope,0)=0 OR EXISTS(SELECT 1 FROM json_each(a.sources) j
      WHERE json_extract(j.value,'$.code')=? AND json_extract(j.value,'$.hash')=?))))`).bind(code,hash,admin?1:0,sourceCode,source).first();
  if (!row) return null;
  const first=Math.floor(offset/chunkSize);
  let index=first,reader;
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
  },{highWaterMark:0});
  return {size:row.size,body,offset:first*chunkSize};
}

export async function audience(db,scope,version) {
  assert([0,1,3].includes(scope),400,"Público inválido.");
  if (!scope) return [];
  const {results}=await db.prepare(`SELECT apk_version AS code,apk_sha256 AS hash FROM
    (SELECT apk_version,apk_sha256,row_number() OVER (PARTITION BY apk_version ORDER BY revision DESC) AS pos
    FROM (
      SELECT apk_version,apk_sha256,revision FROM releases WHERE kind='apk'
      UNION ALL SELECT code,hash,revision FROM release_identities
    ) candidates WHERE apk_version<? AND apk_sha256 IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM removed_obs x WHERE x.code=candidates.apk_version AND x.hash=candidates.apk_sha256))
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
  const guard=action==="resume" ? ` AND NOT EXISTS(SELECT 1 FROM ob_policy
    WHERE code=releases.apk_version AND hash=releases.apk_sha256
      AND (state<>'active' OR json_extract(metadata,'$.removedAt') IS NOT NULL))` : "";
  const [updated]=await db.batch([
    db.prepare(sql+" WHERE revision=? AND apk_url IS NOT NULL"+guard+" RETURNING revision").bind(revision),
    db.prepare("INSERT INTO release_audit(revision,action,actor) SELECT revision,?,? FROM releases WHERE revision=? AND changes()>0").bind(action==="resume"?"publish":"remove",actor,revision)
  ]);
  assert(updated.results.length,409,row.apk_url?"A OB precisa estar ativa para retomar a distribuição.":"O link já foi excluído.");
  return {ok:true};
}


export async function registerArtifact(env,apk,raw,url=null,fetcher=fetch){
  const db=env.DB, code=apk.versionCode;
  const job=await db.prepare("SELECT name,method,status,json_extract(detail,'$.ob') ob FROM jobs JOIN build_events USING(code) WHERE code=?").bind(code).first();
  const method=raw.delivery||"r2";
  assert(["external","r2"].includes(method) && (!job || job.name===apk.versionName && job.method===method),409,"A prova difere da solicitação.");
  if(method==="external"){
    assert(job,409,"Compilação desconhecida.");
    if(!url){
      await db.prepare("UPDATE build_events SET status='link',detail=?,updated=unixepoch()*1000 WHERE code=? AND status<>'ready'")
        .bind(JSON.stringify({apk,raw}),code).all();
      return {waitingForLink:true};
    }
    const link=await inspectLink(fetcher,url);
    assert(link.size===apk.size && link.sha256===apk.sha256,409,"O arquivo não corresponde ao APK assinado.");
  }else {
    assert(!await removed(db,apk.sha256),409,"APK excluído do R2.");
    await finishUpload(env,apk,raw.parts);
  }

  // D1 rolls back the whole batch on a conflicting version (NOT NULL constraint).
  const statements=[db.prepare(`INSERT INTO built_apks(version_code,version_name,url,sha256,size,signer_sha256,commit_sha)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(version_code) DO UPDATE SET sha256=CASE WHEN
    sha256=excluded.sha256 AND version_name=excluded.version_name AND url=excluded.url AND size=excluded.size
    AND signer_sha256=excluded.signer_sha256 AND commit_sha=excluded.commit_sha THEN sha256 ELSE NULL END`)
    .bind(code,apk.versionName,apk.url,apk.sha256,apk.size,apk.signer,apk.commit)];
  if(!url)statements.push(db.prepare("INSERT OR IGNORE INTO staged VALUES(?,?,?,unixepoch())").bind(code,apk.sha256,raw.parts.length));
  statements.push(db.prepare(`INSERT INTO ob_policy(code,hash,name,metadata) VALUES(?,?,?,?)
    ON CONFLICT(code,hash) DO UPDATE SET name=excluded.name,metadata=excluded.metadata
    WHERE ob_policy.state='pending' AND ob_policy.metadata='{}'`)
    .bind(code,apk.sha256,job?.ob??apk.versionName,JSON.stringify({method,contract:raw.cloudContract?{id:safeHash(raw.cloudContract),name:apk.versionName}:undefined,date:raw.builtAt??Math.floor(Date.now()/1000),location:url||"releases/"+apk.sha256+"/"})),
    db.prepare("UPDATE build_events SET status='ready',detail=NULL,updated=unixepoch()*1000 WHERE code=?").bind(code));
  await db.batch(statements);
  return {registered:true};
}

export async function attachLink(env,body,origin,fetcher){
  const row=await env.DB.prepare("SELECT detail FROM build_events WHERE status='link' AND code=?").bind(int(body.code,1)).first();
  assert(row,409,"A compilação não está aguardando link.");
  const {apk,raw}=JSON.parse(row.detail);
  assert(apk.signer===env.APK_CERT_SHA256,409,"Certificado não autorizado.");
  return registerArtifact(env,apk,raw,apkSource(body.url,origin),fetcher);
}

export async function dispatchCloud(env,fetcher,inputs){
  const token=await access(env,fetcher);
  const result=await fetcher(repo+"/actions/workflows/git-runtime.yml/dispatches",{
    method:"POST",headers:headers(token),redirect:"error",body:JSON.stringify({ref:"main",inputs})
  });
  assert(result.ok,502,"O GitHub recusou a compilação Nuvem ("+result.status+").");
}
