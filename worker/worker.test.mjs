import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import {createPrivateKey} from "node:crypto";
import {makeHandler} from "./index.mjs";
import {base64url,dec,digest,enc,from64,parseData} from "./policy.mjs";

const SHA="a".repeat(40), TREE="b".repeat(40), SIGNER="c".repeat(64);
const ADMIN="owner@example.test", TEAM="https://fcc-test.cloudflareaccess.com", AUD="test-fcc-releases-admin", SITE="https://fcc-releases.example.test";
const JSON_BYTES=enc.encode(JSON.stringify({schema:1,title:"Bem-vindo!",message:"Um aviso de teste.",tone:"info"}));
const INTERFACE_BYTES=enc.encode('{"schema":1,"welcome":"Olá","spacingDp":20}');
const CI_TOKEN="test-token-for-isolated-deployment-only";
const migration=["0001_releases.sql","0002_admin_sessions.sql","0003_admin_accounts.sql","0004_github_connection.sql","0005_security_limits.sql"].map(x=>
  readFileSync(new URL("../migrations/"+x,import.meta.url),"utf8")).join("\n");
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
    const override=await opts.github?.(u,init);
    if(override)return override;
    if(u.pathname==="/repos/Jonathha/fcc-releases/releases/tags/v133")return Response.json({draft:false,assets:[{
      state:"uploaded",browser_download_url:"https://github.com/Jonathha/fcc-releases/releases/download/v133/app.apk",
      size:11,digest:"sha256:"+"d".repeat(64)
    }]});
    if(u.pathname.endsWith("/commits/main")||u.pathname.endsWith("/commits/"+SHA))return Response.json({sha:SHA,commit:{tree:{sha:TREE}}});
    if(u.pathname.endsWith("/git/trees/"+TREE))return Response.json({tree:[{path:"updates/home.json",type:"blob"},{path:"app/Plain.kt",type:"blob"}],truncated:false});
    if(u.pathname.endsWith("/contents/updates/interface.json")){
      assert.equal(u.search,"?ref="+SHA);
      const data=opts.interfaceBytes??INTERFACE_BYTES;
      return Response.json({type:"file",path:"updates/interface.json",encoding:"base64",content:Buffer.from(data).toString("base64"),size:data.length});
    }
    if(u.pathname.endsWith("/contents/updates/home.json")){
      assert.equal(u.search,"?ref="+SHA);
      const data=opts.bytes??JSON_BYTES;
      return Response.json({type:"file",path:"updates/home.json",encoding:"base64",content:Buffer.from(data).toString("base64"),size:data.length});
    }
    throw new Error("Unexpected destination");
  };
  const env={DB:database(),ADMIN_EMAIL:ADMIN,ACCESS_TEAM_ORIGIN:TEAM,ACCESS_AUD:AUD,
    UPDATE_SIGNING_JWK:JSON.stringify(privateUpdate),APK_PUBLISHER_TOKEN:CI_TOKEN,APK_CERT_SHA256:SIGNER,
    PUBLIC_RATE_LIMIT:{limit:async()=>({success:true})},
    ASSETS:{fetch:async request=>new Response(new URL(request.url).pathname)}};
  const handler=makeHandler(fetcher);
  const req=(path,{method="GET",body,token,origin=SITE,auth=false,...rem}={})=>handler(new Request(SITE+path,{method,
    headers:{"CF-Connecting-IP":"192.0.2.10",...(auth?{"Cf-Access-Jwt-Assertion":token??validAccess}:{}),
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

test("signs immutable GitHub metadata, audits and withdraws without serving file bytes",async()=>{
  const {req,env}=fixture();
  const created=await req("/api/admin/releases",{method:"POST",auth:true,body:valid});
  assert.equal(created.status,201);
  const {revision}=await created.json();
  const current=await validatedManifest(await req("/api/v1/update?versionCode=132&revision=0&protocol=2"));
  assert.equal(current.schema,2);
  assert.equal(current.forVersionCode,132);
  assert.equal(current.expiresAt-current.issuedAt,300);
  assert.equal(current.content.revision,revision);
  assert.equal(current.content.files[0].sha256,await digest(JSON_BYTES));
  assert.equal(current.content.files[0].commit,SHA);
  assert.equal(current.content.files[0].url,"https://raw.githubusercontent.com/Jonathha/free-claude-code/"+SHA+"/updates/home.json");
  assert.equal((await validatedManifest(await req("/api/v1/update?versionCode=132&revision="+(revision+1)+"&protocol=2"))).content.revision,revision);
  assert.equal((await req("/api/v1/files/"+revision+"/home.json")).status,404);
  assert.equal((await env.DB.prepare("SELECT contents FROM release_files WHERE revision=?").bind(revision).first()).contents,"");
  assert.equal((await validatedManifest(await req("/api/v1/update?versionCode=132"))).content,null);
  assert.equal((await validatedManifest(await req("/api/v1/update?versionCode=131&protocol=2"))).content,null);
  assert.equal((await validatedManifest(await req("/api/v1/update?versionCode=141&protocol=2"))).content,null);
  assert.equal((await req("/api/v1/update?versionCode=0")).status,400);
  assert.equal((await req("/api/admin/releases/"+revision,{method:"DELETE",auth:true})).status,200);
  const after=await validatedManifest(await req("/api/v1/update?versionCode=132&protocol=2"));
  assert.equal(after.content.revision,revision);
  assert.deepEqual(after.content.files,[]);
  assert.deepEqual(after.content.withdrawn,[{path:"updates/home.json",revision}]);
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
  assert.equal(update.apk.url,build.url);
  const history=(await (await req("/api/v1/releases")).json()).releases;
  assert.equal(history[0].versionCode,133);
  assert.ok(!Object.hasOwn(history[0],"url"));
  assert.equal((await (await req("/api/admin/releases",{auth:true})).json()).apkBuilds[0].url,build.url);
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

test("password login issues hardened cookies, rejects cross-origin, expires sessions, revokes on logout and rotation",async()=>{
  const {req,env}=fixture();
  const {derivePassword,ITERATIONS,COOKIE,SESSION_SECONDS}=await import("./password.mjs");
  const password=base64url(crypto.getRandomValues(new Uint8Array(18)));
  const verifier=async password=>{
    const salt=crypto.getRandomValues(new Uint8Array(16));
    return "pbkdf2-sha256:"+ITERATIONS+":"+base64url(salt)+":"+base64url(await derivePassword(password,salt));
  };
  const attempts=new Map();
  env.ADMIN_AUTH_MODE="password";
  const initialVerifier=await verifier(password);
  env.LOGIN_RATE_LIMIT={limit:async({key})=>{
    attempts.set(key,(attempts.get(key)??0)+1);return {success:attempts.get(key)<=5};
  }};
  const IP="20.1.2.3";
  const post=(body,options={})=>req("/api/auth/login",{method:"POST",body,"CF-Connecting-IP":IP,...options});
  const invalid={email:ADMIN,password:"incorrect"};
  assert.equal((await req("/admin/")).status,302);
  assert.equal((await req("/admin/")).headers.get("Location"),"/admin/login/");
  assert.equal((await req("/admin/login/")).status,200);
  assert.equal((await req("/api/admin/session",{auth:true})).status,401);
  assert.equal((await post({email:ADMIN,password},{origin:"https://evil.test"})).status,403);
  assert.equal((await post({email:ADMIN,password},{"Content-Type":"text/plain"})).status,415);
  assert.equal((await post(invalid)).status,401);
  assert.equal((await post({email:"other@example.test",password})).status,401);
  assert.equal((await post(invalid)).status,401);
  assert.equal((await post(invalid)).status,401);
  assert.equal((await post({email:ADMIN,password})).status,429);
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM admin_sessions").first()).n,0);
  assert.equal((await post({email:ADMIN,password},{"CF-Connecting-IP":"20.2.2.2"})).status,401);
  await env.DB.batch([env.DB.prepare("INSERT INTO admin_accounts(email,password_verifier,enabled) VALUES(?,?,0)").bind(ADMIN,initialVerifier)]);
  assert.equal((await post({email:ADMIN,password},{"CF-Connecting-IP":"20.2.2.2"})).status,401);
  await env.DB.batch([env.DB.prepare("UPDATE admin_accounts SET enabled=1 WHERE email=?").bind(ADMIN)]);
  const success=await post({email:ADMIN,password},{"CF-Connecting-IP":"20.2.2.2"});
  assert.equal(success.status,200);
  assert.deepEqual(await success.json(),{ok:true,email:ADMIN});
  const cookie=success.headers.get("Set-Cookie");
  assert.match(cookie,new RegExp("^"+COOKIE+"=[A-Za-z0-9_-]{43}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age="+SESSION_SECONDS+"$"));
  const raw=cookie.split(";")[0];
  const rawToken=raw.slice(COOKIE.length+1);
  const db=await env.DB.prepare("SELECT * FROM admin_sessions").first();
  assert.equal(db.token_hash,await digest(enc.encode(rawToken)));
  assert.equal(db.expires_at-db.created_at,SESSION_SECONDS);
  assert.ok(!Object.values(db).includes(rawToken));
  assert.deepEqual(await (await req("/api/admin/session",{Cookie:raw})).json(),{email:ADMIN});
  assert.equal((await req("/api/admin/session",{Cookie:raw+"; "+raw})).status,401);
  assert.equal((await req("/api/auth/logout",{method:"POST",Cookie:raw,origin:"https://evil.test"})).status,403);
  assert.equal((await req("/api/admin/session",{Cookie:raw})).status,200);
  const logout=await req("/api/auth/logout",{method:"POST",Cookie:raw});
  assert.equal(logout.status,200);
  assert.match(logout.headers.get("Set-Cookie"),/Max-Age=0$/);
  assert.equal((await req("/api/admin/session",{Cookie:raw})).status,401);
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM admin_sessions").first()).n,0);
  const success2=await post({email:ADMIN,password},{"CF-Connecting-IP":"20.2.2.2"});
  const raw2=success2.headers.get("Set-Cookie").split(";")[0];
  await env.DB.batch([env.DB.prepare("UPDATE admin_sessions SET created_at=1, expires_at=2")]);
  assert.equal((await req("/api/admin/session",{Cookie:raw2})).status,401);
  const success3=await post({email:ADMIN,password},{"CF-Connecting-IP":"20.2.2.2"});
  const raw3=success3.headers.get("Set-Cookie").split(";")[0];
  assert.equal((await req("/api/admin/session",{Cookie:raw3})).status,200);
  await env.DB.batch([env.DB.prepare("UPDATE admin_accounts SET enabled=0 WHERE email=?").bind(ADMIN)]);
  assert.equal((await req("/api/admin/session",{Cookie:raw3})).status,401);
  await env.DB.batch([env.DB.prepare("UPDATE admin_accounts SET enabled=1 WHERE email=?").bind(ADMIN)]);
  assert.equal((await req("/api/admin/session",{Cookie:raw3})).status,401);
  await env.DB.batch([env.DB.prepare("UPDATE admin_accounts SET enabled=1,password_verifier=? WHERE email=?")
    .bind(await verifier(base64url(crypto.getRandomValues(new Uint8Array(18)))),ADMIN)]);
  assert.equal((await req("/api/admin/session",{Cookie:raw3})).status,401);
  delete env.LOGIN_RATE_LIMIT;
  assert.equal((await post({email:ADMIN,password})).status,503);
  assert.equal((await req("/api/admin/session",{auth:true})).status,503);
});

test("publication retries are idempotent, including after withdrawal",async()=>{
  const {req,env,calls}=fixture();
  const body={...valid,requestId:crypto.randomUUID()};
  const publish=()=>req("/api/admin/releases",{method:"POST",auth:true,body});
  const first=await publish();
  assert.equal(first.status,201);
  const {revision}=await first.json();
  const count=calls.length;
  const second=await publish();
  assert.equal(second.status,201);
  assert.deepEqual(await second.json(),{revision});
  assert.equal(calls.length,count);
  assert.equal((await req("/api/admin/releases/"+revision,{method:"DELETE",auth:true})).status,200);
  assert.deepEqual(await (await publish()).json(),{revision});
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM releases").first()).n,1);
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM release_audit WHERE action='publish'").first()).n,1);
  assert.equal((await req("/api/admin/releases",{method:"POST",auth:true,body:{...body,requestId:"bad"}})).status,400);
});

test("history pages keep old releases reachable and retain the latest APK",async()=>{
  const {req,env}=fixture();
  const db=env.DB;
  const insert=db.prepare("INSERT INTO releases(publish_key,kind,mode,title,notes,min_version,max_version,apk_version,apk_name) VALUES (?,?,?,?,?,1,2,?,?)");
  await db.batch([insert.bind("old-apk","apk","notice","APK","",3,"3"),
    ...Array.from({length:81},(_,i)=>insert.bind("content-"+i,"content","silent","Content","",null,null))]);
  const first=await (await req("/api/v1/releases")).json();
  assert.equal(first.releases.length,50);
  assert.equal(first.latestApk.versionCode,3);
  assert.ok(!Object.hasOwn(first.latestApk,"url"));
  const next=await (await req("/api/v1/releases?before="+first.nextBefore)).json();
  assert.equal(next.releases.length,32);
  assert.equal(next.nextBefore,null);
  const adminFirst=await (await req("/api/admin/releases",{auth:true})).json();
  assert.equal(adminFirst.releases.length,80);
  assert.deepEqual(adminFirst.totals,{live:82,content:81,removed:0});
  const adminNext=await (await req("/api/admin/releases?before="+adminFirst.nextBefore,{auth:true})).json();
  assert.equal(adminNext.releases.length,2);
  assert.equal(adminNext.nextBefore,null);
  assert.deepEqual(adminNext.totals,adminFirst.totals);
  assert.equal((await req("/api/v1/releases?before=0")).status,400);
});

test("Access logout returns the official same-origin logout path",async()=>{
  const {req}=fixture();
  const reply=await req("/api/admin/logout",{method:"POST",auth:true});
  assert.equal(reply.status,200);
  assert.deepEqual(await reply.json(),{ok:true,redirect:"/cdn-cgi/access/logout"});
  assert.equal((await req("/api/admin/logout",{method:"POST",auth:true,origin:"https://evil.test"})).status,403);
  assert.equal((await req("/api/admin/logout",{method:"POST"})).status,401);
});

test("connects an owner-created read-only GitHub App from Settings and keeps the key encrypted",async()=>{
  let installed=false, exchanged=0;
  const permissions={contents:"read",metadata:"read"};
  const privateKey=createPrivateKey({key:await crypto.subtle.exportKey("jwk",access.privateKey),format:"jwk"}).export({type:"pkcs1",format:"pem"});
  const {req,env,calls}=fixture({github:(u,init)=>{
    if(u.pathname==="/app-manifests/code1234abcd/conversions") {
      assert.equal(init.method,"POST");
      exchanged++;
      return Response.json({id:519,slug:"fcc-reader",owner:{login:"Jonathha"},permissions,events:[],pem:privateKey},{status:201});
    }
    if(u.pathname==="/repos/Jonathha/free-claude-code/installation")return Response.json(
      installed?{id:17,account:{login:"Jonathha"},suspended_at:null}:{},{status:installed?200:404});
    if(u.pathname==="/app/installations/17/access_tokens"){
      assert.deepEqual(JSON.parse(init.body),{repositories:["free-claude-code"],permissions:{contents:"read"}});
      return Response.json({token:"fixture-token-scope-17",expires_at:new Date(Date.now()+3600000).toISOString(),permissions,
        repositories:[{full_name:"Jonathha/free-claude-code"}]});
    }
    if(u.pathname.startsWith("/repos/"))assert.equal(init.headers.Authorization,"Bearer fixture-token-scope-17");
  }});
  env.GITHUB_CONNECT_ORIGIN=SITE;
  env.GITHUB_CONNECTION_KEY=base64url(crypto.getRandomValues(new Uint8Array(32)));
  const get=()=>req("/api/admin/github",{auth:true});
  const post=(path,body,more={})=>req("/api/admin/github/"+path,{method:"POST",auth:true,body,...more});
  assert.equal((await req("/api/admin/github")).status,401);
  assert.equal((await post("start",undefined,{origin:"https://external.invalid"})).status,403);
  assert.equal((await (await get()).json()).state,"disconnected");
  const started=await post("start");
  assert.equal(started.status,200);
  const data=await started.json();
  assert.equal(new URL(data.action).origin,"https://github.com");
  assert.deepEqual(data.manifest.default_permissions,{contents:"read"});
  assert.equal(data.manifest.public,false);
  assert.equal(data.manifest.hook_attributes.active,false);
  assert.equal(data.manifest.redirect_url,SITE+"/github-return/");
  const state=new URL(data.action).searchParams.get("state");
  const code="code1234abcd";
  assert.equal((await post("finish",{state:"x".repeat(43),code})).status,403);
  assert.equal(exchanged,0);
  const completed=await post("finish",{state,code});
  assert.equal(completed.status,200);
  assert.deepEqual(await completed.json(),{installUrl:"https://github.com/apps/fcc-reader/installations/new"});
  const saved=await env.DB.prepare("SELECT * FROM github_connection").first();
  assert.equal(saved.app_id,"519");
  assert.ok(!saved.encrypted_key.includes("PRIVATE KEY"));
  assert.ok(!JSON.stringify(saved).includes('"d":'));
  assert.equal((await post("finish",{state,code})).status,409);
  assert.equal(exchanged,1);
  assert.equal((await (await get()).json()).state,"install");
  assert.equal((await post("verify")).status,502);
  installed=true;
  const verified=await post("verify");
  assert.equal(verified.status,200);
  assert.equal((await verified.json()).commit,SHA);
  assert.equal((await (await get()).json()).state,"verified");
  const listing=await req("/api/admin/repository",{auth:true});
  assert.equal(listing.status,200);
  assert.equal((await listing.json()).files.length,2);
  assert.ok(calls.some(path=>path.endsWith("/git/trees/"+TREE+"?recursive=1")));
});

test("shares concurrent file listings and respects an upstream retry window",async()=>{
  const a=fixture();
  const list=()=>a.req("/api/admin/repository",{auth:true});
  const [one,two]=await Promise.all([list(),list()]);
  assert.deepEqual(await one.json(),await two.json());
  assert.equal(a.calls.filter(path=>path.includes("api.github.com")).length,2);
  assert.equal((await list()).status,200);
  assert.equal(a.calls.filter(path=>path.includes("api.github.com")).length,2);
  const b=fixture({github:u=>u.pathname.endsWith("/commits/main")
    ? new Response(null,{status:429,headers:{"Retry-After":"120"}}):null});
  for(let n=0;n<2;n++){
    const res=await b.req("/api/admin/repository",{auth:true});
    assert.equal(res.status,429);
    assert.ok(Number(res.headers.get("Retry-After"))>=119);
  }
  assert.equal(b.calls.filter(path=>path.endsWith("/commits/main")).length,1);
});


test("repository date filter compares the frozen commit with the commit before the interval",async()=>{
  const {repository}=await import("./policy.mjs");
  const previous="c".repeat(40), requests=[];
  const fetcher=async(url)=>{
    const u=new URL(url); requests.push(u);
    if(u.pathname.endsWith("/commits/main"))return Response.json({sha:SHA,commit:{tree:{sha:TREE}}});
    if(u.pathname.endsWith("/commits")){
      assert.equal(u.searchParams.get("sha"),SHA);
      assert.equal(u.searchParams.get("per_page"),"1");
      assert.ok(Math.abs(Date.parse(u.searchParams.get("until"))-(Date.now()-7*86400000))<5000);
      return Response.json([{sha:previous}]);
    }
    if(u.pathname.endsWith("/git/trees/"+TREE))return Response.json({tree:[{path:"updates/home.json",type:"blob"},{path:"app/Plain.kt",type:"blob"}]});
    if(u.pathname.endsWith("/compare/"+previous+"..."+SHA))return Response.json({files:[{filename:"app/Plain.kt",status:"modified"}]});
    throw Error("Unexpected GitHub request");
  };
  const params=new URLSearchParams({days:"7"});
  const result=await repository({},params,fetcher);
  assert.equal(result.commit,SHA);
  assert.deepEqual(result.changes,[{path:"app/Plain.kt",status:"modified"}]);
  assert.equal(result.files.find(file=>file.path==="app/Plain.kt").eligible,false);
  await repository({},params,fetcher);
  assert.equal(requests.length,4);
  await assert.rejects(repository({},new URLSearchParams({days:"2"}),fetcher),/Período inválido/);
  await assert.rejects(repository({},new URLSearchParams({days:"7",base:previous}),fetcher),/Escolha um período/);
});


test("repository date filter handles repositories created within the period",async()=>{
  const {repository}=await import("./policy.mjs");
  const fetcher=async(url)=>{
    const u=new URL(url);
    if(u.pathname.endsWith("/commits/main"))return Response.json({sha:SHA,commit:{tree:{sha:TREE}}});
    if(u.pathname.endsWith("/commits"))return Response.json([]);
    if(u.pathname.endsWith("/git/trees/"+TREE))return Response.json({tree:[{path:"updates/home.json",type:"blob"}]});
    throw Error("Unexpected GitHub request");
  };
  const result=await repository({},new URLSearchParams({days:"30"}),fetcher);
  assert.deepEqual(result.changes,[{path:"updates/home.json",status:"added"}]);
});

test("rejects noncanonical home data and never delivers mismatched stored bytes",async()=>{
  const bom=Uint8Array.from([0xef,0xbb,0xbf,...JSON_BYTES]);
  const b=fixture({bytes:bom});
  assert.equal((await b.req("/api/admin/releases",{method:"POST",auth:true,body:valid})).status,400);
  assert.throws(()=>parseData(enc.encode('{"schema":1.0,"title":"A","message":"B"}')));
  const {req,env}=fixture();
  const {revision}=await (await req("/api/admin/releases",{method:"POST",auth:true,body:valid})).json();
  assert.equal((await env.DB.prepare("SELECT contents FROM release_files WHERE revision=?").bind(revision).first()).contents,"");
  assert.equal((await req("/api/v1/files/"+revision+"/home.json")).status,404);
});

test("public protection applies before signing, history or file access",async()=>{
  const {req,env}=fixture();
  let checks=0;
  env.PUBLIC_RATE_LIMIT={limit:async()=>({success:++checks===1})};
  assert.equal((await req("/api/v1/releases")).status,200);
  for(const path of ["/api/v1/update?versionCode=132","/api/v1/releases","/api/v1/files/1/home.json"]){
    const reply=await req(path);
    assert.equal(reply.status,429);
    assert.equal(reply.headers.get("Retry-After"),"60");
  }
  delete env.PUBLIC_RATE_LIMIT;
  assert.equal((await req("/api/v1/releases")).status,503);
});

test("certificate rotation blocks stale registered APKs and previously published offers",async()=>{
  const {req,env}=fixture();
  const build={versionCode:133,versionName:"133",url:"https://github.com/Jonathha/fcc-releases/releases/download/v133/app.apk",sha256:"d".repeat(64),size:11,signerSha256:SIGNER,commit:SHA};
  assert.equal((await req("/api/internal/apk",{method:"POST",body:build,Authorization:"Bearer "+CI_TOKEN})).status,201);
  const release={kind:"apk",versionCode:133,minVersion:120,maxVersion:132,title:"Novo",notes:"",commit:SHA};
  const publish=body=>req("/api/admin/releases",{method:"POST",auth:true,body});
  assert.equal((await publish({...release,commit:"e".repeat(40)})).status,404);
  assert.equal((await publish(release)).status,201);
  assert.equal((await validatedManifest(await req("/api/v1/update?versionCode=132"))).apk.signerSha256,SIGNER);
  env.APK_CERT_SHA256="f".repeat(64);
  assert.equal((await publish(release)).status,404);
  assert.equal((await validatedManifest(await req("/api/v1/update?versionCode=132"))).apk,null);
  const content=await req("/api/admin/releases",{method:"POST",auth:true,body:valid});
  assert.equal(content.status,201);
  assert.ok((await validatedManifest(await req("/api/v1/update?versionCode=132&protocol=2"))).content);
});

test("global login limit shares a bounded window across IPs and expires",async()=>{
  const {req,env}=fixture();
  const minute=Math.floor(Date.now()/60000);
  env.ADMIN_AUTH_MODE="password";
  env.LOGIN_RATE_LIMIT={limit:async()=>({success:true})};
  await env.DB.prepare("INSERT INTO admin_login_window(slot,minute,attempts) VALUES(1,?,60)").bind(minute).all();
  assert.equal((await req("/api/auth/login",{method:"POST",body:{email:ADMIN,password:"invalid"}})).status,429);
  await env.DB.prepare("UPDATE admin_login_window SET minute=?").bind(minute-1).all();
  assert.equal((await req("/api/auth/login",{method:"POST",body:{email:ADMIN,password:"invalid"}})).status,401);
  assert.equal((await env.DB.prepare("SELECT attempts FROM admin_login_window").first()).attempts,1);
});

test("registration and publication check the exact release asset from GitHub",async()=>{
  let changed=false;
  const {req}=fixture({github:u=>{
    if(u.pathname==="/repos/Jonathha/fcc-releases/releases/tags/v133"&&changed)return Response.json({
      draft:false,assets:[{state:"uploaded",browser_download_url:"https://github.com/Jonathha/fcc-releases/releases/download/v133/app.apk",size:12,digest:"sha256:"+"e".repeat(64)}]
    });
  }});
  const build={versionCode:133,versionName:"133",url:"https://github.com/Jonathha/fcc-releases/releases/download/v133/app.apk",sha256:"d".repeat(64),size:11,signerSha256:SIGNER,commit:SHA};
  const post=body=>req("/api/internal/apk",{method:"POST",body,Authorization:"Bearer "+CI_TOKEN});
  assert.equal((await post({...build,size:12})).status,409);
  assert.equal((await post(build)).status,201);
  changed=true;
  assert.equal((await req("/api/admin/releases",{method:"POST",auth:true,body:{kind:"apk",versionCode:133,minVersion:120,maxVersion:132,title:"Novo",notes:"",commit:SHA}})).status,409);
  assert.equal((await validatedManifest(await req("/api/v1/update?versionCode=132"))).apk,null);
});

test("strong verifier remains compatible with optional additional Access protection",async()=>{
  const {req,env}=fixture();
  const {STRONG_ITERATIONS,derivePassword}=await import("./password.mjs");
  const salt=crypto.getRandomValues(new Uint8Array(16)), password=base64url(crypto.getRandomValues(new Uint8Array(18)));
  const verifier="pbkdf2-sha256:"+STRONG_ITERATIONS+":"+base64url(salt)+":"+base64url(await derivePassword(password,salt,STRONG_ITERATIONS));
  await env.DB.prepare("INSERT INTO admin_accounts(email,password_verifier) VALUES(?,?)").bind(ADMIN,verifier).all();
  env.ADMIN_AUTH_MODE="password";
  env.ADMIN_REQUIRE_ACCESS="true";
  env.LOGIN_RATE_LIMIT={limit:async()=>({success:true})};
  const body={email:ADMIN,password};
  assert.equal((await req("/api/auth/login",{method:"POST",body})).status,401);
  const response=await req("/api/auth/login",{method:"POST",body,auth:true});
  assert.equal(response.status,200);
  const Cookie=response.headers.get("Set-Cookie").split(";")[0];
  assert.equal((await req("/api/admin/session",{Cookie})).status,401);
  assert.equal((await req("/api/admin/session",{Cookie,auth:true})).status,200);
});

test("protocol 2 publishes atomic resource batches, preserves omitted resources and isolates legacy clients",async()=>{
  const {req,env}=fixture();
  const publish=body=>req("/api/admin/releases",{method:"POST",auth:true,body:{...valid,...body}});
  const bundle=async()=>await validatedManifest(await req("/api/v1/update?versionCode=132&protocol=2"));
  const legacy=async()=>await validatedManifest(await req("/api/v1/update?versionCode=132"));
  const first=await publish({paths:["updates/home.json","updates/interface.json"]});
  assert.equal(first.status,201);
  const {revision}=await first.json();
  const initial=await bundle();
  assert.equal(initial.schema,2);
  assert.equal(initial.content.files.length,2);
  assert.deepEqual(initial.content.withdrawn,[]);
  assert.ok(initial.content.files.every(f=>f.revision===revision));
  for(const file of initial.content.files){
    assert.equal(file.commit,SHA);
    assert.equal(file.url,"https://raw.githubusercontent.com/Jonathha/free-claude-code/"+SHA+"/"+file.path);
    assert.equal(file.sha256,await digest(file.path==="updates/home.json"?JSON_BYTES:INTERFACE_BYTES));
    assert.equal((await req("/api/v1/files/"+revision+"/"+file.path.split("/").pop())).status,404);
  }
  assert.equal((await legacy()).content,null);
  const next=await publish({paths:["updates/interface.json"],title:"Layout"});
  assert.equal(next.status,201);
  const newer=(await next.json()).revision;
  assert.deepEqual((await bundle()).content.files.map(f=>[f.path,f.revision]),[["updates/home.json",revision],["updates/interface.json",newer]]);
  assert.equal((await legacy()).content,null);
  assert.equal((await validatedManifest(await req("/api/v1/update?versionCode=141&protocol=2"))).content,null);
  assert.equal((await req("/api/admin/releases/"+newer,{method:"DELETE",auth:true})).status,200);
  const removed=await bundle();
  assert.equal(removed.content.revision,newer);
  assert.deepEqual(removed.content.files.map(f=>f.path),["updates/home.json"]);
  assert.deepEqual(removed.content.withdrawn,[{path:"updates/interface.json",revision:newer}]);
  assert.equal((await req("/api/admin/releases/"+revision,{method:"DELETE",auth:true})).status,200);
  const cleared=(await bundle()).content;
  assert.deepEqual(cleared.files,[]);
  assert.deepEqual(cleared.withdrawn,[{path:"updates/home.json",revision},{path:"updates/interface.json",revision:newer}]);
  assert.equal((await legacy()).content,null);
  assert.equal((await publish({paths:["updates/interface.json","updates/interface.json"]})).status,400);
  assert.equal((await publish({paths:["updates/unknown.json"]})).status,400);
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM releases").first()).n,2);
});

test("invalid second resource cannot leave a partial release in D1",async()=>{
  const {req,env}=fixture({interfaceBytes:enc.encode('{"schema":1,"welcome":"Oi","spacingDp":999}')});
  assert.equal((await req("/api/admin/releases",{method:"POST",auth:true,body:{...valid,paths:["updates/home.json","updates/interface.json"]}})).status,400);
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM releases").first()).n,0);
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM release_files").first()).n,0);
});
