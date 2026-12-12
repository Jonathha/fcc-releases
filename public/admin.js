import { api, el, stamp, updateBadge } from '/common.js';

const $ = selector => document.querySelector(selector);
const form = $('#draft-form');
const dialog = $('#confirm-dialog');
const notice = $('#dashboard-notice');
const submit = $('#save-draft');
const version = $('#apk-build');
const apkUrl = $('#apk-url');
const recentList = $('#recent-list');
const selectRecent = $('#select-recent');
const selectedRecent = new Set();
let selectingRecent = false, purgingHistory = false;
const canPurge = row => Boolean(row.removedAt && row.deleted);
const pages = [...document.querySelectorAll('.panel')];
const nav = [...document.querySelectorAll('[data-page]')];
const state = { rows: [], nextBefore: null, filter: 'all', busy: false, authorized: false };

function feedback(message, error = false) {
  notice.textContent = message;
  notice.hidden = !message;
  notice.classList.toggle('error', error);
}

function draftError(message) {
  $('#draft-error').textContent = message;
  $('#draft-error').hidden = !message;
}

function goToLogin(error) {
  if (error?.status !== 401) return false;
  location.replace('/admin/');
  return true;
}

function route() {
  const id = location.hash.slice(1) || 'visao-geral';
  const target = pages.find(page => page.id === id) || pages[0];
  pages.forEach(page => { page.hidden = page !== target; });
  const navId = target.id === 'nova' ? 'atualizacoes' : target.id;
  nav.forEach(link => {
    if (link.dataset.page === navId) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  if (target.id !== 'visao-geral' && selectingRecent) endRecentSelection(false);
  target.querySelector('h1')?.focus({ preventScroll: true });
  window.scrollTo(0, 0);
  refresh(true);
}

window.addEventListener('hashchange', route);

function releaseRow(row, recent = false) {
  const entry = el('article', '', 'update-row');
  const details = el('div');
  const meta = el('div', '', 'history-meta');
  meta.append(
    el('span', row.deleted ? 'Excluída' : row.removedAt ? (row.managed ? 'Pausada' : 'Retirada') : 'Publicada', `badge ${row.removedAt ? 'retired' : 'good'}`),
    el('span', `${updateBadge(row)} · Revisão ${row.revision}`, 'muted'),
    el('span', `Versão ${row.versionName} · código ${row.versionCode}`, 'muted'),
  );
  const date = stamp(row.createdAt);
  if (date) meta.append(el('span', date, 'muted'));
  details.append(meta, el('h3', row.title));
  if (row.notes) details.append(el('p', row.notes, 'muted'));
  entry.append(details);
  if (row.hash) details.append(hashes(row.hash));
  if (row.sources?.length) details.append(el('small', 'Público · ' + row.sources.map(s => s.code + ' (' + s.hash.slice(0, 8) + ')').join(', ')));
  if (recent) {
    entry.dataset.revision = row.revision;
    entry.classList.toggle('recent-purgable', canPurge(row));
    if (selectingRecent) {
      if (canPurge(row)) {
        const label = el('label', '', 'recent-check');
        const check = el('input');
        check.type = 'checkbox';
        check.checked = selectedRecent.has(row.revision);
        check.disabled = purgingHistory;
        check.setAttribute('aria-label', `Selecionar ${row.title}, revisão ${row.revision}`);
        label.append(check, el('span', 'Selecionar'));
        details.append(label);
        entry.classList.toggle('recent-picked', check.checked);
        check.addEventListener('change', () => {
          if (check.checked) selectedRecent.add(row.revision);
          else selectedRecent.delete(row.revision);
          entry.classList.toggle('recent-picked', check.checked);
          updateRecentSelection();
        });
      }
      return entry;
    }
  } else if (canPurge(row)) {
    entry.append(action('Apagar do histórico', () => purgeHistory([row]), true));
  }
  if (row.managed && !row.deleted) {
    const actions = el('div', '', 'row-actions');
    actions.append(action(row.removedAt ? 'Retomar' : 'Pausar', () => change(row, row.removedAt ? 'resume' : 'pause')),
      action('Excluir link', () => change(row, 'delete'), true));
    entry.append(actions);
  } else if (!row.removedAt) {
    const remove = el('button', 'Retirar do ar', 'button secondary');
    remove.type = 'button';
    remove.addEventListener('click', () => removeRelease(row));
    const actions = el('div', '', 'row-actions');
    actions.append(remove, action('Excluir link', () => change(row, 'delete'), true));
    entry.append(actions);
  } else if (!row.deleted) {
    entry.append(action('Excluir link', () => change(row, 'delete'), true));
  }
  return entry;
}

function filteredRows() {
  return state.filter === 'all' ? state.rows : state.rows.filter(row =>
    state.filter === 'removed' ? Boolean(row.removedAt) : !row.removedAt);
}

function renderRows() {
  const rows = filteredRows();
  $('#all-list').replaceChildren(...rows.map(row => releaseRow(row)));
  if (!rows.length) $('#all-list').append(el('p', state.rows.length ? 'Nenhuma atualização neste filtro.' : 'Nenhuma versão publicada ainda.', 'empty catalog-empty'));
  renderRecent();
  const totals = state.totals ?? { live: 0, removed: 0 };
  $('#metrics').replaceChildren(
    metric('Publicadas', totals.live ?? 0),
    metric('Inativas', totals.removed ?? 0),
  );
  $('#all-list').setAttribute('aria-busy', 'false');
  $('#recent-list').setAttribute('aria-busy', 'false');
}

function updateRecentSelection() {
  const count = selectedRecent.size;
  $('#recent-count').textContent = count === 1 ? '1 publicação selecionada' : `${count} publicações selecionadas`;
  $('#review-recent').disabled = !count || purgingHistory;
  $('#cancel-recent').disabled = purgingHistory;
}
function renderRecent() {
  const rows = state.rows.slice(0, 5);
  const eligible = new Set(rows.filter(canPurge).map(row => row.revision));
  for (const id of selectedRecent) if (!eligible.has(id)) selectedRecent.delete(id);
  if (!eligible.size) selectingRecent = false;
  recentList.replaceChildren(...rows.map(row => releaseRow(row, true)));
  if (!rows.length) recentList.append(el('p', 'Nenhuma atualização publicada ainda.', 'muted'));
  selectRecent.hidden = selectingRecent || !eligible.size;
  selectRecent.disabled = purgingHistory;
  $('#recent-selection').hidden = !selectingRecent;
  $('#recent-hold-hint').hidden = selectingRecent || !eligible.size;
  updateRecentSelection();
}
function beginRecentSelection(id, focus = false) {
  if (selectingRecent || purgingHistory || dialog.open) return;
  selectingRecent = true;
  if (id !== undefined) selectedRecent.add(id);
  renderRecent();
  if (focus) recentList.querySelector('input')?.focus();
}
function endRecentSelection(focus = true) {
  selectingRecent = false;
  selectedRecent.clear();
  renderRecent();
  if (focus) (selectRecent.hidden ? $('#recent-title') : selectRecent).focus();
}
selectRecent.addEventListener('click', () => beginRecentSelection(undefined, true));
$('#cancel-recent').addEventListener('click', () => endRecentSelection());
$('#review-recent').addEventListener('click', () => purgeHistory(
  state.rows.slice(0, 5).filter(row => selectedRecent.has(row.revision) && canPurge(row))
).catch(error => { if (!goToLogin(error)) feedback(error.message, true); }));

const interactiveInRow = 'a,button,input,label,summary,details';
let heldRelease;
function cancelHold() {
  clearTimeout(heldRelease?.timer);
  heldRelease = null;
}
recentList.addEventListener('pointerdown', event => {
  if (heldRelease) cancelHold();
  if (selectingRecent || purgingHistory || !event.isPrimary || event.button !== 0 || event.target.closest(interactiveInRow)) return;
  const row = event.target.closest('.recent-purgable');
  if (!row) return;
  heldRelease = { x: event.clientX, y: event.clientY, pointer: event.pointerId, timer: setTimeout(() => {
    if (!row.isConnected) return cancelHold();
    cancelHold();
    beginRecentSelection(Number(row.dataset.revision));
  }, 500) };
});
window.addEventListener('pointermove', event => {
  if (heldRelease?.pointer === event.pointerId &&
      Math.hypot(event.clientX - heldRelease.x, event.clientY - heldRelease.y) > 10) cancelHold();
}, { passive: true });
for (const event of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(event, cancelHold);
window.addEventListener('scroll', cancelHold, { capture: true, passive: true });
recentList.addEventListener('contextmenu', event => {
  if (event.pointerType === 'touch' && event.target.closest('.recent-purgable') && !event.target.closest(interactiveInRow)) event.preventDefault();
});
recentList.addEventListener('click', event => {
  if (!selectingRecent || purgingHistory || event.target.closest(interactiveInRow)) return;
  event.target.closest('.recent-purgable')?.querySelector('input')?.click();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && selectingRecent && !dialog.open && !purgingHistory) endRecentSelection();
});

async function purgeHistory(rows) {
  if (!rows.length || purgingHistory) return;
  const batch = rows.length > 1;
  if (!await confirmPublish({
    title: batch ? `Apagar ${rows.length} publicações do histórico?` : 'Apagar publicação do histórico?',
    message: 'As publicações selecionadas serão removidas do banco e do painel. Não dá para desfazer.',
    preview: rows.map(row => `Revisão ${row.revision} · ${row.title}`).join('\n'),
    action: 'Apagar definitivamente',
    destructive: true,
  })) return;
  const revisions = rows.map(row => row.revision);
  purgingHistory = true;
  selectRecent.disabled = true;
  recentList.querySelectorAll('input').forEach(input => { input.disabled = true; });
  updateRecentSelection();
  try {
    const result = await api('/api/admin/releases/purge', jsonPost({ revisions }));
    const purged = new Set(result.purged);
    if (purged.size !== revisions.length || !revisions.every(id => purged.has(id))) {
      throw new Error('Não foi possível confirmar a exclusão. Confira o histórico.');
    }
    state.rows = state.rows.filter(row => !purged.has(row.revision));
    if (state.totals) state.totals.removed = Math.max(0, state.totals.removed - purged.size);
    const wasSelecting = selectingRecent;
    purgingHistory = false;
    selectingRecent = false;
    selectedRecent.clear();
    renderRows();
    if (wasSelecting && !$('#visao-geral').hidden) (selectRecent.hidden ? $('#recent-title') : selectRecent).focus();
    feedback(batch ? 'Publicações apagadas do histórico.' : 'Publicação apagada do histórico.');
  } catch (error) {
    if (!goToLogin(error)) {
      feedback(error.message, true);
      if (error.status === 409) await loadReleases();
    }
  } finally {
    purgingHistory = false;
    selectRecent.disabled = false;
    recentList.querySelectorAll('input').forEach(input => { input.disabled = false; });
    updateRecentSelection();
  }
}

function metric(label, value) {
  const item = el('div', '', 'metric');
  item.append(el('span', String(value), 'metric-value'), el('span', label, 'metric-label'));
  return item;
}

async function loadReleases(append = false) {
  const before = append ? state.nextBefore : null;
  if (append && !before) return;
  $('#more-releases').disabled = true;
  $('#more-releases').textContent = 'Consultando…';
  try {
    const data = await api('/api/admin/releases' + (before ? `?before=${before}` : ''));
    if (!Array.isArray(data.releases)) throw new Error('Histórico indisponível.');
    state.rows = [...new Map([...(append ? state.rows : []), ...data.releases].map(row => [row.revision, row])).values()]
      .sort((a, b) => b.revision - a.revision);
    state.totals = data.totals;
    state.nextBefore = data.nextBefore ?? null;
    renderRows();
  } catch (error) {
    if (!goToLogin(error)) feedback(error.message, true);
  } finally {
    const more = $('#more-releases');
    more.hidden = !state.nextBefore;
    more.disabled = false;
    more.textContent = 'Carregar atualizações anteriores';
  }
}

$('#more-releases').addEventListener('click', () => loadReleases(true));
$('#filters').addEventListener('click', event => {
  const button = event.target.closest('button[data-filter]');
  if (!button) return;
  state.filter = button.dataset.filter;
  $('#filters').querySelectorAll('button').forEach(node => node.setAttribute('aria-pressed', String(node === button)));
  renderRows();
});

function confirmPublish({ title, message, preview, action, destructive = false }) {
  if (dialog.open) return Promise.resolve(false);
  $('#confirm-title').textContent = title;
  $('#confirm-text').textContent = message;
  $('#confirm-preview').textContent = preview;
  $('#confirm-yes').textContent = action;
  $('#confirm-yes').classList.toggle('purge-confirm', destructive);
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'accept'), { once: true });
    dialog.returnValue = '';
    dialog.showModal();
  });
}

