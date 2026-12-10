import {assert,base64url,commitSha,dec,digest,enc,from64,github,HttpError,REPO} from "./policy.mjs";

const slot = "SELECT app_id,slug,key_iv,encrypted_key,verified_at FROM github_connection WHERE slot=1";
const repoOwner = REPO.split("/")[0].toLowerCase();
const now = () => Math.floor(Date.now()/1000);
const headers = {"Accept":"application/vnd.github+json","User-Agent":"fcc-releases","X-GitHub-Api-Version":"2022-11-28"};
const hasManualApp = e => e.GITHUB_APP_ID !== undefined || e.GITHUB_APP_PRIVATE_JWK !== undefined;
const keyConfigured = e => /^[a-zA-Z0-9_-]{43}$/.test(e.GITHUB_CONNECTION_KEY ?? "");
const hasManualToken = e => typeof e.GITHUB_READ_TOKEN === "string" && e.GITHUB_READ_TOKEN.length > 0;
const slugPattern = /^[a-z0-9][a-z0-9-]{0,99}$/;

const secureKey = e => {
  assert(keyConfigured(e),503,"Conexão do GitHub ainda não habilitada no Worker.");
  return crypto.subtle.importKey("raw",from64(e.GITHUB_CONNECTION_KEY),"AES-GCM",false,["encrypt","decrypt"]);
};
const aad = (id,slug) => enc.encode("fcc-releases/github-app/v1:"+id+":"+slug);

