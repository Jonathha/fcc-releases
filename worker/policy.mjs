export class HttpError extends Error {
  constructor(status, message, retryAfter) { super(message); this.status = status; this.retryAfter = retryAfter; }
}

export const assert = (ok, status, message) => {
  if (!ok) throw new HttpError(status, message);
};

export const enc = new TextEncoder();
export const dec = new TextDecoder("utf-8", {fatal:true});
export const REPO = "Jonathha/free-claude-code";
const APK_PREFIX = "/Jonathha/fcc-releases/releases/download/";
export const PATH = "updates/home.json";
export const INTERFACE_PATH = "updates/interface.json";
export const CONTENT_PATHS = Object.freeze([PATH, INTERFACE_PATH]);
export const MAX_FILE = 16 * 1024;
export const base64url = value => btoa(String.fromCharCode(...new Uint8Array(value)))
  .replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
export const from64 = value => Uint8Array.from(atob(value.replace(/-/g,"+").replace(/_/g,"/")), c=>c.charCodeAt(0));
export const toHex = value => Array.from(new Uint8Array(value), b=>b.toString(16).padStart(2,"0")).join("");
export const digest = async bytes => toHex(await crypto.subtle.digest("SHA-256", bytes));
export const commitSha = value => {
  assert(typeof value==="string" && /^[0-9a-f]{40}$/.test(value), 400, "Commit inválido.");
  return value;
};
export const int = (value,min,max=2147483647) => {
  assert(Number.isSafeInteger(value)&&value>=min&&value<=max,400,"Número fora do intervalo.");
  return value;
};
export const queryInt = (raw,min) => {
  assert(typeof raw==="string"&&/^(0|[1-9][0-9]{0,9})$/.test(raw),400,"Número inválido.");
  return int(Number(raw),min);
};
export const string = (value,min,max) => {
  assert(typeof value==="string"&&value.trim().length>=min&&value.length<=max&&
      !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value),400,"Texto inválido.");
  return value.trim();
};
export const safeHash = value => {
  assert(typeof value==="string"&&/^[0-9a-f]{64}$/.test(value),400,"SHA-256 inválido.");
  return value;
};
const object = value => {
  assert(value && typeof value==="object" && !Array.isArray(value),400,"Objeto inválido.");
  return value;
};
export function parseData(bytes,path=PATH) {
  assert(CONTENT_PATHS.includes(path),400,"Tipo de recurso não suportado.");
  assert(bytes.length>0&&bytes.length<=MAX_FILE,400,"Arquivo acima do limite ou vazio.");
  // Reject BOM rather than changing bytes after calculating the published hash.
  assert(!(bytes[0]===0xef&&bytes[1]===0xbb&&bytes[2]===0xbf),400,"Salve o JSON em UTF-8 sem BOM.");
  let data, schemaToken, spacingToken;
  try {
    data=JSON.parse(dec.decode(bytes),(key,value,context)=>{
      if(key==="schema")schemaToken=context?.source;
      if(key==="spacingDp")spacingToken=context?.source;
      return value;
    });
  }
  catch { throw new HttpError(400,"JSON ou UTF-8 inválido."); }
  object(data);
  assert(data.schema===1&&schemaToken==="1",400,"Formato de tela não suportado.");
  if(path===INTERFACE_PATH){
    assert(Object.keys(data).every(k=>["schema","welcome","spacingDp"].includes(k)),400,"Formato de interface não suportado.");
    assert(typeof data.welcome==="string"&&!/[\r\n]/u.test(data.welcome),400,"Saudação inválida.");
    string(data.welcome,1,80);
    assert(typeof spacingToken==="string"&&/^[0-9]+$/.test(spacingToken),400,"Espaçamento inválido.");
    int(data.spacingDp,12,24);
    return data;
  }
  assert(Object.keys(data).every(k=>["schema","title","message","tone"].includes(k)),400,"Formato de tela não suportado.");
  assert(typeof data.title === "string" && !/[\r\n]/u.test(data.title),400,"Título de tela inválido.");
  string(data.title,1,80);
  string(data.message,1,600);
  assert(data.tone===undefined||["neutral","info","success"].includes(data.tone),400,"Tom inválido.");
  return data;
}
export function contentInput(raw) {
  const body=object(raw);
  const commit=commitSha(body.commit);
  assert(Array.isArray(body.paths)&&body.paths.length>=1&&body.paths.length<=CONTENT_PATHS.length&&
    new Set(body.paths).size===body.paths.length&&body.paths.every(path=>CONTENT_PATHS.includes(path)),
    400,"Selecione arquivos de dados compatíveis, sem duplicatas.");
  assert(body.mode==="silent"||body.mode==="notice",400,"Modo inválido.");
  return {...fields(body),commit,mode:body.mode,paths:CONTENT_PATHS.filter(path=>body.paths.includes(path))};
}
export function fields(body) {
  object(body);
  const minVersion=int(body.minVersion,1);
  return {minVersion,maxVersion:int(body.maxVersion,minVersion),
    title:string(body.title,1,100),notes:string(body.notes,0,2000)};
}
export function apkInput(raw,expectedSigner) {
  const body=object(raw);
  const signer=safeHash(body.signerSha256);
  assert(typeof expectedSigner==="string"&&signer===expectedSigner,400,"O certificado do APK não está autorizado.");
  const url=string(body.url,1,350);
  let u;
  try {u=new URL(url);} catch {throw new HttpError(400,"URL de APK inválida.");}
  const tail=u.pathname.slice(APK_PREFIX.length);
  assert(u.origin==="https://github.com"&&u.href===url&&!u.username&&!u.password&&!u.search&&!u.hash&&
    u.pathname.startsWith(APK_PREFIX)&&/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.apk$/.test(tail),
    400,"Use um APK da página de Releases oficial.");
  return {versionCode:int(body.versionCode,1),versionName:string(body.versionName,1,50),url,
    sha256:safeHash(body.sha256),size:int(body.size,1,250_000_000),signer,commit:commitSha(body.commit)};
}
export async function verifySecret(actual, expected) {
  if(typeof actual!=="string"||typeof expected!=="string"||expected.length<32||actual.length>400) return false;
  const [a,b]=await Promise.all([crypto.subtle.digest("SHA-256",enc.encode(actual)),crypto.subtle.digest("SHA-256",enc.encode(expected))]);
  const x=new Uint8Array(a),y=new Uint8Array(b);
  let diff=0;
  for(let i=0;i<x.length;i++) diff|=(x[i]^y[i]);
  return diff===0;
}
export function sameOrigin(request) {
  assert(request.headers.get("Origin")===new URL(request.url).origin,403,"Origem não autorizada.");
}
export async function boundedBody(request, limit=12000) {
  const type=request.headers.get("Content-Type")?.split(";")[0]?.trim()?.toLowerCase();
  assert(type==="application/json",415,"Envie JSON.");
  const length=request.headers.get("Content-Length");
  assert(length===null||Number(length)<=limit,413,"Requisição muito grande.");
  assert(request.body,400,"Corpo obrigatório.");
  const reader=request.body.getReader(), chunks=[];
  let size=0;
  try {
    while(true) {
      const {value,done}=await reader.read();
      if(done)break;
      size+=value.byteLength;
      if(size>limit){await reader.cancel();throw new HttpError(413,"Requisição muito grande.");}
      chunks.push(value);
    }
  }finally{reader.releaseLock();}
  const data=new Uint8Array(size);
  let i=0;
  for(const chunk of chunks){data.set(chunk,i);i+=chunk.length;}
  try{return JSON.parse(dec.decode(data));}
  catch{throw new HttpError(400,"JSON inválido.");}
}