async function removeRelease(row) {
  if (!await confirmPublish({
    title: 'Retirar atualização do ar?',
    message: 'O APK deixa de ser oferecido em novas consultas. O histórico da publicação continua salvo.',
    preview: row.title,
    action: 'Retirar do ar',
  })) return;
  try {
    await api(`/api/admin/releases/${row.revision}`, { method: 'DELETE' });
    feedback('Atualização retirada do ar.');
    await loadReleases();
  } catch (error) {
    if (!goToLogin(error)) feedback(error.message, true);
  }
}

function updateSubmit() {
  submit.disabled = !state.authorized || state.busy;
}


async function publicationRequest(data) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(data)));
  const key = 'fcc-apk-publish:' + Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  let id;
  try { id = sessionStorage.getItem(key); } catch {}
  id ||= crypto.randomUUID();
  try { sessionStorage.setItem(key, id); } catch {}
  return { key, id };
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (!state.authorized || state.busy) return;
  draftError('');
  const data = new FormData(form);
  const title = String(data.get('title') ?? '').trim();
  const notes = String(data.get('notes') ?? '').trim();
  if (!title) return draftError('Preencha o título.');
  const requestData = {
    kind: 'apk', title, notes, scope: Number(data.get('scope')),
    ...(source.value ? { delivery: 'hosted', versionCode: Number(source.value) } :
      { delivery: 'manual', url: apkUrl.value.trim(), versionCode: Number(version.value), versionName: data.get('versionName').trim() }),
  };

  state.busy = true;
  source.disabled = true;
  version.disabled = true;
  apkUrl.readOnly = true;
  updateSubmit();
  submit.textContent = 'Publicando…';
  try {
    const request = await publicationRequest(requestData);
    const result = await api('/api/admin/releases', {
      method: 'POST', signal: AbortSignal.timeout?.(120000), headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...requestData, requestId: request.id }),
    });
    try { sessionStorage.removeItem(request.key); } catch {}
    if (!Number.isInteger(result.revision)) throw new Error('Não foi possível confirmar a publicação. Confira o histórico antes de tentar de novo.');
    form.reset();
    updateSubmit();
    feedback(`Atualização ${result.revision} publicada.`);
    location.hash = 'atualizacoes';
    await loadReleases();
  } catch (error) {
    if (!goToLogin(error)) draftError(error.message);
  } finally {
    state.busy = false;
    source.disabled = false;
    syncSource();
    apkUrl.readOnly = false;
    submit.textContent = 'Publicar';
    updateSubmit();
  }
});

