import {assert,HttpError} from "./policy.mjs";
import {siteBuild} from "./site-build.mjs";

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const hooks=/^\/client\/v4\/workers\/builds\/deploy_hooks\/[A-Za-z0-9_-]{20,180}$/;
const lease=900;
const applied=new WeakMap();

function hookUrl(raw){
  try {
    const url=new URL(raw);
    return url.origin==="https://api.cloudflare.com" && !url.username && !url.password &&
      !url.search && !url.hash && hooks.test(url.pathname) ? url : null;
  } catch {return null;}
}

export async function migrateSite(db,migrations) {
  await db.prepare("CREATE TABLE IF NOT EXISTS site_schema_migrations (name TEXT PRIMARY KEY, hash TEXT NOT NULL, applied_at INTEGER NOT NULL)").run();
  const {results}=await db.prepare("SELECT name,hash FROM site_schema_migrations").all();
  const existing=new Map(results.map(row=>[row.name,row.hash]));
  for(const m of migrations)assert(!existing.has(m.name)||existing.get(m.name)===m.hash,409,"Uma migração do site já aplicada foi modificada. Crie um novo arquivo SQL.");
  for(const m of migrations){
    const read=()=>db.prepare("SELECT hash FROM site_schema_migrations WHERE name=?").bind(m.name).first();
    let row=await read();
    if(!row){
      try{
        await db.batch([
          db.prepare("INSERT INTO site_schema_migrations(name,hash,applied_at) VALUES (?,?,unixepoch())").bind(m.name,m.hash),
          db.prepare(m.sql)
        ]);
      } catch(error) {
        row=await read();
        if(!row)throw error;
      }
    }
    assert(!row||row.hash===m.hash,409,"Uma migração do site já aplicada foi modificada. Crie um novo arquivo SQL.");
  }
  return migrations.length;
}

function initialize(db,build) {
  const ready=applied.get(db);
  if(ready?.id===build.build)return ready.result;
  const result=migrateSite(db,build.migrations).catch(error=>{
    if(applied.get(db)?.result===result)applied.delete(db);
    throw error;
  });
  applied.set(db,{id:build.build,result});
  return result;
}

async function loadRequest(db){
  return db.prepare("SELECT nonce,target,expected_build,confirmed_at,state,requested_at FROM site_deploy_request WHERE id=1").first();
}

export async function siteUpdateStatus(env,build=siteBuild){
  const configured=!!(hookUrl(env.FCC_SITE_DEPLOY_HOOK)&&build.build&&build.commit);
  if(!build.build||!build.commit)return {configured:false};
  const appliedCount=await initialize(env.DB,build);
  const row=await loadRequest(env.DB);
  let deploy;
  if(row){
    const matched=row.expected_build===build.build;
    if(matched&&!row.confirmed_at){
      await env.DB.prepare("UPDATE site_deploy_request SET confirmed_at=unixepoch() WHERE nonce=?").bind(row.nonce).run();
    }
    const state=matched?"deployed":row.confirmed_at?"superseded":row.state==="failed"?"failed":
      row.requested_at+lease<=Math.floor(Date.now()/1000)?"not_confirmed":"waiting";
    deploy={state,target:row.target||null,requestedAt:row.requested_at};
  }
  return {configured,deployed:build.commit,build:build.build,applied:appliedCount,deploy};
}

export async function requestSiteUpdate(env,fetcher,build=siteBuild){
  const hook=hookUrl(env.FCC_SITE_DEPLOY_HOOK);
  assert(hook&&build.build&&build.commit,503,"O gatilho de atualização do site não está configurado.");
  await initialize(env.DB,build);
  const nonce=crypto.randomUUID();
  const lock=await env.DB.prepare(`INSERT INTO site_deploy_request(id,nonce,target,base_build,state,requested_at)
    VALUES (1,?,'',?,'waiting',unixepoch())
    ON CONFLICT(id) DO UPDATE SET nonce=excluded.nonce,target=excluded.target,base_build=excluded.base_build,
      state=excluded.state,requested_at=excluded.requested_at,expected_build=NULL,confirmed_at=NULL
    WHERE site_deploy_request.state='failed' OR site_deploy_request.confirmed_at IS NOT NULL
       OR site_deploy_request.expected_build=excluded.base_build
       OR site_deploy_request.requested_at<=unixepoch()-?
    RETURNING id`).bind(nonce,build.build,lease).first();
  assert(lock,409,"Já existe um deploy solicitado. Acompanhe o status nesta aba.");
  const set=(state,expected=null)=>env.DB.prepare("UPDATE site_deploy_request SET state=?,expected_build=? WHERE nonce=?").bind(state,expected,nonce).run();
  let response;
  try {
    response=await fetcher(hook.toString(),{method:"POST",redirect:"error",signal:AbortSignal.timeout(12000)});
  } catch {
    throw new HttpError(503,"A Cloudflare não confirmou o envio. Confira o status antes de repetir.");
  }
  if(!response.ok) {
    await set("failed");
    throw new HttpError(502,"A Cloudflare recusou o deploy (HTTP "+response.status+").");
  }
  const receipt=await response.json().catch(()=>null);
  if(receipt?.success===false){
    await set("failed");
    throw new HttpError(502,"A Cloudflare não aceitou iniciar o deploy.");
  }
  const expected=receipt?.result?.build_uuid;
  assert(typeof expected==="string"&&uuid.test(expected),503,"A Cloudflare não informou o código do deploy. Confira o histórico antes de repetir.");
  await set("sent",expected);
  return {requested:true};
}
