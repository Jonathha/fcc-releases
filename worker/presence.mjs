import {policy} from "./operations.mjs";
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
      assert(bytes[at]!==0x80,403,"Tag inválida.");
      tag=0;
      do {
        assert(at<bytes.length && tag<65536,403,"Tag inválida.");
        tag=tag*128+(bytes[at++]&127);
      } while (bytes[at-1]&128);
      assert(tag>=31,403,"Tag inválida.");
    }
    assert(at<bytes.length,403,"Comprimento ausente.");
    let size=bytes[at++];
    if (size&128) {
      const n=size&127;
      assert(n>0 && n<=3 && at+n<=bytes.length && bytes[at]!==0,403,"Comprimento inválido.");
      size=0;
      for(let i=0;i<n;i++) size=size*256+bytes[at++];
      assert(size>=128,403,"Comprimento inválido.");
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

function verifyBoot(hardware) {
  const malformed="RootOfTrust inválido.";
  assert(hardware?.type===0x30,403,malformed);
  const roots=children(hardware).filter(field=>field.tag===704);
  assert(roots.length===1 && roots[0].type===0xbf,403,malformed);
  const wrapped=children(roots[0]);
  assert(wrapped.length===1 && wrapped[0].type===0x30,403,malformed);
  const boot=children(wrapped[0]);
  // Android's older three-field sequence omits verifiedBootHash.
  assert(boot.length===3 || boot.length===4,403,malformed);
  const [key,locked,state,hash]=boot;
  const digestField=field=>field.type===0x04 && field.data.length>0;
  assert(digestField(key) && (!hash || digestField(hash)),403,malformed);
  assert(locked.type===0x01 && locked.data.length===1,403,malformed);
  assert(state.type===0x0a && state.data.length===1,403,malformed);

  // Android reports an unlocked bootloader as UNVERIFIED (ORANGE).
  // Only the signed hardware extension can establish this exception.
  const deviceLocked=locked.data[0]!==0;
  const verified=state.data[0]===0;
  const unlockedBoot=!deviceLocked && state.data[0]===2;
  assert(verified || unlockedBoot,403,"Estado de inicialização não permitido.");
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
  const {roots,revoked}=await authorities(fetcher).catch(()=>{
    throw new HttpError(503,"P_SERVER");
  });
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
  verifyBoot(desc[7]);
  const app=children(children(children(children(desc[6]).find(x=>x.tag===709))[0])[0]);
  const packages=children(app[0]), signatures=children(app[1]);
  const pkg=children(packages[0]);
  assert(packages.length===1 && pkg[0].data.toString()==="com.aistudio.freeclaudecode.qx7mwp" && num(pkg[1])===code &&
    signatures.length===1 && signatures[0].data.toString("hex")===env.APK_CERT_SHA256,403,"Aplicativo não reconhecido.");
  return {key:leaf.publicKey.export({type:"spki",format:"pem"}),expires};
}

const valid = (message,signature,key) => verify("sha256",Buffer.from(message),key,Buffer.from(signature,"base64"));

export async function verifyDeviceRequest(env, body, fetcher, buildMessage) {
  const id = safeHash(body?.id), code = int(body?.code, 1), hash = safeHash(body?.hash);
  const now = Date.now(), stamp = body?.time;
  assert(Number.isSafeInteger(stamp) && Math.abs(now - stamp) < 120000, 400, "Relógio fora de sincronia.");
  const row = await env.DB.prepare("SELECT * FROM devices WHERE id=?").bind(id).first();
  const identity = [id, code, hash].join(":");
  const state = await policy(env.DB, id, code, hash);
  assert(state !== "banned" && state !== "blocked", 451, "Acesso bloqueado.");
  assert(state !== "pending", 423, "OB aguardando liberação.");
  assert(state !== "suspended", 423, "OB suspensa.");
  const message = await buildMessage(identity, stamp);
  let key = row?.public_key, expires = row?.expires, attested = false;
  if (!row || row.code !== code || row.hash !== hash || expires <= now || typeof body.signature !== "string" || !valid(message, body.signature, key)) {
    assert(body.chain, 428, "Atestado necessário.");
    assert(/^[0-9a-f]{64}$/.test(env.APK_CERT_SHA256), 503, "P_SERVER");
    const known = await env.DB.prepare(`SELECT 1 FROM built_apks WHERE version_code=? AND sha256=? AND signer_sha256=?
      UNION ALL SELECT 1 FROM releases WHERE apk_version=? AND apk_sha256=? AND kind='apk'
      UNION ALL SELECT 1 FROM release_identities WHERE code=? AND hash=? LIMIT 1`)
      .bind(code, hash, env.APK_CERT_SHA256, code, hash, code, hash).first();
    assert(known, 403, "P_APK");
    try {
      ({ key, expires } = await attest(body.chain, env, fetcher, identity, code));
    } catch (e) {
      if (e instanceof HttpError && e.status >= 500) throw e;
      if (e.code === "ERR_METHOD_NOT_IMPLEMENTED" || e.code === "ERR_NOT_IMPLEMENTED") throw new HttpError(503, "P_SERVER");
      throw new HttpError(403, "P_ATTEST");
    }
    assert(typeof body.signature === "string" && valid(message, body.signature, key), 403, "P_SIG");
    attested = true;
  }
  return { id, code, hash, now, stamp, state, key, expires, attested };
}

export async function heartbeat(env,body,fetcher) {
  const { id, code, hash, now, stamp, state, key, expires } = await verifyDeviceRequest(
    env,
    body,
    fetcher,
    async (identity, t) => body.report === undefined
      ? "fcc-presence-v1:" + identity + ":" + t
      : "fcc-presence-v2:" + identity + ":" + t + ":" + await digest(enc.encode(body.report)),
  );
  let info={},logs=[];
  if(body.report!==undefined){
    assert(typeof body.report==="string" && body.report.length<=6000,400,"Relatório inválido.");
    let report;
    try{report=JSON.parse(body.report);}catch{throw new HttpError(400,"JSON inválido.");}
    assert(typeof report?.model==="string" && report.model.length<=64 && Array.isArray(report.events) && report.events.length<=24,400,"Relatório inválido.");
    info={model:report.model,android:int(report.android,24,100)};
    assert(report.online===undefined || typeof report.online==="boolean",400,"Estado inválido.");
    if(report.online===false)info.offlineAt=stamp;
    logs=report.events.map(e=>{
      assert(["WARN","INFO","ERROR"].includes(e.level) && ["App","Agent","UI","DeepSeek-Web","Prévia","Update","Other"].includes(e.source)
        && ["main","worker","download","verified","limited","invalid","connection"].includes(e.context),400,"Evento inválido.");
      const entry={at:int(e.at,now-7*86400000,now+120000),level:e.level,source:e.source,context:e.context};
      if(e.uid!==undefined){
        assert(typeof e.uid==="string" && /^[0-9a-f]{32}$/.test(e.uid),400,"Identificador inválido.");
        entry.uid=e.uid;
      }
      return entry;
    });
  }
  const db=env.DB;
  // One transaction accepts a newer heartbeat, its counters and its event batch.
  // Apply the same replay predicate to every write before advancing the clock.
  const fresh="NOT EXISTS(SELECT 1 FROM devices WHERE id=? AND signed>=?)";
  const day=new Date(now).toISOString().slice(0,10);
  const writes=[
    db.prepare(`INSERT INTO profiles(id,hits,info) SELECT ?,1,? WHERE ${fresh} ON CONFLICT(id)
      DO UPDATE SET hits=hits+1,info=CASE WHEN excluded.info='{}' THEN info ELSE excluded.info END`)
      .bind(id,JSON.stringify(info),id,stamp),
    db.prepare(`INSERT INTO activity SELECT ?,?,1 WHERE ${fresh} ON CONFLICT(day,id) DO UPDATE SET hits=hits+1`)
      .bind(day,id,id,stamp)
  ];
  if(logs.length)writes.push(db.prepare(`INSERT INTO events(id,at,level,data)
    SELECT ?,json_extract(value,'$.at'),json_extract(value,'$.level'),value FROM json_each(?) WHERE ${fresh}
    ON CONFLICT(id,json_extract(data,'$.uid')) WHERE json_extract(data,'$.uid') IS NOT NULL DO NOTHING`)
    .bind(id,JSON.stringify(logs),id,stamp));
  writes.push(db.prepare(`INSERT INTO devices(id,code,hash,public_key,seen,signed,expires) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET code=excluded.code,hash=excluded.hash,public_key=excluded.public_key,
    seen=excluded.seen,signed=excluded.signed,expires=excluded.expires WHERE devices.signed<excluded.signed RETURNING id`)
    .bind(id,code,hash,key,now,stamp,expires));
  const results=await db.batch(writes);
  assert(results.at(-1).results.length,409,"Sinal repetido.");
  // Advertise support even for empty reports. Acknowledge only after the transaction commits.
  return {ok:true,state,logProtocol:1,ack:logs.at(-1)?.uid};
}

export async function sourceHash(db,req,version) {
  const id=req.headers.get("X-FCC-ID");
  if(!id || !/^[0-9a-f]{64}$/.test(id))return "";
  const stamp=Number(req.headers.get("X-FCC-Time"));
  if(Math.abs(Date.now()-stamp)>120000 || !Number.isSafeInteger(stamp))return "";
  const row=await db.prepare("SELECT hash,public_key FROM devices WHERE id=? AND code=? AND expires>?").bind(id,version,Date.now()).first();
  if(row && !["active","retired"].includes(await policy(db,id,version,row.hash)))return "";
  if(row && valid("fcc-update-v1:"+[id,version,row.hash,stamp].join(":"),req.headers.get("X-FCC-Signature")||"",row.public_key))return row.hash;
  return "";
}

export async function dashboard(db,page,online,q=new URLSearchParams()) {
  const cutoff=Date.now()-150000;
  const from=" FROM device_presence d LEFT JOIN profiles p USING(id) LEFT JOIN ob_policy o USING(code,hash) LEFT JOIN removed_obs x USING(code,hash)";
  const args=[],filters=[];
  const mode=q.get("filter");
  if(online){filters.push("live_seen>=?");args.push(cutoff);}
  if(q.get("ob")){filters.push("d.hash=? AND x.code IS NULL");args.push(safeHash(q.get("ob")));}
  if(mode==="old")filters.push("d.code<(SELECT max(apk_version) FROM releases WHERE removed_at IS NULL)");
  if(mode==="banned")filters.push("p.banned=1");
  if(mode==="errors")filters.push("EXISTS(SELECT 1 FROM events e WHERE e.id=d.id AND level='ERROR')");
  const where=filters.length?" WHERE "+filters.join(" AND "):"";
  const order=mode==="usage"?"hits DESC,seen DESC,id":"seen DESC,id";
  const [totals,devices,versions,count]=await db.batch([
    db.prepare("SELECT count(*) AS total,count(CASE WHEN live_seen>=? THEN 1 END) AS online FROM device_presence").bind(cutoff),
    db.prepare(`SELECT d.id,CASE WHEN x.code IS NULL THEN d.code END code,
      CASE WHEN x.code IS NULL THEN d.hash END hash,d.seen,d.expires,d.live_seen>=? online,coalesce(p.hits,0) hits,
      p.info,p.banned,x.code IS NOT NULL obRemoved,CASE WHEN x.code IS NULL THEN o.name END name,coalesce(o.state,'active') state`+from+where+" ORDER BY "+order+" LIMIT 5 OFFSET ?")
      .bind(cutoff,...args,(page-1)*5),
    db.prepare(`SELECT d.code,d.hash,o.name,count(*) total,sum(live_seen>=?) online,max(seen) last
      FROM device_presence d LEFT JOIN ob_policy o USING(code,hash)
      WHERE NOT EXISTS(SELECT 1 FROM removed_obs x WHERE x.code=d.code AND x.hash=d.hash)
      GROUP BY d.code,d.hash ORDER BY d.code DESC`).bind(cutoff),
    db.prepare("SELECT count(*) n"+from+where).bind(...args)
  ]);
  return {...totals.results[0],count:count.results[0].n,devices:devices.results,versions:versions.results};
}
