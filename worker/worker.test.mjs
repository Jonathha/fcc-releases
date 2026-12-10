import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import {makeHandler} from "./index.mjs";
import {base64url,dec,digest,enc,from64,parseData} from "./policy.mjs";

const SHA="a".repeat(40), TREE="b".repeat(40), SIGNER="c".repeat(64);
const ADMIN="owner@example.test", TEAM="https://fcc-test.cloudflareaccess.com", AUD="test-fcc-releases-admin", SITE="https://fcc-releases.example.test";
const JSON_BYTES=enc.encode(JSON.stringify({schema:1,title:"Bem-vindo!",message:"Um aviso de teste.",tone:"info"}));
const CI_TOKEN="test-token-for-isolated-deployment-only";
const migration=readFileSync(new URL("../migrations/0001_releases.sql",import.meta.url),"utf8");
const keys=await crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},true,["sign","verify"]);
const access=await crypto.subtle.generateKey({name:"RSASSA-PKCS1-v1_5",modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:"SHA-256"},true,["sign","verify"]);
const accessJwk={...await crypto.subtle.exportKey("jwk",access.publicKey),kid:"test"};
const privateUpdate=await crypto.subtle.exportKey("jwk",keys.privateKey);
function database(){
  const sqlite=new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys=ON;"+migration);
  const stmt=(sql,args=[])=>{
    const read=()=>sqlite.prepare(sql);
    return {bind:(...a)=>stmt(sql,a),all:async()=>({results:read().all(...args)}),first:async()=>read().get(...args)??null,
      sync:()=>({results:read().all(...args)})};
  };
  return {prepare:stmt,batch:async s=>{
    sqlite.exec("BEGIN");
    try{const res=s.map(x=>x.sync());sqlite.exec("COMMIT");return res;}
    catch(e){sqlite.exec("ROLLBACK");throw e;}
  }};
}
async function jwt(fields={}){
  const head=base64url(enc.encode(JSON.stringify({alg:"RS256",kid:"test"})));
  const now=Math.floor(Date.now()/1000);
  const body=base64url(enc.encode(JSON.stringify({iss:TEAM,aud:[AUD],iat:now-10,exp:now+360,email:ADMIN,...fields})));
  const signed=head+"."+body;
  const signature=await crypto.subtle.sign("RSASSA-PKCS1-v1_5",access.privateKey,enc.encode(signed));
  return signed+"."+base64url(signature);
}
const validAccess=await jwt();
const fixture=(opts={})=>{
  const calls=[];
  const fetcher=async(url,init)=>{
    calls.push(url);
    if(url===TEAM+"/cdn-cgi/access/certs")return Response.json({keys:[accessJwk]});
    assert.equal(init.redirect,"error");
    const u=new URL(url);
    assert.equal(u.origin,"https://api.github.com");
    if(u.pathname.endsWith("/commits/main")||u.pathname.endsWith("/commits/"+SHA))return Response.json({sha:SHA,commit:{tree:{sha:TREE}}});
    if(u.pathname.endsWith("/git/trees/"+TREE))return Response.json({tree:[{path:"updates/home.json",type:"blob"},{path:"app/Plain.kt",type:"blob"}],truncated:false});
    if(u.pathname.endsWith("/contents/updates/home.json")){
      assert.equal(u.search,"?ref="+SHA);
      const data=opts.bytes??JSON_BYTES;
      return Response.json({type:"file",path:"updates/home.json",encoding:"base64",content:Buffer.from(data).toString("base64"),size:data.length});
    }
    throw new Error("Unexpected destination");
  };
  const env={DB:database(),ADMIN_EMAIL:ADMIN,ACCESS_TEAM_ORIGIN:TEAM,ACCESS_AUD:AUD,
    UPDATE_SIGNING_JWK:JSON.stringify(privateUpdate),APK_PUBLISHER_TOKEN:CI_TOKEN,APK_CERT_SHA256:SIGNER,
    ASSETS:{fetch:async request=>new Response(new URL(request.url).pathname)}};
  const handler=makeHandler(fetcher);
  const req=(path,{method="GET",body,token,origin=SITE,auth=false,...rem}={})=>handler(new Request(SITE+path,{method,
    headers:{...(auth?{"Cf-Access-Jwt-Assertion":token??validAccess}:{}),
      ...(origin?{"Origin":origin}:{}),...(body!==undefined?{"Content-Type":"application/json"}:{}),...rem},
    body:body===undefined?undefined:JSON.stringify(body)
  }),env);
  return {calls,req,env};
};
const valid={kind:"content",title:"Melhorias",notes:"Algo novo",commit:SHA,paths:["updates/home.json"],mode:"silent",minVersion:132,maxVersion:140};

