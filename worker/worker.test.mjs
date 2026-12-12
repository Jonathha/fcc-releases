import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import {makeHandler} from "./index.mjs";
import {base64url,dec,digest,enc,from64} from "./policy.mjs";

const VERSION=132, NEXT_VERSION=133;
const SITE="https://fcc-releases.example.test";
const APK_URL="https://github.com/Jonathha/fcc-releases/releases/download/v133/free-claude-code.apk";
const COMMIT="a".repeat(40), SIGNER="c".repeat(64), TOKEN="worker-test-token-with-at-least-32-characters";
const APK=enc.encode("signed apk fixture");
const APK_HASH=await digest(APK);
const migrations=["0001_releases.sql","0002_admin_sessions.sql","0003_admin_accounts.sql","0004_github_connection.sql","0005_security_limits.sql","0006_apk_only.sql"]
  .map(name=>readFileSync(new URL("../migrations/"+name,import.meta.url),"utf8")).join("\n");
const signing=await crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},true,["sign","verify"]);
const accessKey=await crypto.subtle.generateKey({name:"RSASSA-PKCS1-v1_5",modulusLength:2048,
  publicExponent:new Uint8Array([1,0,1]),hash:"SHA-256"},true,["sign","verify"]);
const accessJwk={...await crypto.subtle.exportKey("jwk",accessKey.publicKey),kid:"test"};
const buildPublic=base64url(await crypto.subtle.exportKey("spki",accessKey.publicKey));
async function proof(build) {
  const raw=JSON.stringify(build);
  const signature=await crypto.subtle.sign("RSASSA-PKCS1-v1_5",accessKey.privateKey,enc.encode("FCC-build-v1\n"+raw));
  return {payload:base64url(enc.encode(raw)),signature:base64url(signature)};
}
const updateJwk=await crypto.subtle.exportKey("jwk",signing.privateKey);
const TEAM="https://fcc-test.cloudflareaccess.com", AUD="test-fcc-releases-admin", EMAIL="owner@example.test";

function database(){
  const sqlite=new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys=ON;"+migrations);
  const statement=(sql,args=[])=>{
    const read=()=>sqlite.prepare(sql);
    return {bind:(...values)=>statement(sql,values),all:async()=>({results:read().all(...args)}),
      first:async()=>read().get(...args)??null,sync:()=>({results:read().all(...args)})};
  };
  return {prepare:statement,batch:async statements=>{
    sqlite.exec("BEGIN");
    try {const result=statements.map(item=>item.sync());sqlite.exec("COMMIT");return result;}
    catch(error){sqlite.exec("ROLLBACK");throw error;}
  }};
}

async function accessToken(){
  const header=base64url(enc.encode(JSON.stringify({alg:"RS256",kid:"test"})));
  const now=Math.floor(Date.now()/1000);
  const payload=base64url(enc.encode(JSON.stringify({iss:TEAM,aud:[AUD],iat:now-10,exp:now+600,email:EMAIL})));
  const data=header+"."+payload;
  return data+"."+base64url(await crypto.subtle.sign("RSASSA-PKCS1-v1_5",accessKey.privateKey,enc.encode(data)));
}

function fixture(){
  const objects=new Map();
  const APK_STORE={
    head:async key=>objects.get(key)?{size:objects.get(key).bytes.length,customMetadata:objects.get(key).customMetadata}:null,
    put:async(key,body,options)=>{
      const bytes=new Uint8Array(await new Response(body).arrayBuffer());
      objects.set(key,{bytes,customMetadata:options.customMetadata,httpMetadata:options.httpMetadata});
    },
    get:async key=>{
      const stored=objects.get(key);
      return stored?{size:stored.bytes.length,customMetadata:stored.customMetadata,httpMetadata:stored.httpMetadata,
        body:new ReadableStream({start(controller){controller.enqueue(stored.bytes);controller.close();}})}:null;
    },
    delete:async key=>objects.delete(key),
  };
  const calls=[];
  const fetcher=async(url,init={})=>{
    calls.push(String(url));
    if(String(url)===TEAM+"/cdn-cgi/access/certs")return Response.json({keys:[accessJwk]});
    if(String(url)==="https://api.github.com/repos/Jonathha/fcc-releases/releases/tags/v133"){
      assert.equal(init.redirect,"error");
      return Response.json({draft:false,assets:[{state:"uploaded",browser_download_url:APK_URL,size:APK.length,digest:"sha256:"+APK_HASH}]});
    }
    if(String(url)===APK_URL){
      const response=new Response(APK,{headers:{"Content-Length":String(APK.length)}});
      Object.defineProperty(response,"url",{value:"https://release-assets.githubusercontent.com/download/apk"});
      return response;
    }
    throw new Error("Unexpected request to "+url);
  };
  const env={DB:database(),APK_STORE,ADMIN_EMAIL:EMAIL,ACCESS_TEAM_ORIGIN:TEAM,ACCESS_AUD:AUD,
    UPDATE_SIGNING_JWK:JSON.stringify(updateJwk),APK_PUBLISHER_TOKEN:TOKEN,APK_BUILD_PUBLIC_KEY:buildPublic,APK_CERT_SHA256:SIGNER,
    PUBLIC_RATE_LIMIT:{limit:async()=>({success:true})},
    ASSETS:{fetch:async request=>new Response(new URL(request.url).pathname)}};
  const handler=makeHandler(fetcher);
  const request=async(path,{method="GET",body,auth=false,origin=SITE,headers={}}={})=>handler(new Request(SITE+path,{method,
    headers:{"CF-Connecting-IP":"192.0.2.10",...(auth?{"Cf-Access-Jwt-Assertion":await accessToken()}:{}),
      ...(origin?{Origin:origin}:{}),...(body!==undefined?{"Content-Type":"application/json"}:{}),...headers},
    body:body===undefined?undefined:JSON.stringify(body)}),env);
  return {request,env,calls,objects};
}

