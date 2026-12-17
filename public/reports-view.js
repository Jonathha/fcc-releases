// Reports are text only. Keep a single complete response for the selected log;
// incremental rendering does not participate in copying or downloading.
export function initReports({api,el,goToLogin,confirmPublish}) {
  const $=s=>document.querySelector(s), list=$('#reports-list'), more=$('#more-reports'), reload=$('#reload-reports');
  const dialog=$('#report-logs-dialog'),viewport=$('#report-log-viewport'),stats=$('#report-logs-stats'),status=$('#report-logs-status');
  const errors=$('#report-log-errors'),screen=$('#report-log-screen'),copy=$('#report-logs-copy'),download=$('#report-logs-download');
  let rows=[],cursor=null,query='',seq=0,loading=false,viewSeq=0,detail=null,type='errors',activeLog=null,observer=null,frame=0;
  const seen=new Set();
  const received=new Intl.DateTimeFormat('pt-BR',{dateStyle:'short',timeStyle:'medium',timeZone:'America/Sao_Paulo'});
  const stamp=ms=>received.format(ms);
  const endpoint=(id,t)=>`/api/admin/reports/${encodeURIComponent(id)}/download?type=${encodeURIComponent(t)}`;
  function renderRow(row){
    const card=el('article','','card stack report-entry');
    card.append(el('h2',`FCC-${row.id} · ${row.manufacturer} ${row.model}`),el('p',`Recebido: ${stamp(row.receivedAt)} · Brasília: ${row.brtDay}`,'hint'),el('p',`Dispositivo: ${row.deviceId}`,'report-break'),el('p',`Android ${row.androidVersion} (API ${row.androidSdk}) · FCC ${row.appVersion} (${row.appCode})`,'hint'));
    if(row.message)card.append(el('p',row.message,'report-message'));
    if(row.errorSummary)card.append(el('p',row.errorSummary,'report-message'));
    card.append(el('p',`Erros: ${row.errorLines} linhas / ${row.errorChars} caracteres · Tela: ${row.screenLines} linhas / ${row.screenChars} caracteres`,'hint'));
    const actions=el('div','','row-actions');
    const open=el('button','Abrir logs','button secondary');open.type='button';open.addEventListener('click',()=>openReport(row.id));
    const remove=el('button','Apagar relatório','button secondary');remove.type='button';
    remove.addEventListener('click',()=>removeReport(row.id,remove));
    actions.append(open,remove);card.append(actions);
    return card;
  }
  async function removeReport(id,button){
    const feedback=$('#report-action-status');
    if(button.disabled)return;
    button.disabled=true;
    try{
      if(!await confirmPublish({title:'Apagar relatório?',message:'A mensagem e os logs serão apagados. Não dá para desfazer.',preview:`FCC-${id}`,action:'Apagar relatório',destructive:true}))return;
      feedback.textContent='Apagando relatório…';
      const result=await api(`/api/admin/reports/${encodeURIComponent(id)}`,{method:'DELETE'});
      if(result.deleted!==true||result.id!==id)throw new Error('Não foi possível confirmar a exclusão.');
      await load();
      feedback.textContent=`Relatório FCC-${id} apagado.`;
    }catch(e){if(!goToLogin(e))feedback.textContent=e.message;}
    finally{button.disabled=false;}
  }
  async function load(append=false){
    if(append&&(!cursor||loading))return;
    const n=++seq;loading=true;more.disabled=true;reload.disabled=true;list.setAttribute('aria-busy','true');
    if(!append){rows=[];seen.clear();cursor=null;list.replaceChildren(el('p','Consultando relatórios…','muted'));}
    try{
      const params=new URLSearchParams({limit:'20'});if(query)params.set('q',query);if(append&&cursor)params.set('before',cursor);
      const data=await api('/api/admin/reports?'+params);if(n!==seq)return;
      const fresh=data.reports.filter(row=>!seen.has(row.id));fresh.forEach(row=>seen.add(row.id));rows.push(...fresh);cursor=data.nextBefore;
      if(!append)list.replaceChildren();
      for(const row of fresh)list.append(renderRow(row));
      if(!rows.length)list.replaceChildren(el('p','Nenhum relatório encontrado.','muted'));
      $('#reports-count').textContent=`${data.totalCount} relatório(s)`;
    }catch(e){if(n===seq&&!goToLogin(e)){
      if(append)$('#reports-count').textContent=e.message;else list.replaceChildren(el('p',e.message,'feedback error'));
    }}finally{if(n===seq){loading=false;more.hidden=!cursor;more.disabled=false;reload.disabled=false;list.setAttribute('aria-busy','false');}}
  }
  function stopRender(){if(frame)cancelAnimationFrame(frame);frame=0;observer?.disconnect();observer=null;}
  function renderProgressively(text){
    stopRender();viewport.replaceChildren();viewport.scrollTop=0;
    // Split only for viewing; the stored text is not reconstructed from these rows.
    const lines=text===''?[]:text.split(/\r\n|\r|\n/);let next=0;
    if(!lines.length){viewport.append(el('p','Nenhum log registrado.','muted'));return;}
    const sentinel=el('div','','report-log-sentinel');sentinel.setAttribute('aria-hidden','true');viewport.append(sentinel);
    const batch=()=>{
      frame=0;if(!dialog.open||!sentinel.isConnected)return;
      const frag=document.createDocumentFragment(),end=Math.min(next+120,lines.length);
      for(;next<end;next++){
        const line=el('div','','report-log-line');line.append(el('span',String(next+1),'report-log-num'),el('span',lines[next],'report-log-text'));frag.append(line);
      }
      viewport.insertBefore(frag,sentinel);
      if(next===lines.length){observer?.disconnect();sentinel.remove();}
      else if(sentinel.getBoundingClientRect().top<viewport.getBoundingClientRect().bottom+240)frame=requestAnimationFrame(batch);
    };
    observer=new IntersectionObserver(entries=>{if(entries.some(e=>e.isIntersecting)&&!frame)frame=requestAnimationFrame(batch);},{root:viewport,rootMargin:'0px 0px 240px 0px'});
    observer.observe(sentinel);batch();
  }
  async function loadLog(t){
    if(!detail)return;const n=++viewSeq,id=detail.id;type=t;activeLog=null;stopRender();viewport.replaceChildren();viewport.scrollTop=0;
    errors.setAttribute('aria-pressed',String(t==='errors'));screen.setAttribute('aria-pressed',String(t==='screen'));
    const count=t==='errors'?[detail.errorLines,detail.errorChars]:[detail.screenLines,detail.screenChars];stats.textContent=`${count[0]} linhas · ${count[1]} caracteres`;
    copy.disabled=download.disabled=true;status.textContent='Carregando logs…';
    try{
      const response=await fetch(endpoint(id,t),{credentials:'same-origin',cache:'no-store',redirect:'error',signal:AbortSignal.timeout?AbortSignal.timeout(14000):undefined});
      if(!response.ok){const e=new Error('Não foi possível carregar os logs.');e.status=response.status;throw e;}
      // Use the original bytes for download and decode UTF-8 once for display/copy.
      const bytes=await response.arrayBuffer();const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
      if(n!==viewSeq||!dialog.open)return;
      const name=/filename="([^"\r\n]+)"/.exec(response.headers.get('Content-Disposition')??'')?.[1];
      if(!name)throw new Error('Nome do arquivo inválido.');
      activeLog={text,bytes,name,mime:response.headers.get('Content-Type')??'application/octet-stream'};
      renderProgressively(text);copy.disabled=download.disabled=false;status.textContent='';
    }catch(e){if(n===viewSeq&&!goToLogin(e))status.textContent=e.message;}
  }
  async function openReport(id){
    const n=++viewSeq;detail=null;activeLog=null;stopRender();viewport.replaceChildren();stats.textContent='';copy.disabled=download.disabled=true;
    $('#report-logs-title').textContent=`FCC-${id}`;$('#report-logs-meta').textContent='';status.textContent='Carregando relatório…';dialog.showModal();
    try{const data=await api(`/api/admin/reports/${encodeURIComponent(id)}`);if(n!==viewSeq||!dialog.open)return;detail=data;$('#report-logs-meta').textContent=`${data.manufacturer} ${data.model} · ${data.deviceId} · ${stamp(data.receivedAt)}`;await loadLog('errors');}
    catch(e){if(n===viewSeq&&!goToLogin(e))status.textContent=e.message;}
  }
  $('#reports-search-form').addEventListener('submit',e=>{e.preventDefault();query=$('#reports-search').value.trim();load();});
  reload.addEventListener('click',()=>load());more.addEventListener('click',()=>load(true));
  $('#report-logs-close').addEventListener('click',()=>dialog.close());dialog.addEventListener('close',()=>{++viewSeq;stopRender();detail=null;activeLog=null;viewport.replaceChildren();});
  errors.addEventListener('click',()=>{if(type!=='errors'||!activeLog)loadLog('errors');});screen.addEventListener('click',()=>{if(type!=='screen'||!activeLog)loadLog('screen');});
  copy.addEventListener('click',async()=>{if(!activeLog)return;const n=viewSeq;try{await navigator.clipboard.writeText(activeLog.text);if(n===viewSeq)status.textContent='Logs copiados.';}catch{if(n===viewSeq)status.textContent='Não foi possível copiar os logs.';}});
  download.addEventListener('click',()=>{if(!activeLog)return;const a=document.createElement('a');const url=URL.createObjectURL(new Blob([activeLog.bytes],{type:activeLog.mime}));a.href=url;a.download=activeLog.name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);});
  return {load};
}
