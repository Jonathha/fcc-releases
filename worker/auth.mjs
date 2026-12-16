import {HttpError, assert, dec, enc, from64} from "./policy.mjs";

const jwksCache=new Map();
export async function admin(request,env,fetcher=fetch) {
  const origin=env.ACCESS_TEAM_ORIGIN, audience=env.ACCESS_AUD;
  const allowed=String(env.ADMIN_EMAIL??"").trim().toLowerCase();
  assert(typeof origin==="string" && /^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.cloudflareaccess\.com$/.test(origin)&&
    typeof audience==="string" && audience.length>=16 && !!allowed,503,"Acesso administrativo ainda não configurado.");
  const token=request.headers.get("Cf-Access-Jwt-Assertion");
  assert(token && token.length<8192 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token),
    401,"Entre no painel pelo Cloudflare Access.");
  const parts=token.split(".");
  let header,claims,signature;
  try {
    header=JSON.parse(dec.decode(from64(parts[0])));
    claims=JSON.parse(dec.decode(from64(parts[1])));
    signature=from64(parts[2]);
  } catch { throw new HttpError(401,"Sessão inválida."); }
  const now=Math.floor(Date.now()/1000);
  assert(header?.alg==="RS256"&&typeof header?.kid==="string"&&header.kid.length<=150&&
    claims?.iss===origin&&Array.isArray(claims.aud)&&claims.aud.includes(audience)&&
    Number.isSafeInteger(claims.exp)&&claims.exp>now&&Number.isSafeInteger(claims.iat)&&claims.iat<=now+30&&
    (claims.nbf===undefined||(Number.isSafeInteger(claims.nbf)&&claims.nbf<=now+30))&&
    typeof claims.email==="string"&&claims.email.toLowerCase()===allowed,403,"Sessão sem acesso administrativo.");
  let entry=jwksCache.get(origin);
  if(!entry||entry.expiry<Date.now()){
    let result;
    try {
      const response=await fetcher(origin+"/cdn-cgi/access/certs",{redirect:"error",signal:AbortSignal.timeout(5000)});
      assert(response.ok,502,"Não foi possível validar a sessão.");
      result=await response.json();
    } catch { throw new HttpError(502,"Não foi possível validar a sessão."); }
    assert(Array.isArray(result.keys),502,"Não foi possível validar a sessão.");
    entry={keys:result.keys,expiry:Date.now()+60_000};
    if(jwksCache.size>=16)jwksCache.clear();
    jwksCache.set(origin,entry);
  }
  const jwk=entry.keys.find(x=>x.kid===header.kid&&x.kty==="RSA"&&(!x.alg||x.alg==="RS256"));
  assert(jwk,401,"Sessão inválida.");
  try {
    const key=await crypto.subtle.importKey("jwk",jwk,{name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"},false,["verify"]);
    const ok=await crypto.subtle.verify("RSASSA-PKCS1-v1_5",key,signature,enc.encode(parts[0]+"."+parts[1]));
    assert(ok,401,"Sessão inválida.");
  }catch{throw new HttpError(401,"Sessão inválida.");}
  return allowed;
}