async function manifest(response){
  assert.equal(response.status,200);
  const envelope=await response.json();
  const payload=from64(envelope.payload), signature=from64(envelope.signature);
  assert.equal(signature.length,64);
  assert.equal(await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},signing.publicKey,signature,payload),true);
  return JSON.parse(dec.decode(payload));
}

test("the admin panel accepts only verified APK URLs and requires administrator access",async()=>{
  const {request}=fixture();
  assert.equal((await request("/api/admin/releases")).status,401);
  assert.equal((await request("/api/admin/releases",{auth:true,method:"POST",body:{kind:"content"}})).status,400);
  assert.equal((await request("/api/admin/apk/preview",{auth:true,method:"POST",body:{url:"https://example.test/file.apk"}})).status,400);
  assert.equal((await request("/api/admin/apk/preview",{auth:true,method:"POST",origin:"https://attacker.test",body:{url:URL}})).status,403);
});

test("the site downloads a registered APK, stores it privately and serves a signed site URL",async()=>{
  const {request,env,objects}=fixture();
  const build={versionCode:NEXT_VERSION,versionName:"1.1",url:APK_URL,sha256:APK_HASH,size:APK.length,signerSha256:SIGNER,commit:COMMIT};
  assert.equal((await request("/api/internal/apk",{method:"POST",body:build,headers:{Authorization:"Bearer "+TOKEN}})).status,201);
  const preview=await request("/api/admin/apk/preview",{auth:true,method:"POST",body:{url:APK_URL}});
  assert.deepEqual(await preview.json(),{versionCode:NEXT_VERSION,versionName:"1.1",sha256:APK_HASH,size:APK.length,commit:COMMIT});
  const published=await request("/api/admin/releases",{auth:true,method:"POST",body:{kind:"apk",url:APK_URL,title:"Nova versão",notes:"Correções",minVersion:120}});
  assert.equal(published.status,201);
  assert.equal(objects.size,1);
  assert.equal((await env.DB.prepare("SELECT kind FROM releases").first()).kind,"apk");

  const current=await manifest(await request(`/api/v1/update?versionCode=${VERSION}&protocol=3`));
  assert.equal(current.schema,3);
  assert.equal(current.content,null);
  assert.equal(current.apk.versionCode,NEXT_VERSION);
  assert.equal(current.apk.signerSha256,SIGNER);
  assert.equal(current.apk.url,`${SITE}/api/v1/apk/${NEXT_VERSION}/${APK_HASH}`);
  const served=await request(`/api/v1/apk/${NEXT_VERSION}/${APK_HASH}`);
  assert.equal(served.status,200);
  assert.equal(served.headers.get("Content-Type"),"application/vnd.android.package-archive");
  assert.equal(served.headers.get("Cache-Control"),"private, no-store");
  assert.deepEqual(new Uint8Array(await served.arrayBuffer()),APK);
  assert.equal((await request(`/api/v1/apk/${NEXT_VERSION}/${"0".repeat(64)}`)).status,404);
});