$('#signout').addEventListener('click', async () => {
  try {
    await api('/api/admin/logout', { method: 'POST' });
  } finally {
    location.replace('/admin/');
  }
});

const source = $('#source');
let devicePage = 1, onlyOnline = false, sequence = 0, fetchingBuilds = false, generating = false;
const formatTime = value => new Date(value).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
const jsonPost = data => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });

function hashes(hash, id) {
  const box = el('details');
  box.append(el('summary', id ? 'ID completo e SHA-256' : 'SHA-256'));
  if (id) box.append(el('code', id));
  box.append(el('code', hash));
  return box;
}

function action(label, handler, danger = false) {
  const button = el('button', label, 'button secondary' + (danger ? ' danger' : ''));
  button.type = 'button';
  button.addEventListener('click', async () => {
    button.disabled = true;
    try { await handler(); }
    catch (error) { if (!goToLogin(error)) feedback(error.message, true); }
    finally { button.disabled = false; }
  });
  return button;
}

async function change(row, operation) {
  const del = operation === 'delete';
  const title = del ? 'Excluir link' : operation === 'pause' ? 'Pausar distribuição' : 'Retomar distribuição';
  if (!await confirmPublish({ title: title + '?', action: title, preview: row.title,
    message: del ? 'O link sai do catálogo em definitivo. O histórico, o hash e a compilação no GitHub permanecem.' :
      operation === 'pause' ? 'A oferta deixa de aparecer nas próximas consultas.' : 'A oferta volta para o público selecionado.' })) return;
  await api('/api/admin/releases/' + row.revision + '/' + operation, jsonPost({}));
  await loadReleases();
  feedback(del ? 'Link excluído.' : operation === 'pause' ? 'Distribuição pausada.' : 'Distribuição retomada.');
}