async function validatedManifest(response){
  assert.equal(response.status,200);
  assert.equal(response.headers.get("Cache-Control"),"no-store");
  const {payload,signature}=await response.json();
  const p=from64(payload),sig=from64(signature);
  assert.equal(sig.length,64);
  assert.equal(await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},keys.publicKey,sig,p),true);
  return JSON.parse(dec.decode(p));
}

test("restricts admin paths and authenticates exact Access identity, signature, issue time and audience",async()=>{
  const {req}=fixture();
  assert.equal((await req("/admin/")).status,401);
  assert.equal((await req("/api/admin/session",{auth:true,token:await jwt({email:"other@example.test"})})).status,403);
  assert.equal((await req("/api/admin/session",{auth:true,token:await jwt({aud:["different"]})})).status,403);
  assert.equal((await req("/api/admin/session",{auth:true,token:await jwt({exp:1})})).status,403);
  const parts=validAccess.split("."); parts[2]=(parts[2][0]==="A"?"B":"A")+parts[2].slice(1);
  assert.equal((await req("/api/admin/session",{auth:true,token:parts.join(".")})).status,401);
  assert.deepEqual(await (await req("/api/admin/session",{auth:true})).json(),{email:ADMIN});
  assert.equal((await req("/%61dmin/")).status,404);
  assert.equal((await req("/api/admin/releases",{method:"POST",auth:true,origin:"https://unexpected.test",body:valid})).status,403);
  assert.equal((await req("/")).status,200);
});

test("reads supported paths from frozen commit; rejects bad refs, code, unsupported JSON and invalid ranges",async()=>{
  const {req,calls}=fixture();
  const rep=await (await req("/api/admin/repository",{auth:true})).json();
  assert.deepEqual(rep,{commit:SHA,files:[{path:"updates/home.json",eligible:true},{path:"app/Plain.kt",eligible:false}],changes:[],truncated:false});
  const initial=calls.length;
  for(const body of [{...valid,commit:"../../evil"}, {...valid,paths:["app/Plain.kt"]},{...valid,maxVersion:42},{...valid,mode:"auto"}]){
    assert.equal((await req("/api/admin/releases",{method:"POST",auth:true,body})).status,400);
  }
  assert.equal(calls.length,initial);
  assert.throws(()=>parseData(enc.encode('{"schema":1,"title":"A","message":"B","code":"alert(1)"}')));
  const wrong=fixture({bytes:enc.encode('{"schema":4,"title":"A","message":"B"}')});
  assert.equal((await wrong.req("/api/admin/releases",{method:"POST",auth:true,body:valid})).status,400);
  assert.equal((await wrong.req("/api/admin/releases",{method:"POST",auth:true,body:{...valid,notes:"z".repeat(14000)}})).status,413);
});

test("signs targeted immutable updates, serves exact hashed bytes, audits and withdraws without deleting",async()=>{
  const {req,env}=fixture();
  const created=await req("/api/admin/releases",{method:"POST",auth:true,body:valid});
  assert.equal(created.status,201);
  const {revision}=await created.json();
  const current=await validatedManifest(await req("/api/v1/update?versionCode=132&revision=0"));
  assert.equal(current.forVersionCode,132);
  assert.equal(current.expiresAt-current.issuedAt,300);
  assert.equal(current.content.revision,revision);
  assert.equal(current.content.files[0].sha256,await digest(JSON_BYTES));
  assert.equal((await validatedManifest(await req("/api/v1/update?versionCode=132&revision="+(revision+1)))).content,null);
  const snapshot=await req(current.content.files[0].url);
  assert.equal(snapshot.status,200);
  assert.deepEqual(new Uint8Array(await snapshot.arrayBuffer()),JSON_BYTES);
  assert.equal((await validatedManifest(await req("/api/v1/update?versionCode=131"))).content,null);
  assert.equal((await validatedManifest(await req("/api/v1/update?versionCode=141"))).content,null);
  assert.equal((await req("/api/v1/update?versionCode=0")).status,400);
  assert.equal((await req("/api/admin/releases/"+revision,{method:"DELETE",auth:true})).status,200);
  assert.equal((await req(current.content.files[0].url)).status,404);
  assert.equal((await validatedManifest(await req("/api/v1/update?versionCode=132&revision="+revision))).content,null);
  assert.deepEqual((await (await req("/api/v1/releases")).json()).releases,[]);
  const list=await (await req("/api/admin/releases",{auth:true})).json();
  assert.ok(list.releases[0].removedAt);
  assert.equal(list.releases[0].files.length,1);
  assert.deepEqual((await env.DB.prepare("SELECT action FROM release_audit ORDER BY id").all()).results.map(x=>x.action),["publish","remove"]);
});