const derLength = n => n < 128 ? [n] : n < 256 ? [0x81,n] : [0x82,n >> 8,n & 0xff];
const der = (tag,data) => Uint8Array.of(tag,...derLength(data.length),...data);
async function privateJwk(pem) {
  assert(typeof pem==="string" && pem.length > 100 && pem.length <= 8192,502,"O GitHub não retornou uma chave válida.");
  const block = /^-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----\s*([A-Za-z0-9+/=\s]+)-----END \1-----\s*$/.exec(pem);
  assert(block,502,"O GitHub não retornou uma chave válida.");
  try {
    const data = from64(block[2].replace(/\s+/g,""));
    // GitHub may emit PKCS#1; WebCrypto imports an RSA key in PKCS#8.
    const pkcs8 = block[1] === "PRIVATE KEY" ? data : der(0x30,[
      0x02,0x01,0x00,0x30,0x0d,0x06,0x09,0x2a,0x86,0x48,0x86,0xf7,0x0d,0x01,0x01,0x01,0x05,0x00,
      ...der(0x04,data),
    ]);
    const key = await crypto.subtle.importKey("pkcs8",pkcs8,{name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"},true,["sign"]);
    return JSON.stringify(await crypto.subtle.exportKey("jwk",key));
  } catch {throw new HttpError(502,"O GitHub não retornou uma chave RSA válida.");}
}

export async function githubConnectionStatus(env) {
  if(hasManualApp(env) || hasManualToken(env)) {
    const slug = env.GITHUB_APP_SLUG;
    return {state:"configured",installUrl:hasManualApp(env)&&slugPattern.test(slug??"") ? installUrl(slug) : null};
  }
  if(!keyConfigured(env)) return {state:"unavailable"};
  const row=await env.DB.prepare(slot).first();
  if(!row) return {state:"disconnected"};
  return {state:row.verified_at ? "verified" : "install",installUrl:installUrl(row.slug),verifiedAt:row.verified_at};
}
const installUrl = slug => "https://github.com/apps/"+slug+"/installations/new";

export async function connectedGitHubEnv(env) {
  if(hasManualApp(env) || hasManualToken(env) || !keyConfigured(env)) return env;
  const row=await env.DB.prepare(slot).first();
  if(!row) return env;
  try {
    const bytes=await crypto.subtle.decrypt({
      name:"AES-GCM",iv:from64(row.key_iv),additionalData:aad(row.app_id,row.slug),
    },await secureKey(env),from64(row.encrypted_key));
    return {...env,GITHUB_APP_ID:row.app_id,GITHUB_APP_PRIVATE_JWK:dec.decode(bytes)};
  } catch {throw new HttpError(503,"A integração com o GitHub não está disponível. Verifique a configuração do Worker.");}
}

export async function startGitHubConnect(env,email,origin) {
  await secureKey(env);
  assert(!env.GITHUB_CONNECT_ORIGIN || env.GITHUB_CONNECT_ORIGIN===origin,403,"Use o endereço principal do painel para conectar.");
  assert((await githubConnectionStatus(env)).state==="disconnected",409,"Já existe uma conexão configurada.");
  const state=base64url(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB.prepare("INSERT INTO github_connection_pending(slot,state_hash,admin_email,expires_at) VALUES(1,?,?,?) ON CONFLICT(slot) DO UPDATE SET state_hash=excluded.state_hash,admin_email=excluded.admin_email,expires_at=excluded.expires_at")
    .bind(await digest(enc.encode(state)),email,now()+900).all();
  return {action:"https://github.com/settings/apps/new?state="+state,manifest:{
    name:"FCC Releases Repository Reader",
    url:origin,
    redirect_url:origin+"/github-return/",
    setup_url:origin+"/github-return/",
    description:"Leitura de arquivos e histórico do "+REPO+" para o painel FCC Releases.",
    hook_attributes:{url:origin+"/github-inactive",active:false},
    request_oauth_on_install:false,
    public:false,
    default_permissions:{contents:"read"},
    default_events:[],
  }};
}

export async function finishGitHubConnect(env,email,body,fetcher) {
  const encryption=await secureKey(env);
  const {state,code}=body??{};
  assert(typeof state==="string"&&/^[A-Za-z0-9_-]{43}$/.test(state)&&typeof code==="string"&&/^[A-Za-z0-9_-]{8,128}$/.test(code),400,"Retorno do GitHub inválido.");
  assert((await githubConnectionStatus(env)).state==="disconnected",409,"Já existe uma conexão configurada.");
  const valid=await env.DB.prepare("DELETE FROM github_connection_pending WHERE slot=1 AND state_hash=? AND admin_email=? AND expires_at>? RETURNING slot")
    .bind(await digest(enc.encode(state)),email,now()).first();
  assert(valid,403,"A solicitação do GitHub expirou ou não pertence a esta sessão. Volte à configuração e tente novamente.");
  const resp=await fetcher("https://api.github.com/app-manifests/"+code+"/conversions",{method:"POST",headers,redirect:"error",signal:AbortSignal.timeout(7500)});
  assert(resp.ok,502,"O GitHub não concluiu o cadastro da integração.");
  const app=await resp.json();
  assert(Number.isSafeInteger(app.id)&&app.id>0&&typeof app.slug==="string"&&slugPattern.test(app.slug)
    &&app.owner?.login?.toLowerCase()===repoOwner&&app.permissions?.contents==="read"
    && Object.entries(app.permissions).every(([key,value])=>["metadata","contents"].includes(key)&&value==="read")
    && app.events?.length===0,502,"Use a conta dona do repositório e autorize somente leitura de conteúdo.");
  const id=String(app.id), slug=app.slug;
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const cipher=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:aad(id,slug)},encryption,enc.encode(await privateJwk(app.pem)));
  await env.DB.prepare("INSERT INTO github_connection(slot,app_id,slug,key_iv,encrypted_key) VALUES(1,?,?,?,?)")
    .bind(id,slug,base64url(iv),base64url(cipher)).all();
  return {installUrl:installUrl(slug)};
}

export async function verifyGitHubConnect(env,fetcher) {
  const config=await connectedGitHubEnv(env);
  assert(hasManualApp(config)||hasManualToken(config),409,"Conecte o GitHub antes de verificar.");
  const commit=commitSha((await github(config,"/commits/main",fetcher)).sha);
  const verifiedAt=now();
  if(config!==env) await env.DB.prepare("UPDATE github_connection SET verified_at=? WHERE slot=1 AND app_id=?")
    .bind(verifiedAt,config.GITHUB_APP_ID).all();
  return {commit,verifiedAt};
}
