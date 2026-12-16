import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {migrateSite,requestSiteUpdate,siteUpdateStatus} from "./site-update.mjs";

const first={name:"0001_site_deployments.sql",hash:"a".repeat(64),sql:`CREATE TABLE IF NOT EXISTS site_deploy_request (
 id INTEGER PRIMARY KEY, nonce TEXT NOT NULL, target TEXT NOT NULL, base_build TEXT NOT NULL,
 state TEXT NOT NULL, requested_at INTEGER NOT NULL)`};
const add={name:"0004_add_label.sql",hash:"b".repeat(64),sql:"ALTER TABLE site_deploy_request ADD COLUMN label TEXT"};
const before="a".repeat(40), after="b".repeat(40);
const hook="https://api.cloudflare.com/client/v4/workers/builds/deploy_hooks/aaaaaa-bbbbbb-cccccc-dddddd";
const build={build:"build-before",commit:before,migrations:[first]};
const expected={name:"0002_deploy_build_identity.sql",hash:"d".repeat(64),sql:"ALTER TABLE site_deploy_request ADD COLUMN expected_build TEXT"};
const confirmed={name:"0003_deploy_confirmed_at.sql",hash:"e".repeat(64),sql:"ALTER TABLE site_deploy_request ADD COLUMN confirmed_at INTEGER"};
const requested="a1b2c3d4-e5f6-7890-abcd-ef1234567890";
build.migrations.push(expected,confirmed);
const next={build:requested,commit:after,migrations:[first,expected,confirmed,add]};

function database(){
 const sqlite=new DatabaseSync(":memory:");
 const db={
  prepare(sql){
   const stmt=sqlite.prepare(sql);
   function wrap(args){return {
    bind(...more){return wrap(more);},
    async run(){return stmt.run(...args);},
    async first(){return stmt.get(...args)??null;},
    async all(){return {results:stmt.all(...args)};}
   };}
   return wrap([]);
  },
  async batch(stmts){
   sqlite.exec("BEGIN");
   try{
    const rows=[];
    for(const s of stmts)rows.push(await s.run());
    sqlite.exec("COMMIT");
    return rows;
   }catch(error){sqlite.exec("ROLLBACK");throw error;}
  }
 };
 return {db,sqlite};
}
function gateway({refuse=false,uncertain=false,omitId=false}={}){
 const calls=[];
 const send=async(url,options={})=>{
  calls.push([url,options.method]);
  assert.equal(url,hook);
  assert.equal(options.method,"POST");
  assert.equal(options.redirect,"error");
  if(uncertain)throw Error("network unavailable");
  return Response.json({success:!refuse,...(!omitId&&{result:{build_uuid:requested}})},{status:refuse?403:200});
 };
 return {send,calls};
}
test("D1 applies each migration once, appends columns and keeps existing data",async()=>{
 const {db,sqlite}=database();
 await migrateSite(db,[first]);
 sqlite.prepare("INSERT INTO site_deploy_request VALUES (1,'n','t','b','sent',1)").run();
 await migrateSite(db,[first,add]);
 await migrateSite(db,[first,add]);
 assert.equal(sqlite.prepare("SELECT nonce FROM site_deploy_request").get().nonce,"n");
 assert.equal(sqlite.prepare("SELECT count(*) AS count FROM site_schema_migrations").get().count,2);
 assert.equal(sqlite.prepare("SELECT label FROM site_deploy_request").get().label,null);
 await assert.rejects(migrateSite(db,[{...first,hash:"c".repeat(64)}]),e=>e.status===409);
});
test("failed D1 migration rolls back its entry",async()=>{
 const {db,sqlite}=database();
 await assert.rejects(migrateSite(db,[{...first,sql:"ALTER TABLE does_not_exist ADD COLUMN x TEXT"}]));
 assert.equal(sqlite.prepare("SELECT count(*) AS count FROM site_schema_migrations").get().count,0);
});
test("status needs no network and one Cloudflare hook triggers the tracked deploy",async()=>{
 const {db}=database(), env={DB:db,FCC_SITE_DEPLOY_HOOK:hook}, cf=gateway();
 assert.equal((await siteUpdateStatus(env,build)).deployed,before);
 assert.deepEqual(cf.calls,[]);
 assert.deepEqual(await requestSiteUpdate(env,cf.send,build),{requested:true});
 for(let i=0;i<4;i++)assert.equal((await siteUpdateStatus(env,build)).deploy.state,"waiting");
 await assert.rejects(requestSiteUpdate(env,cf.send,build),e=>e.status===409);
 const unrelated={...next,build:"other-build"};
 assert.equal((await siteUpdateStatus(env,unrelated)).deploy.state,"waiting");
 await assert.rejects(requestSiteUpdate(env,cf.send,unrelated),e=>e.status===409);
 const result=await siteUpdateStatus(env,next);
 assert.equal(result.deploy.state,"deployed");
 assert.equal(result.deployed,after);
 assert.equal(result.applied,4);
 assert.equal((await siteUpdateStatus(env,unrelated)).deploy.state,"superseded");
 assert.deepEqual(cf.calls,[[hook,"POST"]]);
});
test("invalid hook, definite refusal, and unknown submission are handled safely",async()=>{
 const {db}=database(), env={DB:db,FCC_SITE_DEPLOY_HOOK:hook}, cf=gateway({refuse:true});
 await assert.rejects(requestSiteUpdate({...env,FCC_SITE_DEPLOY_HOOK:hook.replace("api.cloudflare.com","example.com")},cf.send,build),e=>e.status===503);
 assert.equal(cf.calls.length,0);
 await assert.rejects(requestSiteUpdate(env,cf.send,build),e=>e.status===502);
 assert.equal((await siteUpdateStatus(env,build)).deploy.state,"failed");
 const delay=gateway({uncertain:true});
 await assert.rejects(requestSiteUpdate(env,delay.send,build),e=>e.status===503);
 assert.equal((await siteUpdateStatus(env,build)).deploy.state,"waiting");
 await assert.rejects(requestSiteUpdate(env,cf.send,build),e=>e.status===409);
 assert.equal(delay.calls.length,1);
});

test("status still reads a pending request saved by the previous version",async()=>{
 const {db,sqlite}=database(), env={DB:db,FCC_SITE_DEPLOY_HOOK:hook};
 await siteUpdateStatus(env,build);
 sqlite.prepare("INSERT INTO site_deploy_request(id,nonce,target,base_build,state,requested_at,expected_build) VALUES (1,?,?,?,?,unixepoch(),?)")
  .run("previous",after,build.build,"sent",next.build);
 assert.equal((await siteUpdateStatus(env,build)).deploy.state,"waiting");
 assert.deepEqual((await siteUpdateStatus(env,next)).deploy,
  {state:"deployed",target:after,requestedAt:sqlite.prepare("SELECT requested_at FROM site_deploy_request").get().requested_at});
});
test("missing receipt ID cannot confirm an unrelated deployment",async()=>{
 const {db}=database(), env={DB:db,FCC_SITE_DEPLOY_HOOK:hook}, cf=gateway({omitId:true});
 await assert.rejects(requestSiteUpdate(env,cf.send,build),e=>e.status===503);
 assert.equal((await siteUpdateStatus(env,next)).deploy.state,"waiting");
});
