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

function fixture(android){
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
    if(android && String(url).startsWith("https://android.googleapis.com/attestation/"))return android(url);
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

async function releaseOb(request,code=NEXT_VERSION,hash=APK_HASH){
  const result=await request("/api/admin/obs",post({action:"release",code,hash}));
  assert.equal(result.status,200);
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
  assert.equal((await request("/api/admin/releases",post({kind:"apk",url:APK_URL,title:"Nova versão",minVersion:120}))).status,409);
  await releaseOb(request);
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
  await releaseOb(request);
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
  await releaseOb(request);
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
  assert.deepEqual((await (await request("/api/admin/apk/builds",{auth:true})).json()).builds,[]);
  assert.equal((await request("/api/admin/releases",post({kind:"apk",title:"APK",delivery:"direct",url:source,
    versionCode:NEXT_VERSION,minVersion:1,sha256:APK_HASH}))).status,409);
  await releaseOb(request);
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

const artifact={versionCode:133,versionName:"OB55",sha256:APK_HASH,size:APK.length,signerSha256:SIGNER,commit:COMMIT,parts:[APK_HASH]};
const post=body=>({method:"POST",body,auth:true});
test("signed parts, atomic registration, OB controls, range continuation and IP quota",async()=>{
  const {request,env,calls}=fixture();
  const path="/api/internal/apk/proof",data=await proof(artifact);
  assert.equal((await request(path,post(data))).status,409);
  assert.equal(await env.DB.prepare("SELECT * FROM built_apks").first(),null);
  let stored;
  env.APK_STORE.put=async(key,body,opts)=>{
    const bytes=await new Response(body).arrayBuffer();
    assert.equal(await digest(bytes),opts.sha256);
    stored={size:bytes.byteLength,checksums:{sha256:await crypto.subtle.digest("SHA-256",bytes)}};
    return stored;
  };
  env.APK_STORE.head=async()=>stored;
  env.APK_STORE.get=async()=>new Response(APK);
  const part=await makeHandler()(new Request(SITE+"/api/internal/apk/part/0",{method:"PUT",body:APK,headers:{
    "CF-Connecting-IP":"192.0.2.10","Content-Length":String(APK.length),"X-Build-Proof":JSON.stringify(data)}}),env);
  assert.equal(part.status,200);
  for(let i=0;i<2;i++)assert.equal((await request(path,post(data))).status,201);
  const obs=await (await request("/api/admin/obs",{auth:true})).json();
  assert.equal(obs[0].ob,"OB55");
  assert.equal(obs[0].method,"r2");
  assert.equal(obs[0].state,"pending");
  const list=async()=>await (await request("/api/admin/builds",{auth:true})).json();
  assert.deepEqual((await list()).eligible,[]);
  const release={action:"release",code:133,hash:APK_HASH};
  assert.equal((await request("/api/admin/obs",{...post(release),auth:false})).status,401);
  assert.equal((await request("/api/admin/obs",{...post(release),origin:"https://other.test"})).status,403);
  assert.equal((await request("/api/admin/obs",post({...release,hash:"0".repeat(64)}))).status,409);
  for(const state of ["active","retired","suspended","blocked"]){
    assert.equal((await request("/api/admin/obs",post({code:133,hash:APK_HASH,state}))).status,409);
  }
  await releaseOb(request);
  assert.equal((await request(path,post(data))).status,201);
  assert.equal((await list()).eligible[0].code,133);
  assert.equal((await request("/api/v1/apk/133/"+APK_HASH)).status,404);
  assert.equal((await manifest(await request("/api/v1/update?versionCode=132&protocol=4"))).apk,null);
  assert.equal((await request("/api/admin/releases",post({kind:"apk",delivery:"hosted",versionCode:133,title:"Atualizar"}))).status,201);
  const legacy=await manifest(await request("/api/v1/update?versionCode=132&protocol=3"));
  assert.equal(legacy.apk.sha256,APK_HASH);
  const url="/api/v1/apk/133/"+APK_HASH;
  for(const state of ["retired","suspended","blocked","active"]){
    assert.equal((await request("/api/admin/obs",post({code:133,hash:APK_HASH,state}))).status,200);
    const offer=await manifest(await request("/api/v1/update?versionCode=132&protocol=4"));
    assert.equal(!!offer.apk,state==="active");
    if(state!=="active")assert.equal((await request(url)).status,404);
  }
  const start=await request(url,{headers:{Range:"bytes=0-4"}});
  assert.equal(start.status,206);
  assert.equal(await start.text(),dec.decode(APK.slice(0,5)));
  const rest=await request(url,{headers:{Range:"bytes=5-","X-FCC-Transfer":start.headers.get("X-FCC-Transfer")}});
  assert.equal(await rest.text(),dec.decode(APK.slice(5)));
  for(let i=0;i<2;i++)assert.equal(await (await request(url)).text(),dec.decode(APK));
  const limited=await request(url);
  assert.equal(limited.status,429);
  assert.ok(Number(limited.headers.get("Retry-After"))>1190);
  const ticket=start.headers.get("X-FCC-Transfer");
  assert.equal(rest.headers.get("X-FCC-Transfer"),ticket);
  // Delivery can fail after the server has closed the stream, and retries can
  // have the same offset or the last ticket seen before the interruption.
  const retried=await request(url,{headers:{Range:"bytes=5-","X-FCC-Transfer":ticket}});
  assert.equal(retried.status,206);
  assert.equal(await retried.text(),dec.decode(APK.slice(5)));
  const advanced=await request(url,{headers:{Range:"bytes=6-","X-FCC-Transfer":ticket}});
  assert.equal(advanced.status,206);
  assert.equal(await advanced.text(),dec.decode(APK.slice(6)));
  for(const [range,token] of [["bytes=5-",ticket],["bytes=6-","wrong"],["bytes=0-",ticket]]){
    assert.equal((await request(url,{headers:{Range:range,"X-FCC-Transfer":token}})).status,429);
  }
  assert.equal((await env.DB.prepare("SELECT COUNT(*) n FROM transfers").first()).n,3);
  assert.equal((await (await request("/api/admin/metrics",{auth:true})).json()).downloads,3);
  await env.DB.prepare("UPDATE transfers SET started=started-1200001").all();
  assert.equal((await request(url)).status,200);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) n FROM transfers WHERE client IS NULL").first()).n,3);
  assert.equal((await request("/api/admin/builds",{auth:true})).status,200);
  assert(!calls.some(x=>x.includes("api.github.com")));
});

test("deleting one OB hides only that record and keeps its APK, publication and policy",async()=>{
  const {env,request}=fixture();
  const route="/api/admin/obs", body={code:133,hash:APK_HASH};
  const del={method:"DELETE",auth:true,body};
  const list=async()=>await (await request(route,{auth:true})).json();
  await list();
  await env.DB.prepare("INSERT INTO built_apks(version_code,version_name,url,sha256,size,signer_sha256,commit_sha) VALUES(?,?,?,?,?,?,?)")
    .bind(133,"OB55","urn:fcc:build:133:"+APK_HASH,APK_HASH,APK.length,SIGNER,COMMIT).all();
  await env.DB.prepare("INSERT INTO staged VALUES(?,?,1,unixepoch())").bind(133,APK_HASH).all();
  const key="releases/"+APK_HASH+"/0";
  await env.APK_STORE.put(key,APK,{});
  const other="f".repeat(64);
  await env.DB.prepare("INSERT INTO release_identities VALUES(?,?,?)").bind(133,other,1).all();
  await releaseOb(request);
  assert.equal((await request("/api/admin/releases",post({kind:"apk",delivery:"hosted",versionCode:133,title:"Atualizar"}))).status,201);
  assert.equal((await request(route,post({...body,state:"blocked"}))).status,200);
  assert.equal((await request(route,{...del,auth:false})).status,401);
  assert.equal((await request(route,{...del,origin:"https://other.test"})).status,403);
  assert.equal((await request(route,{...del,body:{...body,code:999}})).status,404);
  assert.equal((await list()).length,2);
  for(let i=0;i<2;i++){
    const response=await request(route,del);
    assert.equal(response.status,200);
    assert.deepEqual(await response.json(),{deleted:true});
  }
  assert.deepEqual((await list()).map(x=>x.hash),[other]);
  assert.equal((await request(route,post({...body,state:"active"}))).status,404);
  assert.equal((await env.DB.prepare("SELECT state FROM ob_policy WHERE code=? AND hash=?").bind(133,APK_HASH).first()).state,"blocked");
  assert.equal((await env.DB.prepare("SELECT count(*) n FROM releases WHERE apk_version=133 AND removed_at IS NULL").first()).n,1);
  assert.equal((await env.DB.prepare("SELECT count(*) n FROM built_apks WHERE version_code=133").first()).n,1);
  assert.equal((await env.APK_STORE.head(key)).size,APK.length);
  const download=await request("/api/admin/download/133/"+APK_HASH,{auth:true});
  assert.equal(download.status,200);
  assert.equal(await download.text(),dec.decode(APK));
  assert.equal((await request("/api/v1/apk/133/"+APK_HASH)).status,404);
});

test("private APK downloads resume using browser ranges and keep admin access",async()=>{
  const {env,request}=fixture();
  const route="/api/admin/download/133/"+APK_HASH;
  await request("/api/admin/builds",{auth:true});
  await env.DB.prepare("INSERT INTO built_apks(version_code,version_name,url,sha256,size,signer_sha256,commit_sha) VALUES(?,?,?,?,?,?,?)")
    .bind(133,"OB55","urn:fcc:build:133:"+APK_HASH,APK_HASH,APK.length,SIGNER,COMMIT).all();
  await env.DB.prepare("INSERT INTO staged VALUES(?,?,1,unixepoch())").bind(133,APK_HASH).all();
  await env.APK_STORE.put("releases/"+APK_HASH+"/0",APK,{});

  assert.equal((await request(route,{headers:{Range:"bytes=7-"}})).status,401);
  const resumed=await request(route,{auth:true,headers:{Range:"bytes=7-"}});
  assert.equal(resumed.status,206);
  assert.equal(resumed.headers.get("Accept-Ranges"),"bytes");
  assert.equal(resumed.headers.get("Content-Range"),"bytes 7-"+(APK.length-1)+"/"+APK.length);
  assert.equal(resumed.headers.get("Content-Length"),String(APK.length-7));
  assert.equal(resumed.headers.get("ETag"),'"'+APK_HASH+'"');
  assert.equal(await resumed.text(),dec.decode(APK.slice(7)));
  const suffix=await request(route,{auth:true,headers:{Range:"bytes=-4"}});
  assert.equal(suffix.status,206);
  assert.equal(await suffix.text(),dec.decode(APK.slice(-4)));
  const invalid=await request(route,{auth:true,headers:{Range:"bytes="+APK.length+"-"}});
  assert.equal(invalid.status,416);
  assert.equal(invalid.headers.get("Content-Range"),"bytes */"+APK.length);
  const full=await request(route,{auth:true,headers:{Range:"bytes=7-","If-Range":'"stale"'}});
  assert.equal(full.status,200);
  assert.equal(full.headers.get("Content-Length"),String(APK.length));
  assert.equal(await full.text(),dec.decode(APK));
  assert.equal((await env.DB.prepare("SELECT count(*) n FROM transfers").first()).n,0);
});

test("signed reports, ban/unban, scoped filtering, cursor and replay protection",async()=>{
  const {env,request}=fixture();
  const id="d".repeat(64),now=Date.now();
  const {generateKeyPairSync,sign}=await import("node:crypto");
  const keys=generateKeyPairSync("ec",{namedCurve:"prime256v1"});
  assert.equal((await request("/api/admin/devices",{auth:true})).status,200);
  await env.DB.prepare("INSERT INTO devices VALUES(?,?,?,?,?,?,?)").bind(id,133,APK_HASH,
    keys.publicKey.export({type:"spki",format:"pem"}),now,now-1,now+60000).all();
  async function report(time){
    const report=JSON.stringify({model:"Phone",android:34,events:Array.from({length:20},()=>({at:now,
      level:"ERROR",source:"Update",context:"invalid",extra:"discard"}))});
    const message="fcc-presence-v2:"+[id,133,APK_HASH,time,await digest(enc.encode(report))].join(":");
    return request("/api/v1/presence",{method:"POST",body:{id,code:133,hash:APK_HASH,time,report,
      signature:sign("sha256",Buffer.from(message),keys.privateKey).toString("base64")}});
  }
  await env.DB.prepare("INSERT INTO ob_policy VALUES(?,?,'OB55','active','{}')").bind(133,APK_HASH).all();
  const {sourceHash}=await import("./presence.mjs");
  const signed=new Request(SITE,{headers:{
    "X-FCC-ID":id,"X-FCC-Time":String(now),
    "X-FCC-Signature":sign("sha256",Buffer.from("fcc-update-v1:"+[id,133,APK_HASH,now].join(":")),keys.privateKey).toString("base64")
  }});
  for(const [state,status] of [["suspended",423],["blocked",451],["retired",200],["active",200]]){
    await env.DB.prepare("UPDATE ob_policy SET state=? WHERE code=133").bind(state).all();
    assert.equal(await sourceHash(env.DB,signed,133),status===200?APK_HASH:"");
    if(status!==200)assert.equal((await report(now)).status,status);
  }
  for(let t=0;t<3;t++) assert.equal((await report(now+t)).status,200);
  assert.equal((await report(now+2)).status,409);
  const path="/api/admin/logs?id="+id+"&level=ERROR";
  assert.equal((await request(path)).status,401);
  const {items,more}=await (await request(path,{auth:true})).json();
  assert.equal(items.length,50);assert(more);assert(!items[0].data.includes("discard"));
  const last=items.at(-1);
  assert.equal((await (await request(path+"&at="+last.at+"&seq="+last.seq,{auth:true})).json()).items.length,10);
  for(const banned of [true,false]){
    assert.equal((await request("/api/admin/ban",post({id,banned}))).status,200);
    assert.equal((await report(now+3)).status,banned?451:200);
    assert.equal(await sourceHash(env.DB,signed,133),banned?"":APK_HASH);
    const page=await (await request("/api/admin/devices?filter=banned",{auth:true})).json();
    assert.equal(page.count,+banned);
  }
});

test("external link is bound to signed bytes before registration and publication",async()=>{
  const {request,env}=fixture();
  await request("/api/admin/builds",{auth:true});
  await env.DB.prepare("INSERT INTO jobs VALUES(133,'OB55','15',unixepoch())").all();
  await env.DB.prepare("INSERT INTO build_events VALUES(133,'external','queued',NULL,0)").all();
  const bytes=Uint8Array.of(80,75,3,4,1,2,3);
  const sha256=await digest(bytes);
  const data=await proof({...artifact,delivery:"external",size:bytes.length,sha256,parts:[sha256]});
  const staged=await request("/api/internal/apk/proof",post(data));
  assert.deepEqual(await staged.json(),{waitingForLink:true});
  assert.equal(await env.DB.prepare("SELECT * FROM built_apks").first(),null);
  const {attachLink}=await import("./distribution.mjs");
  const link={code:133,url:"https://cdn.example.org/apk"};
  await assert.rejects(attachLink(env,link,SITE,async()=>new Response(Uint8Array.of(80,75,3,4,1,2,5))),{status:409});
  assert.equal(await env.DB.prepare("SELECT * FROM built_apks").first(),null);
  await attachLink(env,link,SITE,async()=>new Response(bytes));
  await releaseOb(request,133,sha256);
  const {publishManualApk}=await import("./store.mjs");
  await publishManualApk(env.DB,{versionCode:133,versionName:"OB55",title:"OB55",url:link.url},EMAIL,SIGNER,SITE,async()=>new Response(bytes));
  const update=await manifest(await request("/api/v1/update?versionCode=132&protocol=4"));
  assert.equal(update.apk.url,link.url);
  assert.equal(update.apk.sha256,sha256);
});

test("automatic build code, signed GitHub events, no GitHub reads for normal refresh",async()=>{
  const {request,env}=fixture();
  const {dispatch,builds}=await import("./distribution.mjs");
  const {createHmac,generateKeyPairSync}=await import("node:crypto");
  Object.assign(env,{GITHUB_APP_ID:"1",GITHUB_INSTALLATION_ID:"2",WORKFLOW_SECRET:"test",
    GITHUB_APP_KEY:generateKeyPairSync("rsa",{modulusLength:2048}).privateKey.export({format:"pem",type:"pkcs8"})});
  await request("/api/admin/builds",{auth:true});
  await env.DB.prepare("INSERT INTO jobs VALUES(131,'prev','1',unixepoch())").all();
  await env.DB.prepare("INSERT INTO release_identities VALUES(?,?,?)").bind(132,APK_HASH,1).all();
  let calls=0;
  const github=async(url,init)=>{
    calls++;
    if(url.endsWith("/access_tokens"))return Response.json({token:"test"});
    assert.equal(JSON.parse(init.body).inputs.release_version_code,"133");
    assert.equal(JSON.parse(init.body).inputs.delivery,"r2");
    return Response.json({workflow_run_id:15});
  };
  await assert.rejects(dispatch(env,{ob:"OB55",method:"external"},github),e=>e.status===400);
  await dispatch(env,{ob:"OB55",method:"r2"},github);
  const date=new Date().toISOString();
  const body={repository:{full_name:"Jonathha/free-claude-code"},workflow_run:{display_title:"FCC release 133",
    id:15,path:".github/workflows/git-runtime.yml",head_branch:"main",event:"workflow_dispatch",
    created_at:date,updated_at:date,status:"completed",conclusion:"failure"}};
  const path="/api/internal/apk/workflow";
  const headers={"Content-Length":String(JSON.stringify(body).length)};
  assert.equal((await request(path,{method:"POST",headers,body})).status,401);
  async function event(changes){
    const event={...body,workflow_run:{...body.workflow_run,...changes}};
    const payload=JSON.stringify(event);
    const sig=createHmac("sha256","test").update(payload).digest("hex");
    assert.equal((await request(path,{method:"POST",body:event,headers:{
      "Content-Length":String(payload.length),"X-Hub-Signature-256":"sha256="+sig
    }})).status,200);
  }
  const state=async()=>(await builds(env,github)).jobs[0].status;
  await event({status:"in_progress",conclusion:null,id:999});
  assert.equal(await state(),"queued");
  await event({status:"in_progress",conclusion:null});
  assert.equal(await state(),"in_progress");
  await event({status:"requested",conclusion:null});
  assert.equal(await state(),"in_progress");
  await event({});
  await event({});
  await event({status:"in_progress",conclusion:null});
  for(let i=0;i<3;i++)assert.equal(await state(),"failure");
  assert.equal(calls,2);
});

test("build settings select automatic or manual Android versions without publishing",async()=>{
  const {request,env}=fixture();
  const {dispatch,builds}=await import("./distribution.mjs");
  const {generateKeyPairSync}=await import("node:crypto");
  Object.assign(env,{GITHUB_APP_ID:"3",GITHUB_INSTALLATION_ID:"4",
    GITHUB_APP_KEY:generateKeyPairSync("rsa",{modulusLength:2048}).privateKey.export({format:"pem",type:"pkcs8"})});
  assert.equal((await request("/api/admin/builds",{auth:true})).status,200);
  await env.DB.prepare("INSERT INTO release_identities VALUES(?,?,?)").bind(132,APK_HASH,1).all();
  const calls=[];
  const github=async(url,init)=>{
    if(url.endsWith("/access_tokens"))return Response.json({token:"version-test"});
    assert.ok(url.endsWith("/dispatches"));
    calls.push(JSON.parse(init.body).inputs);
    return Response.json({workflow_run_id:20+calls.length});
  };
  assert.equal((await builds(env,github)).nextVersionCode,133);
  const manual={versionMode:"manual",versionCode:140,versionName:"2.5",ob:"Aurora"};
  await assert.rejects(dispatch(env,{...manual,versionCode:132},github),{status:400});
  await assert.rejects(dispatch(env,{...manual,versionName:""},github),{status:400});
  await assert.rejects(dispatch(env,{...manual,ob:"invalid\nname"},github),{status:400});
  assert.equal(calls.length,0);
  await assert.rejects(dispatch(env,{versionMode:"auto",runTests:"true"},github),{status:400});
  const auto=await dispatch(env,{versionMode:"auto",ob:"Primeira automática"},github);
  assert.equal(auto.code,133);
  assert.equal(calls[0].release_version_name,"133");
  assert.equal(calls[0].run_tests,"false");
  assert.equal(calls[0].run_updater_tests,"false");
  assert.equal((await builds(env,github)).jobs[0].ob,"Primeira automática");
  const custom=await dispatch(env,{...manual,runTests:true},github);
  assert.equal(custom.code,140);
  assert.equal(calls[1].release_version_code,"140");
  assert.equal(calls[1].release_version_name,"2.5");
  assert.equal(calls[1].delivery,"r2");
  assert.equal(calls[1].run_tests,"true");
  assert.equal(calls[1].run_updater_tests,"true");
  assert.equal((await builds(env,github)).nextVersionCode,141);
  await assert.rejects(dispatch(env,manual,github),{status:400});
  const built={...artifact,versionCode:140,versionName:"2.5",delivery:"r2"};
  env.APK_STORE.head=async()=>({size:APK.length,checksums:{sha256:await crypto.subtle.digest("SHA-256",APK)}});
  assert.equal((await request("/api/internal/apk/proof",post(await proof({...built,versionName:"Aurora"})))).status,409);
  for(let i=0;i<2;i++) assert.equal((await request("/api/internal/apk/proof",post(await proof(built)))).status,201);
  assert.equal((await builds(env,github)).files[0].name,"2.5");
  const obs=await (await request("/api/admin/obs",{auth:true})).json();
  assert.deepEqual([obs[0].ob,obs[0].name,obs[0].live],["Aurora","2.5",0]);
  assert.equal((await env.DB.prepare("SELECT count(*) n FROM releases").first()).n,0);
  assert.equal((await request("/api/v1/apk/140/"+APK_HASH)).status,404);
  assert.equal(calls.length,2);
});

test("a late build request cannot reserve a code below another accepted build",async()=>{
  const {env,request}=fixture();
  const {dispatch}=await import("./distribution.mjs");
  const {generateKeyPairSync}=await import("node:crypto");
  Object.assign(env,{GITHUB_APP_ID:"7",GITHUB_INSTALLATION_ID:"8",
    GITHUB_APP_KEY:generateKeyPairSync("rsa",{modulusLength:2048}).privateKey.export({format:"pem",type:"pkcs8"})});
  await request("/api/admin/builds",{auth:true});
  const entered=Promise.withResolvers(),resume=Promise.withResolvers();
  let tokenCalls=0;
  const dispatched=[];
  const github=async(url,init)=>{
    if(url.endsWith("/access_tokens")){
      if(++tokenCalls===1){entered.resolve();await resume.promise;}
      return Response.json({token:"race-test"});
    }
    dispatched.push(JSON.parse(init.body).inputs.release_version_code);
    return new Response(null,{status:204});
  };
  const pending=dispatch(env,{versionMode:"auto"},github);
  await entered.promise;
  try {
    assert.equal((await dispatch(env,{versionMode:"manual",versionCode:10,versionName:"1.0"},github)).code,10);
  } finally { resume.resolve(); }
  await assert.rejects(pending,{status:409});
  assert.deepEqual(dispatched,["10"]);
  assert.deepEqual((await env.DB.prepare("SELECT code FROM build_events").all()).results.map(x=>x.code),[10]);
});

test("durable logs acknowledge committed batches and tolerate a lost response",async()=>{
  const {env,request}=fixture();
  const id="e".repeat(64),now=Date.now();
  const {generateKeyPairSync,sign}=await import("node:crypto");
  const keys=generateKeyPairSync("ec",{namedCurve:"prime256v1"});
  await request("/api/admin/devices",{auth:true});
  await env.DB.prepare("INSERT INTO devices VALUES(?,?,?,?,?,?,?)").bind(id,133,APK_HASH,
    keys.publicKey.export({type:"spki",format:"pem"}),now,now-1,now+60000).all();
  let time=now;
  async function send(events){
    time++;
    const report=JSON.stringify({model:"Phone",android:34,events});
    const message="fcc-presence-v2:"+[id,133,APK_HASH,time,await digest(enc.encode(report))].join(":");
    return request("/api/v1/presence",{method:"POST",body:{id,code:133,hash:APK_HASH,time,report,
      signature:sign("sha256",Buffer.from(message),keys.privateKey).toString("base64")}});
  }
  assert.equal((await (await send([])).json()).logProtocol,1);
  const events=Array.from({length:121},(_,i)=>({at:now-172800000,level:"WARN",source:"UI",
    context:"main",uid:i.toString(16).padStart(32,"0")}));
  assert.equal((await send(events.slice(0,25))).status,400);
  assert.equal((await send([events[0],{...events[1],uid:"invalid"}])).status,400);
  assert.equal((await send(events.slice(0,20))).status,200);
  for(let i=0;i<events.length;i+=20){
    const batch=events.slice(i,i+20);
    const response=await send(batch);
    assert.equal(response.status,200);
    assert.equal((await response.json()).ack,batch.at(-1).uid);
  }
  assert.equal((await env.DB.prepare("SELECT COUNT(*) n FROM events WHERE id=?").bind(id).first()).n,121);
});

test("R2 deletion requires admin, same origin, exact build and withdraws only stored offers",async()=>{
  const {request,env,objects}=fixture();
  const route="/api/admin/r2/delete", body={code:133,hash:APK_HASH};
  assert.equal((await request(route,{...post(body),auth:false})).status,401);
  assert.equal((await request(route,{...post(body),origin:"https://other.test"})).status,403);
  assert.equal((await request(route,{auth:true})).status,405);
  assert.equal((await request(route,post(body))).status,409);
  const db=env.DB;
  await db.prepare("INSERT INTO built_apks VALUES(133,'OB55',?,?,?,?,?)").bind("urn:fcc:build:133:"+APK_HASH,APK_HASH,APK.length,SIGNER,COMMIT).all();
  await db.prepare("INSERT INTO staged VALUES(133,?,1,unixepoch())").bind(APK_HASH).all();
  const key="releases/"+APK_HASH+"/0";
  objects.set(key,{bytes:APK});
  objects.set("unrelated",{bytes:APK});
  await releaseOb(request);
  const offer={kind:"apk",delivery:"hosted",versionCode:133,title:"Atualizar"};
  const {revision}=await (await request("/api/admin/releases",post(offer))).json();
  assert.ok(revision);
  await db.prepare(`INSERT INTO releases(publish_key,kind,mode,title,notes,min_version,max_version,apk_version,apk_sha256,apk_url)
    VALUES('manual:other','apk','notice','external','',1,132,133,?,'https://example.org/file.apk')`).bind(APK_HASH).all();
  assert.equal((await request(route,post({...body,hash:"e".repeat(64)}))).status,409);
  assert(objects.has(key));
  const obs=async()=>(await (await request("/api/admin/obs",{auth:true})).json())[0];
  assert.equal((await obs()).storage,"stored");
  for(let i=0;i<2;i++)assert.equal((await request(route,post(body))).status,200);
  assert.deepEqual([...objects.keys()],["unrelated"]);
  assert.equal((await obs()).storage,"deleted");
  assert.equal((await obs()).state,"active");
  assert.equal((await db.prepare("SELECT count(*) n FROM releases WHERE removed_at IS NULL AND apk_url LIKE 'https://example.org/%'").first()).n,1);
  assert.equal((await request("/api/admin/releases/"+revision+"/resume",post({}))).status,409);
  assert.equal((await request("/api/admin/releases",post(offer))).status,404);
  assert.equal((await request("/api/admin/download/133/"+APK_HASH,{auth:true})).status,404);
  assert.equal((await request("/api/v1/apk/133/"+APK_HASH)).status,404);
  assert.equal((await request("/api/internal/apk/proof",post(await proof(artifact)))).status,409);
  assert.equal((await db.prepare("SELECT actor FROM r2_removals").first()).actor,EMAIL);
});

test("private multipart cleanup survives partial R2 failure and keeps build history",async()=>{
  const {request,env,objects}=fixture();
  const route="/api/admin/r2/delete",body={code:133,hash:APK_HASH};
  await request("/api/admin/builds",{auth:true});
  const db=env.DB;
  await db.prepare("INSERT INTO built_apks VALUES(133,'OB55','urn:test',?,?,?,?)").bind(APK_HASH,33554433,SIGNER,COMMIT).all();
  await db.prepare("INSERT INTO staged VALUES(133,?,2,unixepoch())").bind(APK_HASH).all();
  await db.prepare("INSERT INTO build_events VALUES(133,'r2','ready',NULL,0)").all();
  const prefix="releases/"+APK_HASH+"/";
  for(const i of [0,1])objects.set(prefix+i,{bytes:APK});
  const remove=env.APK_STORE.delete;
  env.APK_STORE.delete=async key=>{if(key.endsWith("/1"))throw Error();await remove(key)};
  assert.equal((await request(route,post(body))).status,503);
  assert.equal(objects.size,1);
  assert.equal((await db.prepare("SELECT status FROM build_events").first()).status,"deleting");
  assert.equal((await (await request("/api/admin/obs",{auth:true})).json())[0].storage,"deleting");
  assert.equal((await db.prepare("SELECT * FROM staged").first()),null);
  env.APK_STORE.delete=remove;
  assert.equal((await request(route,post(body))).status,200);
  assert.equal(objects.size,0);
  assert.equal((await db.prepare("SELECT status FROM build_events").first()).status,"deleted");
  assert.ok(await db.prepare("SELECT 1 FROM built_apks").first());
});

test("legacy single-object R2 deletion disables its public download",async()=>{
  const {request,objects}=fixture();
  const build={...artifact,url:APK_URL};
  await request("/api/internal/apk",{method:"POST",body:build,headers:{Authorization:"Bearer "+TOKEN}});
  await releaseOb(request);
  assert.equal((await request("/api/admin/releases",post({kind:"apk",url:APK_URL,title:"Nova versão",minVersion:120}))).status,201);
  assert.equal(objects.size,1);
  assert.equal((await request("/api/admin/r2/delete",post({code:133,hash:APK_HASH}))).status,200);
  assert.equal(objects.size,0);
  assert.equal((await request("/api/v1/apk/133/"+APK_HASH)).status,404);
});

// Synthetic Android extension, real X.509 chain and ECDSA signatures. No device or Google calls.
async function syntheticChain(t,identity,code){
  const {execFileSync}=await import("node:child_process");
  const {mkdtempSync,writeFileSync,rmSync}=await import("node:fs");
  const {tmpdir}=await import("node:os");
  const cwd=mkdtempSync(tmpdir()+"/fcc-test-");
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const openssl=(...args)=>execFileSync("openssl",args,{cwd,stdio:"pipe"});
  const hex=n=>n.toString(16).padStart(2,"0");
  const der=(tag,data)=>{
    const n=data.length/2;
    assert(Number.isInteger(n)&&n<65536);
    const size=n>255?"82"+hex(n>>8)+hex(n&255):n>=128?"81"+hex(n):hex(n);
    return tag+size+data;
  };
  const seq=value=>der("30",value),oct=value=>der("04",value);
  const appId=oct(Buffer.from("com.aistudio.freeclaudecode.qx7mwp").toString("hex"));
  const pkg=seq(appId+der("02",hex(code)));
  const challenge=await digest(enc.encode("fcc-device-v1:"+identity));
  const key=["-newkey","ec","-pkeyopt","ec_paramgen_curve:prime256v1","-nodes"];
  openssl("req","-x509",...key,"-subj","/CN=LocalRoot","-addext","basicConstraints=critical,CA:TRUE","-keyout","ca.key","-out","ca.pem");
  openssl("req","-new",...key,"-subj","/CN=Phone","-keyout","leaf.key","-out","leaf.csr");
  const ca=openssl("x509","-in","ca.pem","-outform","DER").toString("base64");
  let serial=1;
  function issue({extension=true,hardware=true,locked="0101ff",state="0a0100",bootKey=oct("ab".repeat(32)),hash=oct("cd".repeat(32)),
                  wrapper="30",tag="bf8540",duplicate=false,omit=false,signer=SIGNER,corrupt=false}={}){
    const app=seq(der("31",pkg)+der("31",oct(signer)));
    const boot=der(tag,der(wrapper,bootKey+locked+state+hash));
    const level=hardware?"0a0101":"0a0100";
    const desc=seq("020103"+level+"020104"+level+oct(challenge)+"0400"+
      seq(der("bf8545",oct(app)))+seq(omit?"":duplicate?boot+boot:boot));
    const attestation=extension?"1.3.6.1.4.1.11129.2.1.17=DER:"+desc+"\n":"";
    writeFileSync(cwd+"/ext","basicConstraints=CA:FALSE\n"+attestation);
    const leaf=openssl("x509","-req","-in","leaf.csr","-CA","ca.pem","-CAkey","ca.key",
      "-set_serial",String(++serial),"-extfile","ext","-outform","DER");
    if(corrupt)leaf[leaf.length-1]^=1;
    return [leaf.toString("base64"),ca];
  }
  return {root:readFileSync(cwd+"/ca.pem","utf8"),key:readFileSync(cwd+"/leaf.key"),issue};
}

async function privateBuild({env,request},code=6){
  await request("/api/admin/builds",{auth:true});
  await env.DB.prepare("INSERT INTO built_apks(version_code,version_name,url,sha256,size,signer_sha256,commit_sha) VALUES(?,?,?,?,?,?,?)")
    .bind(code,"OB"+code,"urn:fcc:build:"+code+":"+APK_HASH,APK_HASH,APK.length,SIGNER,COMMIT).all();
  await env.DB.prepare("INSERT INTO staged VALUES(?,?,1,unixepoch())").bind(code,APK_HASH).all();
  await env.APK_STORE.put("releases/"+APK_HASH+"/0",APK,{});
}

test("first attestation, signed exit, reorder, legacy heartbeat and expiry",async t=>{
  const {sign}=await import("node:crypto");
  const code=7, id="b".repeat(64), identity=[id,code,APK_HASH].join(":");
  const {root,key,issue}=await syntheticChain(t,identity,code);
  const chain=issue();
  let unavailable=true;
  const android=url=>{
    if(unavailable)throw Error("local outage");
    return Response.json(url.endsWith("/root")?[root]:{entries:{}});
  };
  const f=fixture(android),{request,env}=f;
  await privateBuild(f,code);
  const list=async(online=0)=>(await request("/api/admin/devices?online="+online,{auth:true})).json();
  const now=Date.now();
  async function send(n,online,extra={},postPresence=request){
    const time=now+n, report=JSON.stringify({model:"Test",android:34,events:[],online});
    const message="fcc-presence-v2:"+identity+":"+time+":"+await digest(enc.encode(report));
    const signature=sign("sha256",Buffer.from(message),key).toString("base64");
    return postPresence("/api/v1/presence",{method:"POST",body:{id,code,hash:APK_HASH,time,report,signature,...extra}});
  }
  assert.equal((await send(0,true,{chain})).status,423);
  assert.equal((await list()).total,0);
  await releaseOb(request,code);
  assert.equal((await send(0,true)).status,428);
  for(const [extra,error] of [[{chain,hash:"d".repeat(64)},"P_APK"],[{chain:["bad","bad"]},"P_ATTEST"],[{chain},"P_SERVER"]]){
    const r=await send(1,true,extra);
    assert.equal(r.status,error==="P_SERVER"?503:403);
    assert.deepEqual(await r.json(),{error});
  }
  unavailable=false;
  const invalid=await send(2,true,{chain,signature:"AA=="});
  assert.equal(invalid.status,403);
  assert.deepEqual(await invalid.json(),{error:"P_SIG"});
  assert.equal((await list()).total,0);
  const unlocked={locked:"010100",state:"0a0102",bootKey:"0420"+"00".repeat(32)};
  // Isolate registrations so a previously accepted key cannot skip attestation.
  const cases=[
    ["locked, verified (DER)",{},200],
    ["locked, verified (noncanonical true)",{locked:"010101"},200],
    ["locked, verified (high bit, legacy three fields)",{locked:"010180",hash:""},200],
    ["unlocked with verified boot",{locked:"010100"},200],
    ["unlocked Android (ORANGE)",unlocked,200],
    ["unlocked, failed boot",{...unlocked,state:"0a0103"}],
    ["unlocked, unknown boot state",{...unlocked,state:"0a0104"}],
    ["unlocked, invalid state type",{...unlocked,state:"020102"}],
    ["unlocked, wrong APK signer",{...unlocked,signer:"e".repeat(64)}],
    ["unlocked, software-only",{...unlocked,hardware:false}],
    ["unlocked, invalid certificate signature",{...unlocked,corrupt:true}],
    ["self-signed boot",{state:"0a0101"}],
    ["locked, unverified boot",{state:"0a0102"}],
    ["failed boot",{state:"0a0103"}],
    ["software-only attestation",{hardware:false}],
    ["missing attestation extension",{extension:false}],
    ["missing RootOfTrust",{omit:true}],
    ["duplicate RootOfTrust",{duplicate:true}],
    ["wrong tag class",{tag:"ff8540"}],
    ["not a sequence",{wrapper:"04"}],
    ["nonminimal tag",{tag:"bf808540"}],
    ["nonminimal length",{locked:"018101ff"}],
    ["wrong lock type",{locked:"0401ff"}],
    ["empty lock",{locked:"0100"}],
    ["oversized lock",{locked:"010200ff"}],
    ["wrong boot state type",{state:"020100"}],
    ["empty state",{state:"0a00"}],
    ["oversized state",{state:"0a020000"}],
    ["empty boot key",{bootKey:"0400"}],
    ["wrong boot key type",{bootKey:"020101"}],
    ["empty hash",{hash:"0400"}],
    ["invalid certificate signature",{corrupt:true}],
    ["wrong hash type",{hash:"020101"}],
    ["extra field",{hash:"0401ab0500"}],
    ["truncated hash",{hash:"0420ab"}],
    ["different APK signer",{signer:"e".repeat(64)}]
  ];
  for(const [label,options,status=403] of cases)await t.test(label,async()=>{
    const isolated=fixture(android);
    await privateBuild(isolated,code);
    await releaseOb(isolated.request,code);
    const result=await send(3,true,{chain:issue(options)},isolated.request);
    assert.equal(result.status,status);
    if(status===403)assert.deepEqual(await result.json(),{error:"P_ATTEST"});
    const row=await isolated.env.DB.prepare("SELECT count(*) n FROM devices").first();
    assert.equal(row.n,status===200?1:0);
  });
  const invalidUnlocked=await send(2,true,{chain:issue(unlocked),signature:"AA=="});
  assert.equal(invalidUnlocked.status,403);
  assert.deepEqual(await invalidUnlocked.json(),{error:"P_SIG"});
  assert.equal((await list()).total,0);
  assert.equal((await send(3,true,{chain:issue(unlocked)})).status,200);
  assert.equal((await list(1)).count,1);
  assert.equal((await send(4,false)).status,200);
  assert.equal((await list(1)).count,0);
  const offline=await list();
  assert.equal(offline.devices.length,1);
  assert.equal(offline.devices[0].online,0);
  assert.equal(offline.versions[0].online,0);
  assert.equal((await send(6,true)).status,200);
  assert.equal((await send(5,false)).status,409);
  assert.equal((await send(6,true)).status,409);
  assert.equal((await list()).online,1);
  assert.equal((await send(7,false)).status,200);
  assert.equal((await send(8,undefined)).status,200);
  assert.equal((await list()).online,1);
  await env.DB.prepare("UPDATE devices SET seen=seen-151000").all();
  assert.equal((await list()).online,0);
  assert.equal((await list()).count,1);
  assert.equal((await send(9,true)).status,200);
  assert.equal((await send(10,false)).status,200);
  const time=now+11;
  const signature=sign("sha256",Buffer.from("fcc-presence-v1:"+identity+":"+time),key).toString("base64");
  const legacy=await request("/api/v1/presence",{method:"POST",body:{id,code,hash:APK_HASH,time,signature}});
  assert.equal(legacy.status,200);
  assert.equal((await list()).online,1);
  assert.equal((await list()).total,1);
});

test("private 6, public 5 to 6 without presence, withdrawal and restricted audience",async()=>{
  const f=fixture(),{request,env}=f;
  await privateBuild(f);
  const offer=async code=>(await manifest(await request("/api/v1/update?protocol=4&versionCode="+code))).apk;
  const download=()=>request("/api/v1/apk/6/"+APK_HASH);
  const publish=scope=>request("/api/admin/releases",post({kind:"apk",delivery:"hosted",versionCode:6,title:"OB6",scope}));
  assert.equal(await offer(5),null);
  assert.equal((await download()).status,404);
  assert.equal((await publish(0)).status,409);
  await releaseOb(request,6);
  assert.equal(await offer(5),null);
  assert.equal((await download()).status,404);
  const r=await publish(0);
  assert.equal(r.status,201);
  const {revision}=await r.json();
  const apk=await offer(5);
  assert.equal(apk.versionCode,6);
  assert.equal(apk.signerSha256,SIGNER);
  assert.equal(await digest(new Uint8Array(await (await download()).arrayBuffer())),apk.sha256);
  assert.equal(await offer(6),null);
  assert.equal((await request("/api/admin/releases/"+revision,{auth:true,method:"DELETE"})).status,200);
  assert.equal(await offer(5),null);
  assert.equal((await download()).status,404);
  await env.DB.prepare("INSERT INTO release_identities VALUES(4,?,1)").bind("a".repeat(64)).all();
  assert.equal((await publish(1)).status,201);
  assert.equal(await offer(5),null);
  assert.equal(await offer(4),null);
  assert.equal((await download()).status,404);
  const {generateKeyPairSync,sign}=await import("node:crypto");
  const keys=generateKeyPairSync("ec",{namedCurve:"prime256v1"});
  const id="f".repeat(64),hash="a".repeat(64),now=Date.now();
  await env.DB.prepare("INSERT INTO devices VALUES(?,?,?,?,?,?,?)").bind(id,4,hash,
    keys.publicKey.export({type:"spki",format:"pem"}),now,now,now+60000).all();
  const headers={"X-FCC-Version":"4","X-FCC-ID":id,"X-FCC-Time":String(now),
    "X-FCC-Signature":sign("sha256",Buffer.from("fcc-update-v1:"+[id,4,hash,now].join(":")),keys.privateKey).toString("base64")};
  const scoped=await manifest(await request("/api/v1/update?protocol=4&versionCode=4",{headers}));
  assert.equal(scoped.apk.versionCode,6);
  assert.equal((await request("/api/v1/apk/6/"+APK_HASH,{headers})).status,200);
});

test("upgrading keeps preexisting builds active without rewriting their policies",async()=>{
  const {env,request}=fixture();
  // Seed the old schema before the first request initializes the new trigger.
  await env.DB.prepare("INSERT INTO built_apks VALUES(6,'OB6','urn:legacy',?,?,?,?)")
    .bind(APK_HASH,APK.length,SIGNER,COMMIT).all();
  const list=async()=>await (await request("/api/admin/obs",{auth:true})).json();
  assert.equal((await list())[0].state,"active");
  assert.equal((await request("/api/admin/builds",{auth:true}).then(r=>r.json())).eligible[0].code,6);
  const body={code:6,hash:APK_HASH};
  assert.equal((await request("/api/admin/obs",post({...body,state:"blocked"}))).status,200);
  assert.equal((await request("/api/admin/obs",post({...body,action:"release"}))).status,409);
  assert.equal((await list())[0].state,"blocked");
});

test("pending and suspended OB cannot be published, resumed or activated by replay",async()=>{
  const f=fixture(),{request,env}=f;
  await privateBuild(f);
  const body={code:6,hash:APK_HASH};
  const manage=state=>request("/api/admin/obs",post({...body,state}));
  const offer={kind:"apk",versionCode:6,title:"OB6",delivery:"hosted"};
  const publish=extra=>request("/api/admin/releases",post({...offer,...extra}));
  const external={delivery:"manual",versionName:"OB6",url:"https://cdn.example.org/app.apk"};
  assert.equal((await publish(external)).status,409);
  assert.equal((await publish({...external,versionCode:7})).status,409);
  assert.equal((await request("/api/admin/download/6/"+APK_HASH,{auth:true})).status,200);
  assert.equal((await request("/api/admin/download/6/"+APK_HASH)).status,401);
  env.APK_CERT_SHA256="d".repeat(64);
  assert.equal((await request("/api/admin/obs",post({...body,action:"release"}))).status,409);
  env.APK_CERT_SHA256=SIGNER;
  await releaseOb(request,6);
  const {revision}=await (await publish()).json();
  const change=op=>request("/api/admin/releases/"+revision+"/"+op,post({}));
  assert.equal((await change("pause")).status,200);
  assert.equal((await manage("suspended")).status,200);
  assert.equal((await change("resume")).status,409);
  assert.equal((await publish()).status,409);
  assert.equal((await request("/api/admin/obs",post({...body,action:"release"}))).status,409);
  const audits=async()=>await env.DB.prepare("SELECT count(*) n FROM release_audit WHERE action='publish'").first();
  assert.equal((await audits()).n,1);
  assert.equal((await manage("active")).status,200);
  assert.equal((await request("/api/v1/apk/6/"+APK_HASH)).status,404);
  assert.equal((await change("resume")).status,200);
  assert.equal((await audits()).n,2);
  assert.equal((await request("/api/v1/apk/6/"+APK_HASH)).status,200);
  assert.equal((await change("delete")).status,200);
  assert.equal((await env.DB.prepare("SELECT state FROM ob_policy WHERE code=6").first()).state,"active");
  assert.equal((await request("/api/v1/apk/6/"+APK_HASH)).status,404);
});

test("removed active OB leaves all admin selectors, builds and charts without deleting devices or offers",async()=>{
  const f=fixture(),{request,env}=f,db=env.DB;
  const get=async path=>{
    const r=await request("/api/admin/"+path,{auth:true});
    assert.equal(r.status,200,path);
    return r.json();
  };
  await db.prepare("CREATE VIEW distributable_apks AS SELECT * FROM built_apks").all();
  await privateBuild(f);
  await releaseOb(request,6);
  await db.prepare("INSERT INTO jobs VALUES(6,'OB6','123',unixepoch())").all();
  await db.prepare("INSERT INTO build_events VALUES(6,'r2','ready',NULL,0)").all();
  await db.prepare("INSERT INTO devices VALUES(?,?,?,?,?,?,?)")
    .bind("a".repeat(64),6,APK_HASH,"fixture",Date.now(),1,Date.now()+60000).all();
  const other="f".repeat(64);
  await db.prepare("INSERT INTO release_identities VALUES(5,?,1)").bind(other).all();
  const publish=(extra={})=>request("/api/admin/releases",post({kind:"apk",delivery:"hosted",versionCode:6,title:"Atualização",...extra}));
  assert.equal((await get("apk/builds")).builds.length,1);
  assert.equal((await get("builds")).eligible.length,1);
  assert.equal((await get("devices")).versions.length,1);
  const {revision}=await (await publish()).json();
  assert.ok(revision);
  const del=await request("/api/admin/obs",{method:"DELETE",auth:true,body:{code:6,hash:APK_HASH}});
  assert.equal(del.status,200);
  const builds=await get("builds");
  assert.deepEqual(builds.eligible,[]);
  assert.deepEqual(builds.files,[]);
  assert.deepEqual(builds.jobs,[]);
  assert.equal(builds.nextVersionCode,7);
  assert.deepEqual((await get("apk/builds")).builds,[]);
  assert.deepEqual((await get("obs")).map(o=>o.code),[5]);
  assert.deepEqual((await get("metrics")).obs,[]);
  const devices=await get("devices");
  assert.deepEqual(devices.versions,[]);
  assert.equal(devices.count,1);
  assert.equal(devices.devices[0].obRemoved,1);
  assert.equal(devices.devices[0].code,null);
  assert.equal(devices.devices[0].hash,null);
  assert.equal(devices.devices[0].name,null);
  assert.equal((await get("devices?ob="+APK_HASH)).count,0);
  const history=await get("releases");
  assert.equal(history.releases[0].revision,revision);
  assert.equal(history.releases[0].versionCode,null);
  assert.equal(history.releases[0].versionName,null);
  assert.equal(history.releases[0].hash,null);
  assert.equal((await publish()).status,409);
  assert.equal((await publish({delivery:"manual",versionName:"OB6",url:"https://cdn.example.org/test.apk"})).status,409);
  const {audience}=await import("./distribution.mjs");
  assert.deepEqual((await audience(db,1,7)).map(o=>o.code),[5]);
  const offer=await manifest(await request("/api/v1/update?versionCode=5&protocol=4"));
  assert.equal(offer.apk.versionCode,6);
  const change=op=>request("/api/admin/releases/"+revision+"/"+op,post({}));
  assert.equal((await change("pause")).status,200);
  assert.equal((await change("resume")).status,409);
  assert.equal((await change("delete")).status,200);
  assert.equal((await env.APK_STORE.head("releases/"+APK_HASH+"/0")).size,APK.length);
});

test("deleting a previous OB hides its identity without changing saved audiences or another hash of the same version",async()=>{
  const f=fixture(),{request,env:{DB:db}}=f;
  await privateBuild(f);
  await releaseOb(request,6);
  const first="1".repeat(64),second="2".repeat(64);
  await db.prepare("INSERT INTO release_identities VALUES(5,?,1),(5,?,2)").bind(first,second).all();
  const result=await request("/api/admin/releases",post({kind:"apk",delivery:"hosted",versionCode:6,title:"Atualização",scope:1}));
  assert.ok((await result.json()).revision);
  const history=async()=> (await (await request("/api/admin/releases",{auth:true})).json()).releases[0];
  assert.deepEqual((await history()).sources,[{code:5,hash:second}]);
  const del=await request("/api/admin/obs",{method:"DELETE",auth:true,body:{code:5,hash:second}});
  assert.equal(del.status,200);
  assert.deepEqual((await history()).sources,[]);
  assert.equal((await history()).scope,1);
  const saved=await db.prepare("SELECT sources FROM audiences").first();
  assert.deepEqual(JSON.parse(saved.sources),[{code:5,hash:second}]);
  const {audience}=await import("./distribution.mjs");
  assert.deepEqual((await audience(db,1,6)).map(row=>({...row})),[{code:5,hash:first}]);
  const builds=await (await request("/api/admin/builds",{auth:true})).json();
  assert.deepEqual(builds.eligible.map(o=>o.hash),[APK_HASH]);
});

test("a pending OB can be deleted without releasing it and a stale release request stays denied",async()=>{
  const f=fixture(),{request,env}=f;
  await privateBuild(f);
  const body={code:6,hash:APK_HASH};
  assert.equal((await request("/api/admin/obs",{method:"DELETE",auth:true,body})).status,200);
  assert.equal((await request("/api/admin/obs",post({...body,action:"release"}))).status,409);
  const builds=await (await request("/api/admin/builds",{auth:true})).json();
  assert.deepEqual(builds.files,[]);
  assert.deepEqual(builds.eligible,[]);
  assert.equal((await env.DB.prepare("SELECT state FROM ob_policy WHERE code=6").first()).state,"pending");
});
