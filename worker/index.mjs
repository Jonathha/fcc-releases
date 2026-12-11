import {admin} from "./auth.mjs";
import {connectedGitHubEnv,finishGitHubConnect,githubConnectionStatus,startGitHubConnect,verifyGitHubConnect} from "./github-connect.mjs";
import {enforceLoginLimit,login,logout,passwordAdmin,passwordMode} from "./password.mjs";
import {HttpError,apkInput,assert,base64url,boundedBody,contentInput,enc,getSnapshot,queryInt,repository,sameOrigin,verifyPublishedApk,verifySecret} from "./policy.mjs";
import {adminList,existingPublication,publicationKey,publicList,publicUpdate,publishApk,publishContent,readFile,retract,saveBuiltApk} from "./store.mjs";

const RESPONSE_HEADERS={
  "X-Content-Type-Options":"nosniff",
  "Referrer-Policy":"no-referrer",
  "X-Frame-Options":"DENY",
  "Permissions-Policy":"camera=(), microphone=(), geolocation=()",
  "Content-Security-Policy":"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
};
const json=(obj,status=200,extra={})=>new Response(JSON.stringify(obj),{status,headers:{
  ...RESPONSE_HEADERS,"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store",...extra}});
const missing=()=>new HttpError(404,"Caminho não encontrado.");
const method=()=>new HttpError(405,"Método não permitido.");
const adminPath=p=>p==="/admin"||p.startsWith("/admin/")||p==="/api/admin"||p.startsWith("/api/admin/");
const cursor=(params,key)=>params.has(key)?queryInt(params.get(key),1):null;
async function enforcePublicLimit(req,env) {
  const ip=req.headers.get("CF-Connecting-IP");
  assert(typeof ip==="string"&&/^[a-f0-9.:]{3,45}$/i.test(ip)&&typeof env.PUBLIC_RATE_LIMIT?.limit==="function",503,"Proteção da API indisponível.");
  const result=await env.PUBLIC_RATE_LIMIT.limit({key:"fcc-public:"+ip.toLowerCase()});
  assert(result.success===true,429,"Muitas consultas. Tente novamente em um minuto.");
}
const publicLoginPath=p=>["/admin/login","/admin/login/","/admin/login/index.html"].includes(p);

async function sign(data,env) {
  const configured=env.UPDATE_SIGNING_JWK;
  assert(typeof configured==="string"&&configured.length<4000,503,"Assinatura de atualizações não configurada.");
  let key;
  try{
    key=await crypto.subtle.importKey("jwk",JSON.parse(configured),{name:"ECDSA",namedCurve:"P-256"},false,["sign"]);
  }catch {throw new HttpError(503,"Assinatura de atualizações não configurada.");}
  const bytes=enc.encode(JSON.stringify(data));
  // Avoid spreading a potentially long rendered manifest through Function#apply.
  assert(bytes.length<=24_000,500,"Manifesto acima do limite permitido.");
  return {payload:base64url(bytes),signature:base64url(await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},key,bytes))};
}