test("legacy APK clients retain a GitHub bootstrap offer and receive a signed content withdrawal",async()=>{
  const {request}=fixture();
  const build={versionCode:NEXT_VERSION,versionName:"1.1",url:APK_URL,sha256:APK_HASH,size:APK.length,signerSha256:SIGNER,commit:COMMIT};
  await request("/api/internal/apk",{method:"POST",body:build,headers:{Authorization:"Bearer "+TOKEN}});
  await request("/api/admin/releases",{auth:true,method:"POST",body:{kind:"apk",url:APK_URL,title:"Nova versão",minVersion:120}});
  const old=await manifest(await request(`/api/v1/update?versionCode=${VERSION}&protocol=2&revision=8`));
  assert.equal(old.schema,2);
  assert.equal(old.apk.url,APK_URL);
  assert.equal(old.content.files.length,0);
  assert.deepEqual(old.content.withdrawn.map(file=>file.path),["updates/home.json","updates/interface.json"]);
  const legacy=await manifest(await request(`/api/v1/update?versionCode=${VERSION}&protocol=1`));
  assert.equal(legacy.schema,1);
  assert.equal(legacy.apk.url,APK_URL);
  assert.equal(legacy.content,null);
});

test("retraction stops new offers and deletes the private APK object",async()=>{
  const {request,objects}=fixture();
  const build={versionCode:NEXT_VERSION,versionName:"1.1",url:APK_URL,sha256:APK_HASH,size:APK.length,signerSha256:SIGNER,commit:COMMIT};
  await request("/api/internal/apk",{method:"POST",body:build,headers:{Authorization:"Bearer "+TOKEN}});
  const result=await request("/api/admin/releases",{auth:true,method:"POST",body:{kind:"apk",url:APK_URL,title:"Nova versão",minVersion:120}});
  const revision=(await result.json()).revision;
  assert.equal(objects.size,1);
  assert.equal((await request(`/api/admin/releases/${revision}`,{auth:true,method:"DELETE"})).status,200);
  assert.equal(objects.size,0);
  assert.equal((await request(`/api/v1/apk/${NEXT_VERSION}/${APK_HASH}`)).status,404);
  assert.equal((await manifest(await request(`/api/v1/update?versionCode=${VERSION}&protocol=3`))).apk,null);
});

test("direct APK offers do not fetch the source or use R2 and preserve legacy clients",async()=>{
  const {request, objects, calls}=fixture();
  const build={delivery:"direct",versionCode:NEXT_VERSION,versionName:"1.2",sha256:APK_HASH,
    size:APK.length,signerSha256:SIGNER,commit:COMMIT};
  const source="https://releases.downloads-fcc.org:8080/assets/fcc?download=1#apk";
  const signed=await proof(build);
  assert.equal((await request("/api/internal/apk/proof",{method:"POST",body:{
    ...signed,payload:base64url(enc.encode(JSON.stringify({...build,sha256:"0".repeat(64)})))}})).status,401);
  assert.equal((await request("/api/internal/apk/proof",{method:"POST",body:signed})).status,201);
  assert.equal((await request("/api/internal/apk/proof",{method:"POST",body:signed})).status,201);
  assert.equal((await request("/api/admin/apk/builds")).status,401);
  const builds=await (await request("/api/admin/apk/builds",{auth:true})).json();
  assert.equal(builds.builds[0].versionCode,NEXT_VERSION);
  const input={delivery:"direct",url:source,versionCode:NEXT_VERSION};
  const wrong=await request("/api/admin/releases",{auth:true,method:"POST",body:{...input,kind:"apk",title:"APK",minVersion:120,sha256:"0".repeat(64)}});
  assert.equal(wrong.status,409);
  const publication={...input,kind:"apk",title:"APK",minVersion:1,sha256:builds.builds[0].sha256,
    requestId:"351fff09-f6c5-4cca-a5af-64dcd989bcfa"};
  const offer=await request("/api/admin/releases",{auth:true,method:"POST",body:publication});
  assert.equal(offer.status,201);
  const published=await offer.json();
  assert.deepEqual((await (await request("/api/admin/apk/builds",{auth:true})).json()).builds,[]);
  assert.deepEqual(await (await request("/api/admin/releases",{auth:true,method:"POST",body:publication})).json(),published);
  assert.equal((await manifest(await request(`/api/v1/update?versionCode=${VERSION}&protocol=4`))).apk.url,source);
  for(const protocol of [1,2,3]){
    assert.equal((await manifest(await request(`/api/v1/update?versionCode=${VERSION}&protocol=${protocol}`))).apk,null);
  }
  assert.equal((await request(`/api/v1/apk/${NEXT_VERSION}/${APK_HASH}`)).status,404);
  assert.equal((await (await request("/api/v1/releases")).text()).includes("downloads-fcc.org"),false);
  assert.equal((await request(`/api/admin/releases/${published.revision}`,{auth:true,method:"DELETE"})).status,200);
  assert.equal((await manifest(await request(`/api/v1/update?versionCode=${VERSION}&protocol=4`))).apk,null);
  assert.equal(objects.size,0);
  assert.ok(calls.every(url=>url===TEAM+"/cdn-cgi/access/certs"));
});