function syncSource() {
  const hosted = Boolean(source.value);
  $('#external').hidden = hosted;
  $('#external').querySelectorAll('input').forEach(input => { input.disabled = hosted; });
}
source.addEventListener('change', syncSource);

function buildRow(file) {
  const row = el('article', '', 'update-row');
  const info = el('div');
  info.append(el('h3', file.name + ' · código ' + file.code),
    el('p', (file.live ? 'Em distribuição' : 'Privado') + ' · ' +
      (file.size / 1048576).toFixed(1) + ' MB · ' + formatTime(file.ready * 1000), 'muted'), hashes(file.hash));
  const actions = el('div', '', 'row-actions');
  const download = el('a', 'Baixar APK', 'button secondary');
  download.href = '/api/admin/download/' + file.code + '/' + file.hash;
  download.download = 'fcc-' + file.code + '.apk';
  actions.append(download, action('Distribuir', () => {
    source.value = String(file.code);
    syncSource();
    location.hash = 'nova';
  }));
  row.append(info, actions);
  return row;
}

async function loadBuilds() {
  if (fetchingBuilds || state.busy) return;
  fetchingBuilds = true;
  $('#sync-builds').disabled = true;
  try {
    const data = await api('/api/admin/builds');
    $('#connection').textContent = data.error || (data.connected ? 'GitHub configurado' : 'GitHub App pendente');
    $('#generate').disabled = !data.connected || generating;
    if (!data.connected) $('#build-status').textContent = 'Configure a instalação do GitHub App no Worker para liberar a compilação.';
    if (state.busy) return;
    const selected = source.value;
    const options = data.files.map(f => new Option(f.name + ' · código ' + f.code, String(f.code)));
    source.replaceChildren(new Option('Link externo', ''), ...options);
    if (data.files.some(f => String(f.code) === selected)) source.value = selected;
    syncSource();
    const labels = { queued: 'Na fila', waiting: 'Aguardando aprovação', pending: 'Pendente', in_progress: 'Compilando',
      cancelled: 'Cancelada', success: 'Concluída', failure: 'Falhou', timed_out: 'Tempo esgotado', skipped: 'Ignorada' };
    const rows = data.jobs.filter(j => !data.files.some(f => f.code === j.code)).map(job => {
      const line = el('article', '', 'update-row');
      line.append(el('h3', job.name + ' · código ' + job.code), el('span', labels[job.status] || 'Aguardando confirmação', 'badge neutral'));
      return line;
    });
    rows.push(...data.files.map(buildRow));
    $('#builds').replaceChildren(...(rows.length ? rows : [el('p', 'Nenhuma compilação por aqui ainda.', 'muted')]));
  } catch (error) {
    if (!goToLogin(error)) $('#build-status').textContent = error.message;
  } finally {
    fetchingBuilds = false;
    $('#sync-builds').disabled = false;
  }
}