const githubApi=(path,options,fetcher)=>fetcher("https://api.github.com"+path,{
  ...options,redirect:"error",signal:AbortSignal.timeout(7500),
  headers:{Accept:"application/vnd.github+json","User-Agent":"fcc-releases","X-GitHub-Api-Version":"2022-11-28",...options.headers}
});
// Verify the exact public release asset independently of the registration caller.
export async function verifyPublishedApk(apk,fetcher=fetch) {
  const url=new URL(apk.url);
  assert(url.origin==="https://github.com"&&url.pathname.startsWith(APK_PREFIX),400,"URL de APK inválida.");
  const parts=url.pathname.slice(APK_PREFIX.length).split("/");
  assert(parts.length===2&&/^[A-Za-z0-9_.-]+$/.test(parts[0]),400,"Tag do APK inválida.");
  const response=await githubApi("/repos/Jonathha/fcc-releases/releases/tags/"+encodeURIComponent(parts[0]),{},fetcher);
  assert(response.ok,502,"Não foi possível confirmar o APK publicado no GitHub.");
  const release=await response.json();
  assert(release?.draft===false&&Array.isArray(release.assets),502,"O APK não pertence a uma release pública confirmada.");
  const asset=release.assets.find(item=>item?.browser_download_url===apk.url);
  assert(asset?.state==="uploaded"&&asset.size===apk.size&&asset.digest==="sha256:"+apk.sha256,
    409,"Tamanho ou SHA-256 do APK diverge do arquivo publicado no GitHub.");
}
let appTokenCache;
async function githubAppToken(env,fetcher) {
  const id=env.GITHUB_APP_ID, file=env.GITHUB_APP_PRIVATE_JWK;
  assert(typeof id==="string"&&/^[A-Za-z0-9_.-]{1,80}$/.test(id)&&typeof file==="string"&&file.length<=8192,
    503,"GitHub App não configurado.");
  const cacheKey=id+":"+await digest(enc.encode(file));
  if(appTokenCache?.cacheKey===cacheKey&&appTokenCache.expiry>Date.now()+60_000) return appTokenCache.token;
  let key;
  try {
    key=await crypto.subtle.importKey("jwk",JSON.parse(file),{name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"},false,["sign"]);
  } catch {throw new HttpError(503,"GitHub App não configurado.");}
  const now=Math.floor(Date.now()/1000);
  const head=base64url(enc.encode(JSON.stringify({alg:"RS256",typ:"JWT"})));
  const claims=base64url(enc.encode(JSON.stringify({iat:now-60,exp:now+480,iss:id})));
  const data=head+"."+claims;
  const sig=await crypto.subtle.sign("RSASSA-PKCS1-v1_5",key,enc.encode(data));
  const Authorization="Bearer "+data+"."+base64url(sig);
  const installation=await githubApi("/repos/"+REPO+"/installation",{headers:{Authorization}},fetcher);
  assert(installation.ok,502,"Instale o GitHub App no repositório do app.");
  const info=await installation.json();
  const [owner, repoName]=REPO.split("/");
  assert(Number.isSafeInteger(info.id)&&info.id>0&&info.account?.login?.toLowerCase()===owner.toLowerCase()&&!info.suspended_at,
    502,"Instalação do GitHub App não autorizada.");
  const result=await githubApi("/app/installations/"+info.id+"/access_tokens",{
    method:"POST",headers:{Authorization,"Content-Type":"application/json"},
    body:JSON.stringify({repositories:[repoName],permissions:{contents:"read"}})
  },fetcher);
  assert(result.ok,502,"Não foi possível autorizar a leitura do repositório.");
  const json=await result.json(), expiry=Date.parse(json.expires_at);
  assert(typeof json.token==="string"&&json.token.length>10&&json.token.length<500&&
    Number.isFinite(expiry)&&expiry>Date.now()&&
    json.permissions?.contents==="read"&&Object.entries(json.permissions).every(([k,v])=>["metadata","contents"].includes(k)&&v==="read")&&
    (!json.repositories||(json.repositories.length===1&&json.repositories[0]?.full_name?.toLowerCase()===REPO.toLowerCase())),
    502,"O GitHub não confirmou uma autorização restrita de leitura.");
  appTokenCache={cacheKey,expiry,token:json.token};
  return json.token;
}
export async function github(env,path,fetcher=fetch) {
  const withApp=env.GITHUB_APP_ID!==undefined||env.GITHUB_APP_PRIVATE_JWK!==undefined;
  const token=withApp?await githubAppToken(env,fetcher):env.GITHUB_READ_TOKEN;
  const Authorization=token?"Bearer "+token:undefined;
  const headers=Authorization?{Authorization}:{};
  const url="/repos/"+REPO+path;
  const response=await githubApi(url,{headers},fetcher);
  // Revocations/reinstallations may invalidate a cached token before expiration.
  // Drop it without repeating an API request in the same user action.
  if(withApp&&response.status===401&&appTokenCache?.token===token)appTokenCache=undefined;
  if (response.status === 429 || (response.status === 403 && (response.headers.get("x-ratelimit-remaining")==="0" || response.headers.has("Retry-After")))) {
    const retry=Number(response.headers.get("Retry-After"))||0;
    const reset=response.headers.get("x-ratelimit-remaining")==="0"
      ? Math.ceil((Number(response.headers.get("x-ratelimit-reset"))||0)-Date.now()/1000):0;
    throw new HttpError(429,"O GitHub limitou temporariamente as consultas. Tente novamente mais tarde.",Math.min(86400,Math.max(60,retry,reset)));
  }
  assert(response.ok,response.status===404?404:502,"Não foi possível ler os dados do GitHub (HTTP "+response.status+").");
  return response.json();
}
export async function getSnapshot(env,commit,fetcher=fetch,paths=[PATH]) {
  assert(paths.length>=1&&paths.length<=CONTENT_PATHS.length&&new Set(paths).size===paths.length&&paths.every(path=>CONTENT_PATHS.includes(path)),400,"Arquivos incompatíveis.");
  // Require a commit from this repository and request the immutable version, never the current branch.
  const c=await github(env,"/commits/"+commitSha(commit),fetcher);
  assert(c.sha===commit,400,"Commit não encontrado neste repositório.");
  const snapshots=[];
  for(const path of paths){
    const obj=await github(env,"/contents/"+path+"?ref="+commit,fetcher);
    assert(obj.type==="file"&&obj.path===path&&obj.encoding==="base64"&&typeof obj.content==="string"&&
      Number.isSafeInteger(obj.size)&&obj.size>0&&obj.size<=MAX_FILE&&obj.content.length<=MAX_FILE*2,
      400,"Arquivo não suportado.");
    let bytes;
    try{bytes=from64(obj.content.replace(/\s+/g,""));}catch{throw new HttpError(400,"Arquivo inválido.");}
    assert(bytes.length===obj.size,400,"Tamanho do arquivo divergente.");
    parseData(bytes,path);
    snapshots.push({path,text:dec.decode(bytes),size:bytes.length,sha256:await digest(bytes)});
  }
  return snapshots;
}
const repositoryCache = new WeakMap();
const LIST_CACHE_SIZE = 12;

export async function repository(env,params,fetcher=fetch) {
  const ref=params.get("ref")??"main", base=params.get("base"), rawDays=params.get("days");
  if(ref!=="main")commitSha(ref);
  if(base!==null)commitSha(base);
  assert(rawDays===null||["1","3","7","30"].includes(rawDays),400,"Período inválido.");
  assert(rawDays===null||base===null,400,"Escolha um período ou um commit de base.");
  const days=rawDays===null?0:Number(rawDays);
  // This display cache never affects publication from a frozen commit.
  const scope=await digest(enc.encode(JSON.stringify([
    env.GITHUB_APP_ID??null,env.GITHUB_APP_PRIVATE_JWK??null,env.GITHUB_READ_TOKEN??null,
  ])));
  let cache=repositoryCache.get(fetcher);
  if(!cache){cache={entries:new Map(),limited:new Map()};repositoryCache.set(fetcher,cache);}
  const k=scope+":"+ref+":"+(base??"")+":"+days;
  const hit=cache.entries.get(k);
  if(hit && (hit.pending || hit.until>Date.now()))return hit.promise;
  if(hit)cache.entries.delete(k);
  const wait=Math.ceil(((cache.limited.get(scope)??0)-Date.now())/1000);
  if(wait>0)throw new HttpError(429,"O GitHub limitou temporariamente as consultas. Aguarde antes de tentar novamente.",wait);
  cache.limited.delete(scope);
  if(cache.entries.size>=LIST_CACHE_SIZE) {
    const old=[...cache.entries].find(([,value])=>!value.pending)?.[0];
    if(old===undefined)throw new HttpError(503,"Muitas consultas ao GitHub em andamento. Tente novamente.");
    cache.entries.delete(old);
  }
  const entry={pending:true,until:0,promise:null};
  entry.promise=readRepository(env,ref,base,fetcher,days).then(result=>{
    entry.pending=false;
    entry.until=Date.now()+((ref==="main"||days)?30_000:180_000);
    return result;
  },error=>{
    cache.entries.delete(k);
    if(error instanceof HttpError && error.status===429){
      if(cache.limited.size>=LIST_CACHE_SIZE)cache.limited.delete(cache.limited.keys().next().value);
      cache.limited.set(scope,Date.now()+1000*(error.retryAfter??60));
    }
    throw error;
  });
  cache.entries.set(k,entry);
  return entry.promise;
}

async function readRepository(env,ref,base,fetcher,days=0) {
  const c=await github(env,"/commits/"+ref,fetcher);
  const commit=commitSha(c.sha);
  const treeSha=commitSha(c.commit?.tree?.sha);
  let emptyBase=false;
  if(days){
    const cutoff=new Date(Date.now()-days*86400000).toISOString();
    const previous=await github(env,"/commits?sha="+commit+"&until="+encodeURIComponent(cutoff)+"&per_page=1",fetcher);
    assert(Array.isArray(previous),502,"O GitHub não retornou o histórico do período.");
    emptyBase=previous.length===0;
    base=emptyBase?null:commitSha(previous[0].sha);
  }
  const fetches=[github(env,"/git/trees/"+treeSha+"?recursive=1",fetcher)];
  if(base&&base!==commit)fetches.push(github(env,"/compare/"+base+"..."+commit,fetcher));
  const [tree,comp]=await Promise.all(fetches);
  return {commit,files:(tree.tree??[]).filter(x=>x.type==="blob").slice(0,3000)
      .map(({path})=>({path,eligible:CONTENT_PATHS.includes(path)})),
    changes:emptyBase?(tree.tree??[]).filter(x=>x.type==="blob").slice(0,3000).map(({path})=>({path,status:"added"})):(comp?.files??[]).slice(0,300).map(x=>({path:x.filename,status:x.status})),
    truncated:Boolean(tree.truncated||(tree.tree?.length??0)>3000||(comp?.files?.length??0)>=300)};
}