export function makeHandler(fetcher=fetch) {
  return async (req,env) => {
    try {
      const u=new URL(req.url), p=u.pathname, m=req.method;
      // Reject all encodings on privileged paths, including encoded separators.
      if(/^\/(api|admin)/.test(p)&&!/^\/[a-z0-9./_-]*$/.test(p))throw missing();
      const localAuth=passwordMode(env);
      if(p==="/api/auth/login" || p==="/api/auth/logout"){
        if(!localAuth)throw missing();
        if(m!=="POST")throw method();
        sameOrigin(req);
        if(p==="/api/auth/logout"){
          return json({ok:true,loggedOut:true},200,{"Set-Cookie":await logout(req,env)});
        }
        if(env.ADMIN_REQUIRE_ACCESS==="true")await admin(req,env,fetcher);
        await enforceLoginLimit(req,env);
        const result=await login(env,await boundedBody(req,1500));
        return json({ok:true,email:result.email},200,{"Set-Cookie":result.cookie});
      }
      if(adminPath(p)&&!(localAuth&&publicLoginPath(p))){
        let email;
        try{
          if(localAuth&&env.ADMIN_REQUIRE_ACCESS==="true")await admin(req,env,fetcher);
          email=localAuth?await passwordAdmin(req,env):await admin(req,env,fetcher);
        }
        catch(e){
          if(localAuth&&e instanceof HttpError&&e.status===401&&!p.startsWith("/api/")&&(m==="GET"||m==="HEAD")){
            return new Response(null,{status:302,headers:{...RESPONSE_HEADERS,"Location":"/admin/login/","Cache-Control":"no-store"}});
          }
          throw e;
        }
        if(p==="/api/admin/session"){if(m!=="GET")throw method();return json({email});}
        if(p==="/api/admin/logout"){
          if(m!=="POST")throw method();
          sameOrigin(req);
          if(localAuth)return json({ok:true,redirect:"/admin/login/"},200,{"Set-Cookie":await logout(req,env)});
          return json({ok:true,redirect:"/cdn-cgi/access/logout"});
        }
        if(p==="/api/admin/github"){
          if(m==="GET")return json(await githubConnectionStatus(env));
          throw method();
        }
        if(p==="/api/admin/github/start" || p==="/api/admin/github/finish" || p==="/api/admin/github/verify"){
          if(m!=="POST")throw method();
          sameOrigin(req);
          if(p.endsWith("/start"))return json(await startGitHubConnect(env,email,u.origin));
          if(p.endsWith("/finish"))return json(await finishGitHubConnect(env,email,await boundedBody(req,1024),fetcher));
          return json(await verifyGitHubConnect(env,fetcher));
        }
        if(p==="/api/admin/repository"){if(m!=="GET")throw method();return json(await repository(await connectedGitHubEnv(env),u.searchParams,fetcher));}
        if(p==="/api/admin/releases"){
          if(m==="GET")return json(await adminList(env.DB,cursor(u.searchParams,"before"),cursor(u.searchParams,"buildBefore")));
          if(m!=="POST")throw method();
          sameOrigin(req);
          const body=await boundedBody(req);
          if(body?.kind==="apk")return json(await publishApk(env.DB,body,email,env.APK_CERT_SHA256,fetcher),201);
          assert(body?.kind==="content" || body?.kind===undefined,400,"Tipo de atualização inválido.");
          const dto=contentInput(body);
          const key=await publicationKey({...dto,kind:"content"},email,body.requestId);
          const previous=await existingPublication(env.DB,key);
          if(previous)return json({revision:previous.revision},201);
          const snapshot=await getSnapshot(await connectedGitHubEnv(env),dto.commit,fetcher,dto.paths);
          return json(await publishContent(env.DB,dto,snapshot,email,key),201);
        }
        const deleteMatch=/^\/api\/admin\/releases\/([0-9]+)$/.exec(p);
        if(deleteMatch){
          if(m!=="DELETE")throw method();
          sameOrigin(req);
          return json(await retract(env.DB,queryInt(deleteMatch[1],1),email));
        }
        if(p.startsWith("/api/")||p==="/api/admin")throw missing();
      }
      if(p==="/api/internal/apk"){
        if(m!=="POST")throw method();
        const auth=req.headers.get("Authorization")??"";
        assert(auth.startsWith("Bearer ")&&await verifySecret(auth.slice(7),env.APK_PUBLISHER_TOKEN),401,"Credencial de publicação inválida.");
        const data=apkInput(await boundedBody(req),env.APK_CERT_SHA256);
        await verifyPublishedApk(data,fetcher);
        return json(await saveBuiltApk(env.DB,data),201);
      }
      if(p==="/api/v1/update"){
        if(m!=="GET")throw method();
        const version=queryInt(u.searchParams.get("versionCode"),1);
        const clientRevision=queryInt(u.searchParams.get("revision")??"0",0);
        const protocol=u.searchParams.get("protocol")??"1";
        assert(protocol==="1"||protocol==="2",400,"Protocolo de atualização não suportado.");
        await enforcePublicLimit(req,env);
        return json(await sign(await publicUpdate(env.DB,version,clientRevision,env.APK_CERT_SHA256,Number(protocol)),env));
      }
      if(p==="/api/v1/releases"){
        if(m!=="GET")throw method();
        const before=cursor(u.searchParams,"before");
        await enforcePublicLimit(req,env);
        return json(await publicList(env.DB,before));
      }
      const f=/^\/api\/v1\/files\/([0-9]+)\/([a-z0-9-]+\.json)$/.exec(p);
      if(f){
        if(m!=="GET")throw method();
        const revision=queryInt(f[1],1);
        await enforcePublicLimit(req,env);
        const file=await readFile(env.DB,revision,f[2]);
        assert(file,404,"Arquivo não encontrado.");
        return new Response(enc.encode(file.contents),{headers:{...RESPONSE_HEADERS,
          "Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","ETag":'"'+file.sha256+'"'}});
      }
      if(p==="/api"||p.startsWith("/api/"))throw missing();
      if(m!=="GET"&&m!=="HEAD")throw method();
      // Asset routing can canonicalize requests. Block encoded paths so they cannot
      // alias protected paths before the application checks the signed Access session.
      if(p.includes("%")||p.includes("\\")||p.includes("//"))throw missing();
      const result=await env.ASSETS.fetch(req);
      const headers=new Headers(result.headers);
      for(const [k,v] of Object.entries(RESPONSE_HEADERS))headers.set(k,v);
      // Never store a protected admin response in browser/CDN history caches.
      if(adminPath(p)||p==="/github-return/")headers.set("Cache-Control","no-store");
      if(p==="/admin/"||p==="/admin/index.html")headers.set("Content-Security-Policy",RESPONSE_HEADERS["Content-Security-Policy"].replace("form-action 'self'","form-action 'self' https://github.com"));
      return new Response(result.body,{status:result.status,statusText:result.statusText,headers});
    }catch(e){
      if(e instanceof HttpError)return json({error:e.message},e.status,e.status===429?{"Retry-After":String(e.retryAfter??60)}:{});
      // No provider responses, credentials, SQL, or request details in errors/logs.
      return json({error:"Serviço temporariamente indisponível."},503);
    }
  };
}

export default {fetch:makeHandler()};
