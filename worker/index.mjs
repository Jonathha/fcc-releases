import {clearCloud,clientCloud,manageCloud,uploadCloud} from "./cloud.mjs";
import {operations,releaseOb,removeOb,workflow} from "./operations.mjs";
import {privateTransfer,transfer} from "./transfers.mjs";
import {siteUpdateStatus,requestSiteUpdate} from "./site-update.mjs";
import {setup,dispatchCloud,dispatch,builds,removeR2,receivePart,registerArtifact,attachLink,stagedFile,changeRelease} from "./distribution.mjs";
import {heartbeat,dashboard,sourceHash} from "./presence.mjs";
import {admin} from "./auth.mjs";
import {enforceLoginLimit,login,logout,passwordAdmin,passwordMode} from "./password.mjs";
import {HttpError,apkInput,assert,base64url,boundedBody,enc,queryInt,sameOrigin,verifyPublishedApk,verifySecret} from "./policy.mjs";
import {verifiedBuild} from "./build-proof.mjs";
import {adminList,approvedBuilds,directBuildRef,previewApk,previewDirectApk,publicList,publicUpdate,purgeReleases,publishApk,publishManualApk,publishDirectApk,readPublishedApk,retract,saveBuiltApk} from "./store.mjs";
import {deleteReport,downloadReportLogs,getReport,listReports,submitProblemReport} from "./reports.mjs";
import {MAX_REPORT_BYTES} from "./report-validation.mjs";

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
      if(p.startsWith("/api/admin/") || p.startsWith("/api/v1/") || p==="/api/internal/apk" || p.startsWith("/api/internal/apk/"))await setup(env.DB);
      if(p==="/api/internal/apk/workflow" && m==="POST")return json(await workflow(req,env));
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
        if(p==="/api/admin/cloud"){
          if(m!=="POST")throw method();
          sameOrigin(req);
          return json(await manageCloud(env,await boundedBody(req,1000),inputs=>dispatchCloud(env,fetcher,inputs)));
        }
        const op=/^\/api\/admin\/(obs|ban|metrics|logs|link)$/.exec(p)?.[1];
        if(op){
          if(m==="DELETE" && op==="obs"){
            sameOrigin(req);
            const body=await boundedBody(req,500);
            await clearCloud(env,body);
            return json(await removeOb(env.DB,body));
          }
          if(m==="POST" && ["obs","ban","link"].includes(op)){
            sameOrigin(req);
            const body=await boundedBody(req,3000);
            assert(body && typeof body==="object",400,"Dados inválidos.");
            if(op==="obs" && body.action==="release")return json(await releaseOb(env.DB,body,env.APK_CERT_SHA256));
            return json(op==="link"?await attachLink(env,body,u.origin,fetcher):await operations(env.DB,op,u.searchParams,body));
          }
          if(m!=="GET" || ["link","ban"].includes(op))throw method();
          return json(await operations(env.DB,op,u.searchParams));
        }
        if(p==="/api/admin/devices" && m==="GET")return json(await dashboard(env.DB,queryInt(u.searchParams.get("page")??"1",1),u.searchParams.get("online")==="1",u.searchParams));
        if(p==="/api/admin/site-update"){
          if(m==="GET")return json(await siteUpdateStatus(env));
          if(m!=="POST")throw method();
          sameOrigin(req);
          await boundedBody(req,500);
          return json(await requestSiteUpdate(env,fetcher),202);
        }
        if(p==="/api/admin/r2/delete"){
          if(m!=="POST")throw method();
          sameOrigin(req);
          return json(await removeR2(env,await boundedBody(req,500),email));
        }
        if(p==="/api/admin/builds"){
          if(m==="GET")return json(await builds(env,fetcher,u.searchParams.get("sync")==="1"));
          if(m!=="POST")throw method();
          sameOrigin(req);
          return json(await dispatch(env,await boundedBody(req),fetcher),202);
        }
        const change=/^\/api\/admin\/releases\/(\d+)\/(pause|resume|delete)$/.exec(p);
        if(change && m==="POST"){
          sameOrigin(req);
          return json(await changeRelease(env.DB,queryInt(change[1],1),change[2],email));
        }
        const download=/^\/api\/admin\/download\/(\d+)\/([a-f0-9]{64})$/.exec(p);
        if(download && m==="GET"){
          const etag='"'+download[2]+'"',ifRange=req.headers.get("If-Range");
          const range=!ifRange||ifRange===etag?req.headers.get("Range"):null;
          const offset=Number(/^bytes=(\d+)-/.exec(range)?.[1]||0);
          const file=await stagedFile(env,queryInt(download[1],1),download[2],true,0,"",Number.isSafeInteger(offset)?offset:0);
          assert(file,404,"APK indisponível.");
          return await privateTransfer(range,file,{...RESPONSE_HEADERS,"Content-Type":"application/vnd.android.package-archive",
            "Content-Disposition":'attachment; filename="fcc-'+download[1]+'.apk"',"Cache-Control":"private, no-store","ETag":etag});
        }
        if(p==="/api/admin/apk/builds"){
          if(m!=="GET")throw method();
          return json(await approvedBuilds(env.DB,env.APK_CERT_SHA256));
        }
        if(p==="/api/admin/apk/preview"){
          if(m!=="POST")throw method();
          sameOrigin(req);
          const body=await boundedBody(req,4_000);
          if(body?.delivery==="direct")return json(await previewDirectApk(env.DB,body,env.APK_CERT_SHA256,u.origin));
          return json(await previewApk(env.DB,body?.url,env.APK_CERT_SHA256,fetcher));
        }
        if(p==="/api/admin/releases"){
          if(m==="GET")return json(await adminList(env.DB,cursor(u.searchParams,"before")));
          if(m!=="POST")throw method();
          sameOrigin(req);
          const body=await boundedBody(req);
          assert(body?.kind==="apk",400,"O painel aceita somente atualizações por APK.");
          if(body.delivery==="manual" || body.delivery==="hosted")return json(await publishManualApk(env.DB,body,email,env.APK_CERT_SHA256,u.origin,fetcher),201);
          if(body.delivery==="direct")return json(await publishDirectApk(env.DB,body,email,env.APK_CERT_SHA256,u.origin),201);
          return json(await publishApk(env.DB,body,email,env.APK_CERT_SHA256,env.APK_STORE,fetcher),201);
        }
        if(p==="/api/admin/releases/purge"){
          if(m!=="POST")throw method();
          sameOrigin(req);
          return json(await purgeReleases(env.DB,await boundedBody(req,500)));
        }
        const deleteMatch=/^\/api\/admin\/releases\/([0-9]+)$/.exec(p);
        if(deleteMatch){
          if(m!=="DELETE")throw method();
          sameOrigin(req);
          return json(await retract(env.DB,queryInt(deleteMatch[1],1),email,env.APK_STORE));
        }
        if(p==="/api/admin/reports"){
          if(m!=="GET")throw method();
          return json(await listReports(env.DB,u.searchParams));
        }
        const reportDownload=/^\/api\/admin\/reports\/([0-9]+)\/download$/.exec(p);
        if(reportDownload){
          if(m!=="GET")throw method();
          const {filename,content,contentType}=await downloadReportLogs(env.DB,queryInt(reportDownload[1],1),u.searchParams.get("type"));
          return new Response(content,{status:200,headers:{...RESPONSE_HEADERS,"Content-Type":contentType,"Content-Disposition":`attachment; filename="${filename}"`,"Cache-Control":"private, no-store"}});
        }
        const reportDetail=/^\/api\/admin\/reports\/([0-9]+)$/.exec(p);
        if(reportDetail){
          const id=queryInt(reportDetail[1],1);
          if(m==="DELETE"){
            sameOrigin(req);
            return json(await deleteReport(env.DB,id));
          }
          if(m!=="GET")throw method();
          return json(await getReport(env.DB,id));
        }
        if(p.startsWith("/api/")||p==="/api/admin")throw missing();
      }
      if(p==="/api/v1/presence" && m==="POST"){
        await enforcePublicLimit(req,env);
        return json(await heartbeat(env,await boundedBody(req,36000),fetcher));
      }
      if(p==="/api/v1/reports"){
        if(m!=="POST")throw method();
        await enforcePublicLimit(req,env);
        const result=await submitProblemReport(env,await boundedBody(req,MAX_REPORT_BYTES),fetcher);
        return json(result,result.duplicate?200:201);
      }
      if(p==="/api/v1/cloud" && m==="GET"){
        await enforcePublicLimit(req,env);
        return await clientCloud(req,env,u,sign);
      }
      const cloud=/^\/api\/internal\/apk\/cloud\/([a-z0-9_-]+)$/.exec(p);
      if(cloud){
        if(m!==(cloud[1]==="finish"?"POST":"PUT"))throw method();
        await enforcePublicLimit(req,env);
        return json(await uploadCloud(req,env,cloud[1]==="finish"?null:cloud[1]));
      }
      const part=/^\/api\/internal\/apk\/part\/([0-7])$/.exec(p);
      if(part && m==="PUT"){
        await enforcePublicLimit(req,env);
        return json(await receivePart(req,env,Number(part[1])));
      }
      if(p==="/api/internal/apk/proof"){
        if(m!=="POST")throw method();
        await enforcePublicLimit(req,env);
        const raw=await verifiedBuild(await boundedBody(req,4_000),env.APK_BUILD_PUBLIC_KEY);
        const data=apkInput(raw,env.APK_CERT_SHA256,()=>directBuildRef(raw.versionCode,raw.sha256));
        const result=raw.parts?await registerArtifact(env,data,raw):await saveBuiltApk(env.DB,data);
        return json(result,201);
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
        const protocol=queryInt(u.searchParams.get("protocol")??"1",1);
        assert(protocol<=4,400,"Protocolo de atualização não suportado.");
        const clientRevision=queryInt(u.searchParams.get("revision")??"0",0);
        await enforcePublicLimit(req,env);
        return json(await sign(await publicUpdate(env.DB,version,env.APK_CERT_SHA256,u.origin,protocol,clientRevision,await sourceHash(env.DB,req,version)),env));
      }
      if(p==="/api/v1/releases"){
        if(m!=="GET")throw method();
        const before=cursor(u.searchParams,"before");
        await enforcePublicLimit(req,env);
        return json(await publicList(env.DB,before));
      }
      const apk=/^\/api\/v1\/apk\/([0-9]+)\/([0-9a-f]{64})$/.exec(p);
      if(apk){
        if(m!=="GET")throw method();
        const version=queryInt(apk[1],1);
        await enforcePublicLimit(req,env);
        const installed=Number(req.headers.get("X-FCC-Version"));
        const source=installed>0 && Number.isSafeInteger(installed) ? await sourceHash(env.DB,req,installed) : "";
        const blocked=await env.DB.prepare("SELECT 1 FROM ob_policy WHERE code=? AND hash=? AND state<>'active'").bind(version,apk[2]).first();
        if(blocked)throw missing();
        const offset=Number(/^bytes=(\d+)-/.exec(req.headers.get("Range"))?.[1]||0);
        const file=await stagedFile(env,version,apk[2],false,installed||0,source,offset)??await readPublishedApk(env.DB,env.APK_STORE,version,apk[2]);
        return await transfer(req,env.DB,apk[2],file,{...RESPONSE_HEADERS,
          "Content-Type":"application/vnd.android.package-archive",
          "Content-Disposition":file.httpMetadata?.contentDisposition??`attachment; filename="free-claude-code-${version}.apk"`,
          "Cache-Control":"private, no-store","ETag":'"'+apk[2]+'"'});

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
      if(adminPath(p))headers.set("Cache-Control","no-store");
      return new Response(result.body,{status:result.status,statusText:result.statusText,headers});
    }catch(e){
      if(new URL(req.url).pathname==="/api/v1/presence" && (!(e instanceof HttpError) || e.status>=500 || e.status===403)){
        const code=e instanceof HttpError && ["P_APK","P_ATTEST","P_SIG"].includes(e.message)?e.message:"P_SERVER";
        console.warn(code);
        return json({error:code},code==="P_SERVER"?503:403);
      }
      if(e instanceof HttpError)return json({error:e.message,...(e.code?{code:e.code}:{})},e.status,e.status===429?{"Retry-After":String(e.retryAfter??60)}:{});
      // No provider responses, credentials, SQL, or request details in errors/logs.
      return json({error:"Serviço temporariamente indisponível."},503);
    }
  };
}

export default {fetch:makeHandler()};
