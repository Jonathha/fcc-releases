import {assert,digest,enc,HttpError} from "./policy.mjs";

export async function transfer(req,db,hash,file,headers){
  const size=file.size;
  const range=req.headers.get("Range");
  const match=/^bytes=(\d+)-(\d*)$/.exec(range);
  const start=Number(match?.[1]||0),end=Number(match?.[2]||size-1);
  if(range && (!match || start>end || end>=size)){
    await file.body.cancel();
    return new Response(null,{status:416,headers:{"Content-Range":"bytes */"+size}});
  }
  const client=await digest(enc.encode("fcc-download:"+req.headers.get("CF-Connecting-IP").toLowerCase()));
  const now=Date.now(),cut=now-1200000;
  const old=req.headers.get("X-FCC-Transfer");
  // Keep the same ticket if a continuation loses its headers or any bytes.
  // A finished server stream does not prove the client received its final bytes.
  const resumed=start>0 && old && await db.prepare(`UPDATE transfers SET pos=? WHERE ticket=? AND client=? AND hash=?
    AND pos<=? AND started>? RETURNING ticket`).bind(start,old,client,hash,start,cut).first();
  const ticket=resumed?.ticket??crypto.randomUUID();
  if(!resumed){
    const opened=await db.prepare(`INSERT INTO transfers(ticket,client,hash,started,pos)
      SELECT ?,?,?,?,? WHERE (SELECT count(*) FROM transfers WHERE client=? AND started>?)<3 RETURNING ticket`)
      .bind(ticket,client,hash,now,start,client,cut).first();
    if(!opened){
      await file.body.cancel();
      const {t}=await db.prepare("SELECT min(started) t FROM transfers WHERE client=? AND started>?").bind(client,cut).first();
      throw new HttpError(429,"Limite de três downloads em 20 minutos.",Math.max(1,Math.ceil((t-cut)/1000)));
    }
  }
  const reader=file.body.getReader();
  let offset=file.offset||0;
  const body=new ReadableStream({
    async pull(controller){
      while(offset<=end){
        const {done,value}=await reader.read();
        if(done)throw Error("Arquivo R2 incompleto");
        const chunk=value.subarray(Math.max(0,start-offset),end-offset+1);
        offset+=value.length;
        if(chunk.length){controller.enqueue(chunk);break;}
      }
      if(offset>end){
        await reader.cancel();
        if(end===size-1 && (!start || resumed))await db.prepare("UPDATE transfers SET complete=1 WHERE ticket=?").bind(ticket).all();
        controller.close();
      }
    },
    cancel(reason){return reader.cancel(reason);}
  });
  return new Response(body,{status:range?206:200,headers:{...headers,"Content-Length":String(end-start+1),
    "X-FCC-Transfer":ticket,"Accept-Ranges":"bytes",...(range?{"Content-Range":`bytes ${start}-${end}/${size}`}:{})}});
}
