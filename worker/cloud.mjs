import {assert, int, safeHash, boundedBody, HttpError} from "./policy.mjs";
import {verifiedBuild} from "./build-proof.mjs";
import {sourceHash} from "./presence.mjs";

export const cloudSchema=[
  "CREATE TABLE IF NOT EXISTS cloud_jobs(rev INTEGER PRIMARY KEY AUTOINCREMENT, code INTEGER NOT NULL, hash TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL, proof TEXT, manifest TEXT)",
  "CREATE INDEX IF NOT EXISTS cloud_ob ON cloud_jobs(code,hash,rev DESC)",
  "CREATE UNIQUE INDEX IF NOT EXISTS cloud_live ON cloud_jobs(code,hash) WHERE status='live'",
  "CREATE UNIQUE INDEX IF NOT EXISTS cloud_pending ON cloud_jobs(code,hash) WHERE status IN ('building','ready')"
];
const modules=["code","assets","arm64-v8a","armeabi-v7a","x86_64"];
const prefix=(code,hash)=>"cloud/"+code+"/"+hash+"/";
const key=(row,name)=>prefix(row.code,row.hash)+row.rev+"/"+name;
const available="json_extract(metadata,'$.removedAt') IS NULL AND json_extract(metadata,'$.cloudDeleting') IS NULL";
const base="SELECT code,hash,state,json_extract(metadata,'$.contract') contract FROM ob_policy WHERE code=? AND hash=? AND "+available;

export async function manageCloud(env,body,send){
  const db=env.DB, code=int(body.code,1), hash=safeHash(body.hash);
  const ob=await db.prepare(base).bind(code,hash).first();
  assert(ob,404,"OB removida ou indisponível.");
  ob.contract=JSON.parse(ob.contract);
  if(body.action==="list"){
    const {results}=await db.prepare("SELECT rev,status,created,manifest FROM cloud_jobs WHERE code=? AND hash=? ORDER BY status='live' DESC,rev DESC LIMIT 20").bind(code,hash).all();
    return {compatible:!!ob.contract, revisions:results.map(r=>({...r,manifest:JSON.parse(r.manifest)}))};
  }
  assert(ob.contract,409,"Esta OB é anterior ao carregador Nuvem.");
  if(body.action==="build"){
    const job=await db.prepare("INSERT OR IGNORE INTO cloud_jobs(code,hash,status,created) SELECT code,hash,'building',unixepoch() FROM ("+base+") RETURNING rev").bind(code,hash).first();
    assert(job,409,"Há uma revisão em preparo nesta OB.");
    try{
      await send({build_release:"true",release_version_code:String(code),release_version_name:ob.contract.name,
        cloud_revision:String(job.rev),cloud_hash:hash,cloud_contract:ob.contract.id});
    }catch(e){
      await db.prepare("UPDATE cloud_jobs SET status='failed' WHERE rev=? AND status='building'").bind(job.rev).all();
      throw e;
    }
    return job;
  }
  const rev=int(body.rev,1);
  if(body.action==="discard"){
    const row=await db.prepare("UPDATE cloud_jobs SET status='discarded' WHERE code=? AND hash=? AND rev=? AND status IN ('building','ready','failed','discarded') RETURNING rev").bind(code,hash,rev).first();
    assert(row,409,"Revisão já publicada ou inexistente.");
    await env.APK_STORE.delete(modules.map(n=>key({code,hash,rev},n)));
    await db.prepare("DELETE FROM cloud_jobs WHERE rev=? AND status='discarded'").bind(rev).all();
    return {discarded:true};
  }
  assert(body.action==="publish",400,"Ação Nuvem inválida.");
  const ready=await db.prepare("SELECT * FROM cloud_jobs WHERE code=? AND hash=? AND rev=? AND status='ready'").bind(code,hash,rev).first();
  assert(ready,409,"Revisão indisponível.");
  await checkFiles(env,JSON.parse(ready.manifest));
  const valid="EXISTS(SELECT 1 FROM cloud_jobs WHERE rev=? AND status='ready') AND EXISTS("+base+")";
  const [,published]=await db.batch([
    db.prepare("UPDATE cloud_jobs SET status='previous' WHERE code=? AND hash=? AND status='live' AND "+valid).bind(code,hash,rev,code,hash),
    db.prepare("UPDATE cloud_jobs SET status='live' WHERE rev=? AND "+valid+" RETURNING rev").bind(rev,rev,code,hash)
  ]);
  assert(published.results.length,409,"A OB ou a revisão mudou.");
  return {published:rev};
}

async function checkFiles(env,m){
  for(const name of modules){
    const f=await env.APK_STORE.head(key(m,name));
    assert(f?.size===m.files[name][1] && f.checksums?.sha256 && Array.from(new Uint8Array(f.checksums.sha256),x=>x.toString(16).padStart(2,"0")).join("")===m.files[name][0],409,"Módulo ausente ou inválido: "+name);
  }
}

