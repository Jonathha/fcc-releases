import { X509Certificate, verify } from "node:crypto";
import { Buffer } from "node:buffer";
import { assert, int, safeHash, digest, enc, HttpError } from "./policy.mjs";

// Read definite-length DER fields without searching for byte patterns inside values.
function fields(bytes) {
  const result=[];
  let at=0;
  while (at<bytes.length) {
    const type=bytes[at++];
    let tag=type&31;
    if (tag===31) {
      tag=0;
      do {
        assert(at<bytes.length && tag<65536,403,"Tag inválida.");
        tag=tag*128+(bytes[at++]&127);
      } while (bytes[at-1]&128);
    }
    let size=bytes[at++];
    if (size&128) {
      const n=size&127;
      assert(n>0 && n<=3,403,"Comprimento inválido.");
      size=0;
      for(let i=0;i<n;i++) size=size*256+bytes[at++];
    }
    assert(at+size<=bytes.length && result.length<256,403,"Certificado inválido.");
    result.push({type,tag,data:bytes.subarray(at,at+size)});
    at+=size;
  }
  return result;
}
const children=node=>fields(node.data);
const num=node=>node.data.readUIntBE(0,node.data.length);
function extension(cert) {
  const tbs=children(fields(cert.raw)[0])[0];
  const block=children(tbs).find(x=>x.type===163);
  if (!block) return;
  for(const item of children(children(block)[0])) {
    const seq=children(item);
    if(seq[0].data.toString("hex")==="2b06010401d679020111")return children(children(seq.at(-1))[0]);
  }
}

let trust;
async function authorities(fetcher) {
  if(trust?.until>Date.now())return trust;
  const get=async path=>{
    const r=await fetcher("https://android.googleapis.com/attestation/"+path,{redirect:"error"});
    assert(r.ok,503,"Verificação Android temporariamente indisponível.");
    return r.json();
  };
  const [roots,status]=await Promise.all([get("root"),get("status")]);
  assert(Array.isArray(roots)&&status.entries,503,"Lista de certificados indisponível.");
  trust={roots:roots.map(pem=>new X509Certificate(pem)),revoked:status.entries,until:Date.now()+3600000};
  return trust;
}

async function attest(chain,env,fetcher,identity,code) {
  assert(Array.isArray(chain)&&chain.length>=2&&chain.length<=8,403,"Atestado ausente.");
  const certs=chain.map(s=>new X509Certificate(Buffer.from(s,"base64")));
  const {roots,revoked}=await authorities(fetcher);
  const root=roots.find(x=>x.fingerprint256===certs.at(-1).fingerprint256);
  assert(root,403,"Raiz desconhecida.");
  let expires=Date.now()+30*86400000;
  for(let i=certs.length-1;i>=0;i--){
    const cert=certs[i], parent=certs[i+1];
    const serial=cert.serialNumber.toLowerCase().replace(/^0+/,"");
    assert(!revoked[serial],403,"Certificado revogado.");
    if(parent)assert(parent.ca && cert.checkIssued(parent) && cert.verify(parent.publicKey),403,"Cadeia inválida.");
    assert(Date.parse(cert.validFrom)<=Date.now(),403,"Certificado futuro.");
    expires=Math.min(expires,Date.parse(cert.validTo));
    if(i>0)assert(!extension(cert),403,"Atestado fora da folha.");
  }
  assert(expires>Date.now(),403,"Atestado expirado.");
  const leaf=certs[0], desc=extension(leaf);
  assert(!leaf.ca && leaf.publicKey.asymmetricKeyType==="ec" && desc && [1,2].includes(num(desc[1])) && [1,2].includes(num(desc[3])),403,"Chave sem proteção de hardware.");
  assert(desc[4].data.toString("hex")===await digest(enc.encode("fcc-device-v1:"+identity)),403,"Vínculo inválido.");
  const auth=children(desc[7]);
  const boot=children(children(auth.find(x=>x.tag===704))[0]);
  assert(num(boot[1])===255 && num(boot[2])===0,403,"Inicialização não verificada.");
  const app=children(children(children(children(desc[6]).find(x=>x.tag===709))[0])[0]);
  const packages=children(app[0]), signatures=children(app[1]);
  const pkg=children(packages[0]);
  assert(packages.length===1 && pkg[0].data.toString()==="com.aistudio.freeclaudecode.qx7mwp" && num(pkg[1])===code &&
    signatures.length===1 && signatures[0].data.toString("hex")===env.APK_CERT_SHA256,403,"Aplicativo não reconhecido.");
  return {key:leaf.publicKey.export({type:"spki",format:"pem"}),expires};
}