test("only trusted signed APK metadata is registered; requires greater version and explicit admin publish",async()=>{
  const {req}=fixture();
  const build={versionCode:133,versionName:"132",url:"https://github.com/Jonathha/fcc-releases/releases/download/v133/app.apk",sha256:"d".repeat(64),size:11,signerSha256:SIGNER,commit:SHA};
  const post=(body,token=CI_TOKEN)=>req("/api/internal/apk",{method:"POST",body,Authorization:"Bearer "+token});
  assert.equal((await post(build,"wrong-key")).status,401);
  assert.equal((await post({...build,signerSha256:"f".repeat(64)})).status,400);
  assert.equal((await post({...build,url:"https://github.com/hijack/fcc-releases/releases/download/v133/app.apk"})).status,400);
  assert.equal((await post(build)).status,201);
  assert.equal((await post(build)).status,201);
  assert.equal((await post({...build,sha256:"e".repeat(64)})).status,409);
  assert.equal((await validatedManifest(await req("/api/v1/update?versionCode=132"))).apk,null);
  const release={kind:"apk",versionCode:133,minVersion:120,maxVersion:132,title:"Tem APK novo",notes:"Corrige melhorias"};
  assert.equal((await req("/api/admin/releases",{method:"POST",auth:true,body:{...release,maxVersion:133}})).status,400);
  assert.equal((await req("/api/admin/releases",{method:"POST",auth:true,body:release})).status,201);
  const update=await validatedManifest(await req("/api/v1/update?versionCode=132"));
  assert.equal(update.apk.versionCode,133);
  assert.equal(update.apk.versionName,"132");
  assert.equal((await validatedManifest(await req("/api/v1/update?versionCode=133"))).apk,null);
});

test("GitHub App requests an expiring, read-only token scoped to Jonathha/free-claude-code",async()=>{
  const {github}=await import("./policy.mjs");
  const gitPrivate=await crypto.subtle.exportKey("jwk",access.privateKey);
  const env={GITHUB_APP_ID:"123456",GITHUB_APP_PRIVATE_JWK:JSON.stringify(gitPrivate)};
  const seen=[];
  let refreshes=0,didReject=false;
  const fetcher=async (url,init)=>{
    seen.push(url);
    assert.equal(new URL(url).origin,"https://api.github.com");
    assert.equal(init.redirect,"error");
    const token=init.headers.Authorization?.slice(7);
    const verifyAppJwt=async ()=>{
      const [h,p,s]=token.split(".");
      assert.equal(JSON.parse(dec.decode(from64(p))).iss,env.GITHUB_APP_ID);
      assert.equal(await crypto.subtle.verify("RSASSA-PKCS1-v1_5",access.publicKey,from64(s),enc.encode(h+"."+p)),true);
    };
    if(url.endsWith("/repos/Jonathha/free-claude-code/installation")){
      await verifyAppJwt();
      return Response.json({id:987,account:{login:"Jonathha"},suspended_at:null});
    }
    if(url.endsWith("/app/installations/987/access_tokens")){
      await verifyAppJwt();
      assert.deepEqual(JSON.parse(init.body),{repositories:["free-claude-code"],permissions:{contents:"read"}});
      return Response.json({token:"fake-token-"+String(++refreshes).padStart(10,"0"),expires_at:new Date(Date.now()+3_600_000).toISOString(),
        permissions:{metadata:"read",contents:"read"},repositories:[{full_name:"Jonathha/free-claude-code"}]});
    }
    assert.equal(url,"https://api.github.com/repos/Jonathha/free-claude-code/commits/main");
    assert.equal(token,"fake-token-"+String(refreshes).padStart(10,"0"));
    if(didReject)return new Response(null,{status:401});
    return Response.json({sha:SHA});
  };
  assert.equal((await github(env,"/commits/main",fetcher)).sha,SHA);
  assert.equal((await github(env,"/commits/main",fetcher)).sha,SHA);
  assert.equal(refreshes,1);
  didReject=true;
  await assert.rejects(github(env,"/commits/main",fetcher),/Não foi possível/);
  assert.equal(refreshes,1);
  didReject=false;
  assert.equal((await github(env,"/commits/main",fetcher)).sha,SHA);
  assert.equal(refreshes,2);
  assert.equal(seen.filter(s=>s.endsWith("/installation")).length,2);
  const otherApp={...env,GITHUB_APP_ID:"654321"};
  let calls=0;
  await assert.rejects(github(otherApp,"/commits/main",async()=>{calls++;return Response.json({id:987,account:{login:"OtherOwner"}});}),
    /Instalação do GitHub App não autorizada/);
  assert.equal(calls,1);
});
