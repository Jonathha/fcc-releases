import {HttpError,assert,enc,int,safeHash,boundedBytes} from "./policy.mjs";

// Only publications served by this Worker. A manual URL can point to the same bytes.
export const storedRelease = alias => `(${alias}.publish_key GLOB 'hosted:*' OR
  (${alias}.publish_key NOT GLOB 'manual:*' AND EXISTS(SELECT 1 FROM built_apks b
   WHERE b.version_code=${alias}.apk_version AND b.sha256=${alias}.apk_sha256 AND b.url=${alias}.apk_url)))`;

export const schema=[
  `CREATE TABLE IF NOT EXISTS r2_removals(code INTEGER PRIMARY KEY, hash TEXT NOT NULL, parts INTEGER NOT NULL,
    actor TEXT NOT NULL, requested INTEGER NOT NULL, finished INTEGER)`,
  "CREATE INDEX IF NOT EXISTS removed_hash ON r2_removals(hash)",
  `CREATE TRIGGER IF NOT EXISTS no_removed_parts BEFORE INSERT ON staged
    WHEN EXISTS(SELECT 1 FROM r2_removals WHERE hash=NEW.hash AND parts>0)
    BEGIN SELECT RAISE(ABORT,'removed artifact'); END`,
  `CREATE TRIGGER IF NOT EXISTS no_removed_publication BEFORE INSERT ON releases
    WHEN EXISTS(SELECT 1 FROM r2_removals WHERE code=NEW.apk_version AND hash=NEW.apk_sha256)
    AND ${storedRelease("NEW")} BEGIN SELECT RAISE(ABORT,'removed artifact'); END`,
  "CREATE TABLE IF NOT EXISTS build_events(code INTEGER PRIMARY KEY, method TEXT NOT NULL, status TEXT NOT NULL, detail TEXT, updated INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS ob_policy(code INTEGER, hash TEXT, name TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'active', metadata TEXT NOT NULL, PRIMARY KEY(code,hash))",
  // Apply to new identities only. Replayed proofs and legacy installations keep their policy.
  `CREATE TRIGGER IF NOT EXISTS new_ob_pending AFTER INSERT ON built_apks
    WHEN NOT EXISTS(SELECT 1 FROM ob_policy WHERE code=NEW.version_code AND hash=NEW.sha256)
      AND NOT EXISTS(SELECT 1 FROM releases WHERE apk_version=NEW.version_code AND apk_sha256=NEW.sha256)
      AND NOT EXISTS(SELECT 1 FROM release_identities WHERE code=NEW.version_code AND hash=NEW.sha256)
    BEGIN
      INSERT INTO ob_policy(code,hash,name,state,metadata)
      VALUES(NEW.version_code,NEW.sha256,NEW.version_name,'pending','{}');
    END`,
  // Use a new view name: existing D1 databases retain the old distributable_apks definition.
  `CREATE VIEW IF NOT EXISTS removed_obs AS
    SELECT code,hash FROM ob_policy WHERE json_extract(metadata,'$.removedAt') IS NOT NULL`,
  `CREATE VIEW IF NOT EXISTS visible_apks AS
    SELECT b.* FROM built_apks b WHERE NOT EXISTS(
      SELECT 1 FROM removed_obs x WHERE x.code=b.version_code AND x.hash=b.sha256)`,
  `CREATE VIEW IF NOT EXISTS publishable_apks AS
    SELECT b.* FROM visible_apks b LEFT JOIN ob_policy o ON o.code=b.version_code AND o.hash=b.sha256
    WHERE coalesce(o.state,'active')='active'`,
  "CREATE TABLE IF NOT EXISTS profiles(id TEXT PRIMARY KEY, banned INTEGER DEFAULT 0, hits INTEGER DEFAULT 0, info TEXT DEFAULT '{}')",
  // A legacy heartbeat also advances signed, invalidating the previous exit.
  `CREATE VIEW IF NOT EXISTS device_presence AS
    SELECT d.*,CASE WHEN json_extract(p.info,'$.offlineAt')=d.signed THEN 0 ELSE d.seen END AS live_seen
    FROM devices d LEFT JOIN profiles p USING(id)`,
  "CREATE TABLE IF NOT EXISTS activity(day TEXT,id TEXT,hits INTEGER,PRIMARY KEY(day,id))",
  "CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT, at INTEGER, level TEXT, data TEXT)",
  "CREATE UNIQUE INDEX IF NOT EXISTS log_uid ON events(id,json_extract(data,'$.uid')) WHERE json_extract(data,'$.uid') IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS log_device ON events(id,at DESC,seq DESC)",
  "CREATE INDEX IF NOT EXISTS log_level ON events(level,at,id)",
  "CREATE INDEX IF NOT EXISTS device_ob ON devices(code,hash,seen)",
  "CREATE TABLE IF NOT EXISTS transfers(ticket TEXT PRIMARY KEY,client TEXT,hash TEXT,started INTEGER,pos INTEGER,complete INTEGER DEFAULT 0)",
  "CREATE INDEX IF NOT EXISTS client_time ON transfers(client,started)",
  "CREATE INDEX IF NOT EXISTS transfer_time ON transfers(started)",
  "CREATE INDEX IF NOT EXISTS transfer_expiry ON transfers(started) WHERE client IS NOT NULL",
  `CREATE TRIGGER IF NOT EXISTS forget_download_clients AFTER INSERT ON transfers
     BEGIN UPDATE transfers SET client=NULL WHERE client IS NOT NULL AND started<=NEW.started-1200000; END`,
  "CREATE INDEX IF NOT EXISTS release_hash ON releases(apk_version,apk_sha256,removed_at)",
  `CREATE TABLE IF NOT EXISTS problem_reports(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    brt_day TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    manufacturer TEXT NOT NULL,
    model TEXT NOT NULL,
    android_version TEXT NOT NULL,
    android_sdk INTEGER NOT NULL,
    app_version TEXT NOT NULL,
    app_code INTEGER NOT NULL,
    app_hash TEXT NOT NULL,
    message TEXT NOT NULL,
    message_graphemes INTEGER NOT NULL,
    error_logs TEXT NOT NULL,
    error_lines INTEGER NOT NULL,
    error_chars INTEGER NOT NULL,
    screen_logs TEXT NOT NULL,
    screen_lines INTEGER NOT NULL,
    screen_chars INTEGER NOT NULL
  )`,
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_problem_reports_request ON problem_reports(device_id,request_id)",
  "CREATE INDEX IF NOT EXISTS idx_problem_reports_device_day ON problem_reports(device_id,brt_day)",
  "CREATE INDEX IF NOT EXISTS idx_problem_reports_recent ON problem_reports(received_at DESC,id DESC)"
];