export async function uploadCloud(req,env,name){
  let proof;
  try { proof=name?JSON.parse(req.headers.get("X-Build-Proof")||"null"):await boundedBody(req,4000); }
  catch { throw new HttpError(400,"Prova Nuvem inválida."); }
  const m=await verifiedBuild(proof,env.APK_BUILD_PUBLIC_KEY);
  assert(m.kind==="fcc-cloud-v1" && /^[a-f0-9]{40}$/.test(m.commit),400,"Pacote Nuvem inválido.");
  const code=int(m.code,1),hash=safeHash(m.hash),rev=int(m.rev,1);
  const db=env.DB;
  const ob=await db.prepare(base).bind(code,hash).first();
  assert(ob && JSON.parse(ob.contract)?.id===safeHash(m.contract),409,"Contrato da OB incompatível.");
  const allowed="rev=? AND code=? AND hash=? AND status='building' AND (proof IS NULL OR proof=?) AND EXISTS("+base+")";
  const signed=JSON.stringify({payload:proof.payload,signature:proof.signature});
  const args=[rev,code,hash,signed,code,hash];

  assert(Object.keys(m.files).length===modules.length,400,"Inventário inválido.");
  for(const n of modules){safeHash(m.files[n][0]);int(m.files[n][1],1,95000000);}
  if(!name){
    await checkFiles(env,m);
    const row=await db.prepare("UPDATE cloud_jobs SET status='ready',manifest=? WHERE "+allowed+" RETURNING rev").bind(JSON.stringify(m),...args).first();
    assert(row || await db.prepare("SELECT 1 FROM cloud_jobs WHERE rev=? AND proof=? AND status IN ('ready','live','previous')").bind(rev,signed).first(),409,"Revisão expirada.");
    return {ready:rev};
  }
  assert(modules.includes(name),400,"Módulo inválido.");
  const [digest,size]=m.files[name];
  assert(req.body && Number(req.headers.get("Content-Length"))===size,400,"Tamanho incorreto.");
  assert(await db.prepare("UPDATE cloud_jobs SET proof=? WHERE "+allowed+" RETURNING rev").bind(signed,...args).first(),409,"Envio encerrado.");
  const file=await env.APK_STORE.put(key(m,name),req.body,{sha256:digest});
  assert(file?.size===size,502,"Envio incompleto.");
  if(!await db.prepare("SELECT 1 FROM cloud_jobs WHERE rev=? AND status IN ('building','ready','live','previous') AND EXISTS("+base+")").bind(rev,code,hash).first()){
    await env.APK_STORE.delete(key(m,name));
    throw new HttpError(409,"Revisão removida.");
  }
  return {received:name};
}

export async function clientCloud(req,env,url,sign){
  const code=int(Number(url.searchParams.get("code")),1), db=env.DB;
  const hash=await sourceHash(db,req,code);
  assert(hash,403,"Instalação não autorizada.");
  const ob=await db.prepare(base).bind(code,hash).first();
  const live=ob && await db.prepare("SELECT manifest,proof FROM cloud_jobs WHERE code=? AND hash=? AND status='live'").bind(code,hash).first();
  const m=live?JSON.parse(live.manifest):null;
  const name=url.searchParams.get("module");
  if(name){
    assert(m && modules.includes(name) && m.rev===Number(url.searchParams.get("rev")),404,"Revisão indisponível.");
    const size=m.files[name][1];
    const range=req.headers.get("Range");
    const match=/^bytes=(\d+)-(\d*)$/.exec(range);
    const start=Number(match?.[1]||0),end=Number(match?.[2]||size-1);
    if(range!==null && (!match || start>end || end>=size)){
      return new Response(null,{status:416,headers:{"Content-Range":"bytes */"+size,"Cache-Control":"no-store"}});
    }
    const length=end-start+1;
    const obj=await env.APK_STORE.get(key(m,name),match?{range:{offset:start,length}}:{});
    assert(obj,404,"Arquivo ausente.");
    if(obj.size!==size || (match && (obj.range?.offset!==start || obj.range?.length!==length))){
      await obj.body.cancel();
      throw new HttpError(502,"O armazenamento retornou um trecho diferente do solicitado.");
    }
    return new Response(obj.body,{status:match?206:200,headers:{
      "Cache-Control":"private, no-store","Content-Type":"application/octet-stream","Content-Length":String(length),
      "Accept-Ranges":"bytes",...(match?{"Content-Range":"bytes "+start+"-"+end+"/"+size}:{})
    }});
  }
  const nonce=url.searchParams.get("nonce");
  assert(/^[a-f0-9]{32}$/.test(nonce||""),400,"Consulta inválida.");
  return Response.json(await sign({kind:"fcc-cloud-v1",code,hash,nonce,removed:!ob,proof:live?JSON.parse(live.proof):null},env),{headers:{"Cache-Control":"no-store"}});
}

// Stop writes before listing. Keep the OB visible for retries until R2 confirms removal.
export async function clearCloud(env,body){
  const code=int(body.code,1),hash=safeHash(body.hash),db=env.DB;
  const row=await db.prepare("UPDATE ob_policy SET metadata=json_set(metadata,'$.cloudDeleting',1) WHERE code=? AND hash=? AND json_extract(metadata,'$.contract') IS NOT NULL RETURNING code").bind(code,hash).first();
  if(!row)return;
  const bucket=env.APK_STORE;
  for(let page=0;page<50;page++){
    const list=await bucket.list({prefix:prefix(code,hash),limit:500}).catch(()=>null);
    assert(list,503,"Não foi possível verificar os arquivos da Nuvem. Tente apagar a OB novamente.");
    if(!list.objects.length && !list.truncated){
      await db.prepare("DELETE FROM cloud_jobs WHERE code=? AND hash=?").bind(code,hash).all();
      return;
    }
    try {
      await bucket.delete(list.objects.map(o=>o.key));
    } catch {
      throw new HttpError(503,"Limpeza Nuvem interrompida. Tente apagar a OB novamente.");
    }
  }
  throw new HttpError(503,"Limpeza Nuvem pendente. Tente apagar a OB novamente.");
}