$('#build-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (generating || !state.authorized) return;
  const data = new FormData(event.target);
  generating = true;
  $('#generate').disabled = true;
  $('#build-status').textContent = 'Solicitando compilação…';
  try {
    const result = await api('/api/admin/builds', jsonPost({versionName: data.get('versionName').trim(), versionCode: Number(data.get('versionCode'))}));
    $('#build-status').textContent = 'Compilação solicitada' + (result.run ? ' · execução ' + result.run : '') + '. O APK ficará privado.';
    event.target.reset();
  } catch (error) {
    if (!goToLogin(error)) $('#build-status').textContent = error.message;
  } finally {
    generating = false;
    $('#generate').disabled = false;
    await loadBuilds();
  }
});
$('#sync-builds').addEventListener('click', loadBuilds);

async function presence() {
  const seq = ++sequence;
  try {
    const data = await api('/api/admin/devices?page=' + devicePage + '&online=' + Number(onlyOnline));
    if (seq !== sequence) return;
    const count = onlyOnline ? data.online : data.total;
    const pages = Math.max(1, Math.ceil(count / 5));
    if (devicePage > pages) { devicePage = pages; return presence(); }
    $('#online-count').textContent = data.online;
    $('#total-count').textContent = data.total;
    $('#checked-at').textContent = 'Atualizado às ' + new Date().toLocaleTimeString('pt-BR');
    $('#versions').replaceChildren(...data.versions.map(v => {
      const item = el('div', '', 'usage');
      const meta = el('div', '', 'usage-title');
      meta.append(el('strong', 'Código ' + v.code + ' · ' + v.hash.slice(0, 8)),
        el('span', v.online + ' online · ' + v.total + ' no total'));
      const bar = el('progress');
      bar.max = data.total;
      bar.value = v.total;
      bar.setAttribute('aria-label', 'Dispositivos com o código ' + v.code);
      item.append(meta, bar, el('small', 'Última atividade em ' + formatTime(v.last)));
      return item;
    }));
    if (!data.total) $('#versions').append(el('p', 'Ainda não há dispositivos verificados.', 'muted'));
    $('#device-count').textContent = count + (count === 1 ? ' dispositivo' : ' dispositivos');
    $('#page').textContent = devicePage + ' de ' + pages;
    $('#prev').disabled = devicePage === 1;
    $('#next').disabled = devicePage === pages;
    const expanded = new Set([...$('#device-list').querySelectorAll('details[open]')].map(box => box.dataset.id));
    $('#device-list').replaceChildren(...data.devices.map(device => {
      const item = el('article', '', 'update-row');
      const line = el('div', '', 'usage-title');
      line.append(el('strong', 'ID ' + device.id.slice(0, 12)),
        el('span', device.online ? 'Online' : 'Offline', device.online ? 'badge good' : 'badge neutral'));
      const box = hashes(device.hash, device.id);
      box.dataset.id = device.id;
      box.open = expanded.has(device.id);
      item.append(line, el('time', 'Código ' + device.code + ' · ' + formatTime(device.seen)), box);
      return item;
    }));
    if (!count) $('#device-list').append(el('p', onlyOnline ? 'Nenhum dispositivo online.' : 'Nenhuma instalação verificada.', 'muted'));
  } catch (error) {
    if (seq === sequence && !goToLogin(error)) {
      $('#checked-at').textContent = 'Atividade indisponível';
      $('#device-count').textContent = error.message;
      $('#online-count').textContent = '—';
      $('#device-list').replaceChildren();
    }
  }
}