export async function workflow(req,env){
  const sig=req.headers.get("X-Hub-Signature-256")||"";
  assert(env.WORKFLOW_SECRET && /^sha256=[a-f0-9]{64}$/.test(sig),401,"Evento sem assinatura.");
  const bytes=await boundedBytes(req,500000);
  const key=await crypto.subtle.importKey("raw",enc.encode(env.WORKFLOW_SECRET),{name:"HMAC",hash:"SHA-256"},false,["verify"]);
  assert(await crypto.subtle.verify("HMAC",key,Uint8Array.from(sig.slice(7).match(/../g),x=>parseInt(x,16)),bytes),401,"Evento inválido.");
  const body=JSON.parse(new TextDecoder().decode(bytes)), run=body.workflow_run;
  const code=/^FCC release (\d+)$/.exec(run?.display_title)?.[1];
  if(code && body.repository?.full_name==="Jonathha/free-claude-code" && run.head_branch==="main" &&
      run.event==="workflow_dispatch" && run.path===".github/workflows/git-runtime.yml"){
    await recordRun(env.DB,Number(code),run);
  }
  return {ok:true};
}

export async function recordRun(db,code,run){
  const status=run.conclusion==="success"?"missing":run.conclusion||run.status;
  const pending=["requested","queued","waiting","pending","in_progress"];
  const terminal=["missing","failure","cancelled","timed_out","action_required","neutral","skipped","stale","startup_failure"];
  const time=Date.parse(run.updated_at), created=Date.parse(run.created_at)/1000+5;
  if(!Number.isFinite(time)||!Number.isFinite(created)||![...pending,...terminal].includes(status))return;
  await db.batch([
    db.prepare("UPDATE jobs SET run=? WHERE code=? AND run IS NULL AND created<=?").bind(String(run.id),code,created),
    db.prepare(`UPDATE build_events SET status=?,updated=? WHERE code=? AND updated<=?
      AND status IN ('unknown','requested','queued','waiting','pending','in_progress')
      AND (status!='in_progress' OR ?)
      AND EXISTS(SELECT 1 FROM jobs WHERE code=? AND run=? AND created<=?)`)
      .bind(status,time,code,time,+(!pending.includes(status)||status==="in_progress"),code,String(run.id),created)
  ]);
  return db.prepare("SELECT j.run,e.status FROM jobs j JOIN build_events e USING(code) WHERE j.code=?").bind(code).first();
}

