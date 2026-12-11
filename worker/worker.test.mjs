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
    UPDATE_SIGNING_JWK:JSON.stringify(updateJwk),APK_PUBLISHER_TOKEN:TOKEN,APK_CERT_SHA256:SIGNER,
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