function filterDevices(online) {
  devicePage = 1;
  onlyOnline = online;
  $('#show-all').setAttribute('aria-pressed', String(!online));
  $('#show-online').setAttribute('aria-pressed', String(online));
  presence();
}
$('#open-online').onclick = $('#show-online').onclick = () => filterDevices(true);
$('#show-all').onclick = () => filterDevices(false);
$('#prev').onclick = () => { devicePage--; presence(); };
$('#next').onclick = () => { devicePage++; presence(); };
let siteData, checkingSite = false, requestingSite = false;
function siteRevision(id, commit) {
  const out = $(id);
  if (!/^[a-f0-9]{40}$/.test(commit ?? '')) { out.textContent = 'Não disponível'; return; }
  const link = el('a', commit.slice(0, 8), 'quiet-link');
  link.href = 'https://github.com/Jonathha/fcc-releases/commit/' + commit;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  out.replaceChildren(link);
}
function renderSite(data) {
  siteRevision('#site-current', data.deployed);
  siteRevision('#site-latest', data.latest);
  const badge = $('#site-badge');
  const status = $('#site-status');
  const deploy = $('#site-deploy');
  const equal = data.latest && data.latest === data.deployed;
  const waiting = data.deploy?.state === 'waiting';
  badge.textContent = !data.configured ? 'Gatilho pendente' : waiting ? 'Deploy em andamento' :
    !data.latest ? 'GitHub indisponível' : equal ? 'Em dia' : 'Nova revisão disponível';
  badge.className = 'badge ' + (data.configured && equal && !waiting ? 'good' : 'neutral');
  $('#site-d1').textContent = data.applied === undefined ? 'Não verificado' : data.applied +
    (data.applied === 1 ? ' migração do site aplicada' : ' migrações do site aplicadas');
  deploy.textContent = equal ? 'Reimplantar site' : data.latest ? 'Implantar site' : 'Implantar a main';
  deploy.disabled = checkingSite || requestingSite || !data.configured || waiting;
  if (!data.configured) status.textContent = 'O Worker precisa de um Deploy Hook da main.';
  else if (waiting) status.textContent = 'Aguarde a Cloudflare terminar. Esta aba confere o resultado automaticamente.';
  else if (data.deploy?.state === 'deployed') status.textContent = !data.deploy.target || data.deployed === data.deploy.target
    ? 'Implantação confirmada. Migrações do D1 conferidas.'
    : 'A Cloudflare implantou outra revisão. Confira o commit em produção.';
  else if (data.deploy?.state === 'superseded') status.textContent = 'O último pedido foi confirmado. Há uma implantação mais recente em produção.';
  else if (data.deploy?.state === 'failed') status.textContent = 'O último pedido foi recusado pela Cloudflare.';
  else if (data.deploy?.state === 'not_confirmed') status.textContent = 'Deploy não confirmado. Confira o histórico na Cloudflare antes de repetir.';
  else status.textContent = data.latest ? '' : 'A comparação está indisponível. A Cloudflare ainda pode implantar a main.';
}
async function loadSite(fresh = false) {
  if (!state.authorized || checkingSite || requestingSite) return;
  checkingSite = true;
  $('#site-check').disabled = $('#site-deploy').disabled = true;
  try {
    siteData = await api('/api/admin/site-update' + (fresh ? '?refresh=1' : ''));
    checkingSite = false;
    renderSite(siteData);
  } catch (error) {
    siteData = null;
    if (!goToLogin(error)) {
      $('#site-badge').textContent = 'Consulta indisponível';
      $('#site-badge').className = 'badge neutral';
      $('#site-status').textContent = error.message;
    }
  } finally {
    checkingSite = false;
    $('#site-check').disabled = false;
  }
}
$('#site-check').addEventListener('click', () => loadSite(true));
$('#site-deploy').addEventListener('click', async () => {
  if (!siteData?.configured || $('#site-deploy').disabled || requestingSite) return;
  requestingSite = true;
  $('#site-check').disabled = $('#site-deploy').disabled = true;
  $('#site-status').textContent = 'Solicitando à Cloudflare…';
  try {
    await api('/api/admin/site-update', jsonPost({commit:siteData.latest}));
    requestingSite = false;
    await loadSite();
  } catch (error) {
    if (!goToLogin(error)) {
      requestingSite = false;
      await loadSite();
      $('#site-status').textContent = error.message;
    }
  } finally {
    requestingSite = false;
    $('#site-check').disabled = false;
  }
});
function refresh(initial = false) {
  if (!state.authorized || document.hidden) return;
  if (!$('#dispositivos').hidden || !$('#visao-geral').hidden) presence();
  if (!$('#compilacoes').hidden || (initial && !$('#nova').hidden)) loadBuilds();
  if (!$('#site').hidden && (initial || siteData?.deploy?.state === 'waiting')) loadSite();
}
setInterval(() => refresh(), 20000);
document.addEventListener('visibilitychange', () => refresh(true));

async function start() {
  try {
    const session = await api('/api/admin/session');
    state.authorized = true;
    updateSubmit();
    $('#session').textContent = session.email;
    $('#session').className = 'badge good';
    $('#signout').disabled = false;
    route();
    await loadReleases();
  } catch (error) {
    if (!goToLogin(error)) feedback(error.message, true);
  }
}

start();
