import {assert,base64url,digest,enc,from64} from "./policy.mjs";

export const ITERATIONS=12_000;
export const STRONG_ITERATIONS=600_000;
export const COOKIE="__Host-fcc_session";
export const SESSION_SECONDS=30*24*60*60;

// The password is randomly generated from at least 128 bits, not user-chosen.
// Keep existing high-entropy verifiers compatible; stronger verifiers are opt-in
// until the deployment CPU budget has been validated.
export async function derivePassword(password,salt,iterations=ITERATIONS){
  const key=await crypto.subtle.importKey("raw",enc.encode(password),"PBKDF2",false,["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({name:"PBKDF2",hash:"SHA-256",salt,iterations},key,256));
}
export const passwordMode=env=>env.ADMIN_AUTH_MODE==="password";
export function passwordConfig(env){
  const email=String(env.ADMIN_EMAIL??"").trim().toLowerCase();
  assert(passwordMode(env)&&/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)&&
    typeof env.LOGIN_RATE_LIMIT?.limit==="function"&&env.DB,503,"Login administrativo ainda não configurado.");
  return {email};
}
async function passwordAccount(env){
  const {email}=passwordConfig(env);
  const row=await env.DB.prepare("SELECT password_verifier FROM admin_accounts WHERE email=? AND enabled=1")
    .bind(email).first();
  const verifier=row?.password_verifier;
  const m=typeof verifier==="string"?/^pbkdf2-sha256:(12000|600000):([A-Za-z0-9_-]{22}):([A-Za-z0-9_-]{43})$/.exec(verifier):null;
  assert(m,401,"E-mail ou senha inválidos.");
  const iterations=Number(m[1]),salt=from64(m[2]),key=from64(m[3]);
  assert(salt.length===16&&key.length===32&&base64url(salt)===m[2]&&base64url(key)===m[3],401,"E-mail ou senha inválidos.");
  return {email,salt,key,verifier,iterations};
}
const nowSec=()=>Math.floor(Date.now()/1000);
const tokenHash=token=>digest(enc.encode(token));
const cookieStr=(value,max)=>COOKIE+"="+value+"; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age="+max;
const readCookie=req=>{
  const raw=req.headers.get("Cookie");
  if(!raw||raw.length>8192)return null;
  const found=raw.split(";").map(s=>s.trim()).filter(s=>s.startsWith(COOKIE+"="));
  const value=found.length===1?found[0].slice(COOKIE.length+1):"";
  return /^[A-Za-z0-9_-]{43}$/.test(value)?value:null;
};
const equal=(a,b)=>{
  let diff=a.length^b.length;
  for(let i=0;i<a.length;i++)diff|=a[i]^(b[i]??0);
  return diff===0;
};

export async function enforceLoginLimit(req,env){
  passwordConfig(env);
  // This is an edge-supplied header; never trust X-Forwarded-For or client keys.
  const ip=req.headers.get("CF-Connecting-IP");
  assert(typeof ip==="string"&&/^[a-f0-9.:]{3,45}$/i.test(ip),503,"Não foi possível validar a origem da conexão.");
  const counter=await env.LOGIN_RATE_LIMIT.limit({key:"fcc-admin-login:"+ip.toLowerCase()});
  assert(counter.success===true,429,"Muitas tentativas. Espere um minuto e tente de novo.");
  // One atomic, bounded counter shared by all edge locations.
  const minute=Math.floor(nowSec()/60);
  const global=await env.DB.prepare("INSERT INTO admin_login_window(slot,minute,attempts) VALUES(1,?,1) ON CONFLICT(slot) DO UPDATE SET minute=excluded.minute,attempts=CASE WHEN minute<excluded.minute THEN 1 ELSE attempts+1 END WHERE minute<excluded.minute OR (minute=excluded.minute AND attempts<60) RETURNING attempts").bind(minute).first();
  assert(global,429,"Muitas tentativas de acesso ao painel. Espere um minuto e tente de novo.");
}

export async function login(env,raw){
  assert(raw&&typeof raw.email==="string"&&raw.email.length<=254&&typeof raw.password==="string"&&
    raw.password.length>=1&&raw.password.length<=200,400,"Informe o e-mail e a senha.");
  const config=await passwordAccount(env);
  const got=await derivePassword(raw.password,config.salt,config.iterations);
  assert(equal(got,config.key)&&raw.email.trim().toLowerCase()===config.email,401,"E-mail ou senha inválidos.");
  const token=base64url(crypto.getRandomValues(new Uint8Array(32)));
  const [version,hash]=await Promise.all([digest(enc.encode(config.email+"\n"+config.verifier)),tokenHash(token)]);
  const now=nowSec();
  const [inserted]=await env.DB.batch([
    env.DB.prepare("INSERT INTO admin_sessions(token_hash,credential_version,created_at,expires_at) SELECT ?,?,?,? FROM admin_accounts WHERE email=? AND enabled=1 AND password_verifier=? RETURNING token_hash").bind(hash,version,now,now+SESSION_SECONDS,config.email,config.verifier),
    env.DB.prepare("DELETE FROM admin_sessions WHERE (expires_at <= ? OR credential_version <> ?) AND EXISTS (SELECT 1 FROM admin_sessions WHERE token_hash=?)").bind(now,version,hash),
    // Never let sessions grow without bound (login is the only insert).
    env.DB.prepare("DELETE FROM admin_sessions WHERE token_hash <> ? AND token_hash NOT IN (SELECT token_hash FROM admin_sessions WHERE token_hash <> ? ORDER BY created_at DESC,token_hash LIMIT 47) AND EXISTS (SELECT 1 FROM admin_sessions WHERE token_hash=?)").bind(hash,hash,hash)
  ]);
  assert(inserted.results.length===1,401,"Entre no painel novamente.");
  return {cookie:cookieStr(token,SESSION_SECONDS),email:config.email};
}

export async function passwordAdmin(req,env){
  passwordConfig(env);
  const token=readCookie(req);
  assert(token,401,"Entre no painel.");
  const config=await passwordAccount(env);
  const [version,hash]=await Promise.all([digest(enc.encode(config.email+"\n"+config.verifier)),tokenHash(token)]);
  const session=await env.DB.prepare("SELECT token_hash FROM admin_sessions WHERE token_hash=? AND credential_version=? AND expires_at>?")
    .bind(hash,version,nowSec()).first();
  assert(session,401,"Entre no painel novamente.");
  return config.email;
}

export async function logout(req,env){
  passwordConfig(env);
  const token=readCookie(req);
  if(token)await env.DB.batch([
    env.DB.prepare("DELETE FROM admin_sessions WHERE token_hash=?").bind(await tokenHash(token))
  ]);
  return cookieStr("",0);
}