const valid = (message,signature,key) => verify("sha256",Buffer.from(message),key,Buffer.from(signature,"base64"));
export async function heartbeat(env,body,fetcher) {
  const id=safeHash(body.id), code=int(body.code,1), hash=safeHash(body.hash);
  const now=Date.now(), stamp=body.time;
  assert(Number.isSafeInteger(stamp)&&Math.abs(now-stamp)<120000,400,"Relógio fora de sincronia.");
  const row=await env.DB.prepare("SELECT * FROM devices WHERE id=?").bind(id).first();
  const identity=[id,code,hash].join(":");
  const message="fcc-presence-v1:"+identity+":"+stamp;
  let key=row?.public_key, expires=row?.expires;
  if(!row || row.code!==code || row.hash!==hash || expires<=now || !valid(message,body.signature,key)){
    assert(body.chain,428,"Atestado necessário.");
    const known=await env.DB.prepare(`SELECT 1 FROM built_apks WHERE version_code=? AND sha256=? AND signer_sha256=?
      UNION ALL SELECT 1 FROM releases WHERE apk_version=? AND apk_sha256=? AND kind='apk'
      UNION ALL SELECT 1 FROM release_identities WHERE code=? AND hash=? LIMIT 1`)
      .bind(code,hash,env.APK_CERT_SHA256,code,hash,code,hash).first();
    assert(known,403,"Versão desconhecida.");
    try {
      ({key,expires}=await attest(body.chain,env,fetcher,identity,code));
      assert(valid(message,body.signature,key),403,"Assinatura inválida.");
    } catch(e) {
      if(e instanceof HttpError)throw e;
      throw new HttpError(403,"Não foi possível confirmar a instalação.");
    }
  }
  const changed=await env.DB.prepare(`INSERT INTO devices(id,code,hash,public_key,seen,signed,expires) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET code=excluded.code,hash=excluded.hash,public_key=excluded.public_key,
    seen=excluded.seen,signed=excluded.signed,expires=excluded.expires WHERE devices.signed<excluded.signed RETURNING id`)
    .bind(id,code,hash,key,now,stamp,expires).first();
  assert(changed,409,"Sinal repetido.");
  return {ok:true};
}

export async function sourceHash(db,req,version) {
  const id=req.headers.get("X-FCC-ID");
  if(!id || !/^[0-9a-f]{64}$/.test(id))return "";
  const stamp=Number(req.headers.get("X-FCC-Time"));
  if(Math.abs(Date.now()-stamp)>120000 || !Number.isSafeInteger(stamp))return "";
  const row=await db.prepare("SELECT hash,public_key FROM devices WHERE id=? AND code=? AND expires>?").bind(id,version,Date.now()).first();
  if(row && valid("fcc-update-v1:"+[id,version,row.hash,stamp].join(":"),req.headers.get("X-FCC-Signature")||"",row.public_key))return row.hash;
  return "";
}

export async function dashboard(db,page,online) {
  const cutoff=Date.now()-150000;
  const [totals,devices,versions]=await db.batch([
    db.prepare("SELECT count(*) AS total,count(CASE WHEN seen>=? THEN 1 END) AS online FROM devices").bind(cutoff),
    db.prepare("SELECT id,code,hash,seen,seen>=? AS online FROM devices WHERE seen>=? ORDER BY seen DESC,id LIMIT 5 OFFSET ?")
      .bind(cutoff,online?cutoff:0,(page-1)*5),
    db.prepare("SELECT code,hash,count(*) AS total,count(CASE WHEN seen>=? THEN 1 END) AS online,max(seen) AS last FROM devices GROUP BY code,hash ORDER BY code DESC").bind(cutoff),
  ]);
  return {...totals.results[0],devices:devices.results,versions:versions.results};
}