test("direct sources reject unsafe links and unregistered packages before offering anything",async()=>{
  const {request}=fixture();
  const urls=["http://downloads-fcc.org/app.apk","https://127.1/app.apk","https://[::1]/app.apk",
    "https://foo.local/app.apk","https://files.home.arpa/app.apk",
    "https://a:b@downloads-fcc.org/app.apk",SITE+"/another-endpoint"];
  for(const url of urls){
    const result=await request("/api/admin/apk/preview",{auth:true,method:"POST",body:{delivery:"direct",versionCode:NEXT_VERSION,url}});
    assert.equal(result.status,400,url);
  }
  assert.equal((await request("/api/admin/apk/preview",{auth:true,method:"POST",body:{
    delivery:"direct",versionCode:NEXT_VERSION,url:"https://cdn-downloads.org/d/opaque"}})).status,404);
});

test("the site update route is private and available to the authenticated admin",async()=>{
  const {request,calls}=fixture();
  assert.equal((await request("/api/admin/site-update")).status,401);
  assert.equal((await request("/api/admin/site-update",{method:"POST",auth:true,origin:"https://other.example.test",body:{commit:COMMIT}})).status,403);
  const status=await request("/api/admin/site-update",{auth:true});
  assert.equal(status.status,200);
  assert.deepEqual(await status.json(),{configured:false});
  assert.equal((await request("/api/admin/site-update?refresh=1",{auth:true})).status,200);
  assert.deepEqual(calls.filter(url=>url.includes("github.com")),[]);
});

test("only an authenticated same-origin deletion can purge withdrawn publications as one batch", async () => {
  const {request,env}=fixture();
  await request("/api/admin/releases",{auth:true});
  const add=async (key,url,removed,code,hash=APK_HASH) => {
    const row=await env.DB.prepare(`INSERT INTO releases(publish_key,kind,mode,title,notes,min_version,max_version,apk_version,apk_name,apk_url,apk_sha256,removed_at)
      VALUES (?,'apk','notice',?,'notas privadas',1,100,?,'1.0',?,?,?) RETURNING revision`)
      .bind(key,key,code,url,hash,removed).first();
    await env.DB.prepare("INSERT INTO audiences VALUES (?,0,'[]')").bind(key).all();
    await env.DB.prepare("INSERT INTO release_audit(revision,action,actor) VALUES (?,'publish',?)").bind(row.revision,EMAIL).all();
    return row.revision;
  };
  const a=await add("a",null,"2026-12-01",133);
  const b=await add("b",null,"2026-12-01",134);
  const live=await add("live",APK_URL,null,132);
  const paused=await add("paused",APK_URL,"2026-12-01",130);
  const untouched=await add("not selected",null,"2026-12-01",131);
  const send=(revisions,extra={})=>request("/api/admin/releases/purge",{method:"POST",auth:true,body:{revisions},...extra});
  assert.equal((await send([a],{auth:false})).status,401);
  assert.equal((await send([a],{origin:"https://different.example.test"})).status,403);
  assert.equal((await send([a,a])).status,400);
  assert.equal((await send([a,live])).status,409);
  assert.equal((await send([a,paused])).status,409);
  assert.equal((await send([a,999])).status,409);
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM release_audit").first()).n,5);
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM audiences").first()).n,5);
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM release_identities").first()).n,0);
  const response=await send([b,a]);
  assert.equal(response.status,200);
  assert.deepEqual((await response.json()).purged.sort((x,y)=>x-y),[a,b]);
  const history=await (await request("/api/admin/releases",{auth:true})).json();
  assert.deepEqual(history.releases.map(row=>row.revision),[untouched,paused,live]);
  assert.deepEqual(history.totals,{live:1,removed:2});
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM release_audit").first()).n,3);
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM audiences").first()).n,3);
  assert.deepEqual((await env.DB.prepare("SELECT code,hash FROM release_identities ORDER BY code").all()).results
    .map(row=>[row.code,row.hash]),[[133,APK_HASH],[134,APK_HASH]]);
  const {audience}=await import("./distribution.mjs");
  assert.deepEqual((await audience(env.DB,3,140)).map(row=>row.code),[134,133,132]);
  assert.equal((await send([a])).status,409);
});