export async function policy(db,id,code,hash){
  const row=await db.prepare(`SELECT (SELECT banned FROM profiles WHERE id=?) banned,
    (SELECT state FROM ob_policy WHERE code=? AND hash=?) state`).bind(id,code,hash).first();
  return row.banned ? "banned" : row.state||"active";
}

const catalog=`WITH artifacts AS (
 SELECT version_code code,sha256 hash,version_name name,size,signer_sha256 cert FROM built_apks
 UNION ALL SELECT apk_version,apk_sha256,max(apk_name),max(apk_size),NULL FROM releases r
 WHERE kind='apk' AND apk_sha256 IS NOT NULL AND NOT EXISTS
 (SELECT 1 FROM built_apks WHERE version_code=r.apk_version AND sha256=r.apk_sha256)
 GROUP BY apk_version,apk_sha256
 UNION ALL SELECT i.code,i.hash,'APK '||i.code,NULL,NULL FROM release_identities i
 WHERE NOT EXISTS(SELECT 1 FROM built_apks b WHERE b.version_code=i.code AND b.sha256=i.hash)
 AND NOT EXISTS(SELECT 1 FROM releases r WHERE r.apk_version=i.code AND r.apk_sha256=i.hash)
), usage AS (SELECT code,hash,count(*) total,sum(live_seen>=?) active FROM device_presence GROUP BY code,hash)
SELECT a.*,CASE WHEN d.finished IS NOT NULL THEN 'deleted' WHEN d.code IS NOT NULL THEN 'deleting'
 WHEN s.code IS NOT NULL OR EXISTS(SELECT 1 FROM releases r WHERE r.apk_version=a.code AND r.apk_sha256=a.hash
 AND r.removed_at IS NULL AND ${storedRelease("r")}) THEN 'stored' END storage,
coalesce(o.name,a.name) ob,coalesce(o.state,'active') state,
coalesce(u.total,0) total,coalesce(u.active,0) active,
coalesce(json_extract(o.metadata,'$.method'),CASE WHEN s.ready IS NOT NULL OR EXISTS(SELECT 1 FROM releases r JOIN built_apks b
 ON b.version_code=r.apk_version AND b.url=r.apk_url WHERE r.apk_version=a.code AND r.apk_sha256=a.hash)
 THEN 'r2' WHEN a.size IS NULL THEN 'unknown' ELSE 'external' END) method,
coalesce(json_extract(o.metadata,'$.date'),s.ready) built,
(SELECT min(created_at) FROM releases WHERE apk_version=a.code AND apk_sha256=a.hash) released,
EXISTS(SELECT 1 FROM releases WHERE apk_version=a.code AND apk_sha256=a.hash AND removed_at IS NULL) live
FROM artifacts a LEFT JOIN ob_policy o USING(code,hash) LEFT JOIN staged s USING(code,hash)
LEFT JOIN r2_removals d USING(code,hash) LEFT JOIN usage u USING(code,hash)
WHERE json_extract(o.metadata,'$.removedAt') IS NULL ORDER BY a.code DESC`;

export async function removeOb(db,body){
  const code=int(body?.code,1),hash=safeHash(body?.hash);
  // Keep the APK, its integrity proof and the existing access policy independent of the OB list.
  const row=await db.prepare(`INSERT INTO ob_policy(code,hash,name,metadata)
    SELECT code,hash,ob,json_object('removedAt',unixepoch()) FROM (${catalog}) WHERE code=? AND hash=?
    ON CONFLICT(code,hash) DO UPDATE SET metadata=json_set(ob_policy.metadata,'$.removedAt',unixepoch())
    RETURNING code`).bind(Date.now()-150000,code,hash).first();
  assert(row||await db.prepare(`SELECT 1 FROM ob_policy WHERE code=? AND hash=?
    AND json_extract(metadata,'$.removedAt') IS NOT NULL`).bind(code,hash).first(),404,"OB não encontrada.");
  return {deleted:true};
}

export async function releaseOb(db,body,signer){
  const code=int(body.code,1),hash=safeHash(body.hash);
  const row=await db.prepare(`UPDATE ob_policy SET state='active'
    WHERE code=? AND hash=? AND state='pending' AND json_extract(metadata,'$.removedAt') IS NULL
      AND EXISTS(SELECT 1 FROM built_apks b WHERE b.version_code=ob_policy.code
        AND b.sha256=ob_policy.hash AND b.signer_sha256=?)
    RETURNING code`).bind(code,hash,signer??"").first();
  assert(row,409,"A OB não está aguardando liberação ou não corresponde ao certificado oficial. Atualize a lista.");
  return {ok:true};
}

export async function operations(db,page,q,body){
  const now=Date.now();
  if(page==="obs"){
    if(body){
      const code=int(body.code,1),hash=safeHash(body.hash);
      assert(["active","retired","suspended","blocked"].includes(body.state),400,"Estado inválido.");
      const row=await db.prepare(`INSERT INTO ob_policy(code,hash,name,state,metadata)
        SELECT code,hash,ob,?,'{}' FROM (${catalog}) WHERE code=? AND hash=?
        ON CONFLICT(code,hash) DO UPDATE SET state=excluded.state WHERE ob_policy.state<>'pending' RETURNING code`)
        .bind(body.state,now-150000,code,hash).first();
      if(!row){
        const current=await db.prepare("SELECT state FROM ob_policy WHERE code=? AND hash=?").bind(code,hash).first();
        assert(current?.state!=="pending",409,"Use Liberar OB antes de alterar o estado.");
        throw new HttpError(404,"OB não encontrada.");
      }
      return {ok:true};
    }
    return (await db.prepare(catalog).bind(now-150000).all()).results;
  }
  if(page==="ban"){
    assert(body && typeof body.banned==="boolean",400,"Ação inválida.");
    const row=await db.prepare(`INSERT INTO profiles(id,banned) SELECT id,? FROM devices WHERE id=?
      ON CONFLICT(id) DO UPDATE SET banned=excluded.banned RETURNING id`).bind(+body.banned,safeHash(body.id)).first();
    assert(row,404,"Instalação desconhecida.");
    return {ok:true};
  }
  if(page==="logs"){
    const level=q.get("level");
    assert(!level||["ERROR","WARN","INFO"].includes(level),400,"Nível inválido.");
    const num=k=>int(Number(q.get(k)),0,Number.MAX_SAFE_INTEGER);
    const args=[safeHash(q.get("id")),num("from"),q.has("to")?num("to"):now];
    let where="id=? AND at BETWEEN ? AND ?";
    if(level){where+=" AND level=?";args.push(level);}
    if(q.has("seq")){where+=" AND (at,seq)<(?,?)";args.push(num("at"),num("seq"));}
    const {results}=await db.prepare("SELECT seq,at,level,data FROM events WHERE "+where+" ORDER BY at DESC,seq DESC LIMIT 51").bind(...args).all();
    return {more:results.length>50,items:results.slice(0,50)};
  }
  const days=int(Number(q.get("days")||7),1,90);
  const start=Date.parse(new Date(now-(days-1)*86400000).toISOString().slice(0,10));
  const [counts,series,obs]=await db.batch([
    db.prepare(`SELECT count(*) total,count(CASE WHEN seen>=? THEN 1 END) active,
      count(CASE WHEN banned THEN 1 END) banned,
      count(CASE WHEN code<(SELECT max(apk_version) FROM releases WHERE removed_at IS NULL) THEN 1 END) old,
      (SELECT count(*) FROM events WHERE level='ERROR' AND at>=?) errors,
      (SELECT count(*) FROM transfers WHERE complete AND started>=?) downloads FROM devices LEFT JOIN profiles USING(id)`).bind(start,start,start),
    db.prepare("SELECT day,count(*) devices,sum(hits) hits FROM activity WHERE day>=? GROUP BY day ORDER BY day DESC").bind(new Date(start).toISOString().slice(0,10)),
    db.prepare(`SELECT d.code,d.hash,o.name,count(*) total FROM devices d LEFT JOIN ob_policy o USING(code,hash)
      WHERE NOT EXISTS(SELECT 1 FROM removed_obs x WHERE x.code=d.code AND x.hash=d.hash)
      GROUP BY d.code,d.hash ORDER BY total DESC`)
  ]);
  return {...counts.results[0],series:series.results,obs:obs.results};
}
