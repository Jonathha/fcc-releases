import { api, el, stamp, updateBadge } from '/common.js';
import {
  buildReportCardModel,
  computeVirtualWindow,
  formatReportCount,
  splitLogLines,
} from '/reports-view.js';

const $ = selector => document.querySelector(selector);
const form = $('#draft-form');
const dialog = $('#confirm-dialog');
const notice = $('#dashboard-notice');
const submit = $('#save-draft');
const delivery = $('#delivery');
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

const menu = $('#toggle-nav');
function setMenu(open) {
  menu.setAttribute('aria-expanded', String(open));
  $('.side').classList.toggle('expanded', open);
}
menu.addEventListener('click', () => setMenu(menu.getAttribute('aria-expanded') !== 'true'));
$('#nav').addEventListener('click', event => {
  if (event.target.closest('a') && menu.offsetWidth) {
    setMenu(false);
    menu.focus();
  }
});
$('.side').addEventListener('keydown', event => {
  if (event.key === 'Escape' && menu.offsetWidth) {
    setMenu(false);
    menu.focus();
  }
});

function route(moveFocus = true) {
  setMenu(false);
  const id = location.hash.slice(1) || 'visao-geral';
  const target = pages.find(page => page.id === id) || pages[0];
  pages.forEach(page => { page.hidden = page !== target; });
  const navId = target.id === 'nova' ? 'atualizacoes' : target.id;
  nav.forEach(link => {
    if (link.dataset.page === navId) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  if (target.id !== 'visao-geral' && selectingRecent) endRecentSelection(false);
  if (moveFocus) target.querySelector('h1')?.focus({ preventScroll: true });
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
  );
  if (row.versionCode != null) meta.append(el('span', `Versão ${row.versionName} · código ${row.versionCode}`, 'muted'));
  const date = stamp(row.createdAt);
  if (date) meta.append(el('span', date, 'muted'));
  details.append(meta, el('h3', row.title));
  if (row.notes) details.append(el('p', row.notes, 'muted'));
  if (recent) {
    const status = meta.firstElementChild;
    meta.replaceChildren(el('span', row.versionCode == null ? 'Revisão ' + row.revision : 'Código ' + row.versionCode), el('span', date || ''));
    const heading = el('div', '', 'release-heading');
    heading.append(details.querySelector('h3'), status);
    details.prepend(heading);
  }
  entry.append(details);
  if (row.hash) (recent ? meta : details).append(hashes(row.hash));
  if (row.scope && !row.sources?.length) details.append(el('small', 'Público restrito'));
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
  if (row.managed && !row.deleted && (!row.removedAt || row.versionCode != null)) {
    const actions = el('div', '', 'row-actions');
    actions.append(action(row.removedAt ? 'Retomar' : 'Pausar', () => change(row, row.removedAt ? 'resume' : 'pause'), false, row.removedAt ? 'resume' : 'pause'),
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
  $('#live-count').textContent = countLabel(totals.live);
  $('#inactive-count').textContent = countLabel(totals.removed);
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

let releaseSeq = 0;
async function loadReleases(append = false) {
  const before = append ? state.nextBefore : null;
  if (append && !before) return;
  const seq = ++releaseSeq;
  $('#more-releases').disabled = true;
  $('#more-releases').textContent = 'Consultando…';
  try {
    const data = await api('/api/admin/releases' + (before ? `?before=${before}` : ''));
    if (seq !== releaseSeq) return;
    if (!Array.isArray(data.releases)) throw new Error('Histórico indisponível.');
    state.rows = [...new Map([...(append ? state.rows : []), ...data.releases].map(row => [row.revision, row])).values()]
      .sort((a, b) => b.revision - a.revision);
    state.totals = data.totals;
    state.nextBefore = data.nextBefore ?? null;
    renderRows();
  } catch (error) {
    if (seq === releaseSeq && !goToLogin(error)) feedback(error.message, true);
  } finally {
    if (seq === releaseSeq) {
      const more = $('#more-releases');
      more.hidden = !state.nextBefore;
      more.disabled = false;
      more.textContent = 'Carregar atualizações anteriores';
    }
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
  submit.disabled = !state.authorized || state.busy || !source.value;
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
  if (!source.value) return draftError("Selecione uma OB liberada.");
  const requestData = {
    kind: 'apk', title, notes, scope: Number(data.get('scope')),
    delivery: delivery.value, versionCode: Number(source.value),
    ...(delivery.value === 'manual' ? { url: apkUrl.value.trim(), versionName: source.selectedOptions[0].dataset.name } : {}),
  };

  state.busy = true;
  source.disabled = true;
  delivery.disabled = true;
  apkUrl.readOnly = true;
  updateSubmit();
  submit.textContent = 'Publicando…';
  let refreshOptions = false;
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
    refreshOptions = error.status === 409;
    if (!goToLogin(error)) draftError(error.message);
  } finally {
    state.busy = false;
    source.disabled = delivery.disabled = false;
    syncSource();
    apkUrl.readOnly = false;
    submit.textContent = 'Publicar';
    updateSubmit();
    if (refreshOptions) await loadBuilds();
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

const icons = {
  trash: 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7',
  ban: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M6 6l12 12',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  release: 'M7 10V7a5 5 0 0 1 10 0M5 10h14v11H5zM12 14v3',
  settings: 'M3 7h5m4 0h9M3 17h10m4 0h4M8 4h4v6H8zM13 14h4v6h-4z',
  pause: 'M8 5v14M16 5v14',
  resume: 'M6 4l13 8-13 8z',
  upload: 'M12 16V3M6 9l6-6 6 6M3 14v6h18v-6'
};

function addIcon(button, name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  path.setAttribute('d', icons[name]);
  svg.append(path);
  button.prepend(svg);
  return button;
}

function action(label, handler, danger = false, icon = danger ? 'trash' : null) {
  const button = el('button', label, 'button secondary' + (danger ? ' danger' : ''));
  button.type = 'button';
  if (icon) addIcon(button, icon);
  button.addEventListener('click', async () => {
    button.disabled = true;
    try { await handler(); }
    catch (error) { if (!goToLogin(error)) {
      if(inspector.open) $('#inspect-message').textContent=error.message;
      else feedback(error.message,true);
    } }
    finally { button.disabled = false; }
  });
  return button;
}

async function change(row, operation) {
  const del = operation === 'delete';
  const title = del ? 'Excluir link' : operation === 'pause' ? 'Pausar distribuição' : 'Retomar distribuição';
  if (!await confirmPublish({ title: title + '?', action: title, preview: row.title, destructive: del,
    message: del ? 'O link sai do catálogo em definitivo. O histórico, o hash e o arquivo no R2 permanecem.' :
      operation === 'pause' ? 'A oferta deixa de aparecer nas próximas consultas.' : 'A oferta volta para o público selecionado.' })) return;
  await api('/api/admin/releases/' + row.revision + '/' + operation, jsonPost({}));
  await loadReleases();
  feedback(del ? 'Link excluído.' : operation === 'pause' ? 'Distribuição pausada.' : 'Distribuição retomada.');
}

function syncSource(reset = false) {
  const selected = source.selectedOptions[0];
  const hosted = selected?.dataset.hosted === 'true';
  delivery.options[0].disabled = !hosted;
  if (reset || !hosted) delivery.value = hosted ? 'hosted' : 'manual';
  $('#delivery-label').hidden = !source.value;
  apkUrl.disabled = $('#external').hidden = !source.value || delivery.value !== 'manual';
  if (reset) apkUrl.value = '';
  updateSubmit();
}
source.addEventListener('change', () => syncSource(true));
delivery.addEventListener('change', () => syncSource());

function distributionAction(code, url) {
  if (![...source.options].some(option => option.value === String(code))) {
    return action('Ver OB', () => { location.hash = 'obs'; });
  }
  return action('Distribuir', () => {
    source.value = String(code);
    syncSource(true);
    if (url) {
      delivery.value = 'manual';
      apkUrl.value = url;
      syncSource();
    }
    location.hash = 'nova';
  }, false, 'upload');
}

const deletingFiles = new Set();
function removeButton(file) {
  const retry = file.storage === 'deleting';
  const label = retry ? 'Concluir exclusão' : 'Apagar do R2';
  return action(label, async () => {
    if (deletingFiles.has(file.hash)) return;
    const ok = await confirmPublish({
      title: retry ? 'Concluir exclusão do APK?' : 'Apagar APK do R2?',
      message: 'Esta ação é permanente. Os downloads pelo R2 serão interrompidos, inclusive em publicações pausadas. A OB, os dados de integridade e os links externos serão mantidos.',
      preview: (file.ob || file.name) + ' · código ' + file.code + ' · SHA-256 ' + file.hash,
      action: label, destructive: true
    });
    if (!ok) return;
    deletingFiles.add(file.hash);
    feedback('Removendo o APK e verificando o R2…');
    try {
      const result = await api('/api/admin/r2/delete', jsonPost({code:file.code,hash:file.hash}));
      if (!result.deleted) throw new Error('Exclusão não confirmada. Consulte OB das Versões.');
      feedback('APK ' + file.code + ' apagado do R2. A OB foi preservada.');
    } finally {
      deletingFiles.delete(file.hash);
      await Promise.all([loadBuilds(), loadReleases(), ...($('#obs').hidden ? [] : [loadObs()])]);
    }
  }, true);
}

function buildRow(file) {
  const row = el('article', '', 'update-row');
  const info = el('div');
  const label = file.ob && file.ob !== file.name ? file.ob + ' · versão ' + file.name : file.name;
  info.append(el('h3', label + ' · código ' + file.code),
    el('p', (file.live ? 'Em distribuição' : 'Privado') + ' · ' + states[file.state] + ' · ' +
      (file.size / 1048576).toFixed(1) + ' MB · ' + formatTime(file.ready * 1000), 'muted'), hashes(file.hash));
  const actions = el('div', '', 'row-actions');
  const download = el('a', 'Baixar APK', 'button secondary');
  download.href = '/api/admin/download/' + file.code + '/' + file.hash;
  download.download = 'fcc-' + file.code + '.apk';
  actions.append(addIcon(download, 'download'), distributionAction(file.code), removeButton(file));
  row.append(info, actions);
  return row;
}

const buildDialog = $('#build-dialog');
const buildForm = $('#build-form');
let nextBuildCode = 0, buildConnected = false;
function syncBuildForm() {
  const manual = $('#build-mode').value === 'manual';
  $('#build-auto').hidden = manual;
  $('#build-manual').hidden = !manual;
  $('#build-mode').disabled = buildForm.elements.ob.disabled = generating;
  buildForm.elements.versionName.disabled = buildForm.elements.versionCode.disabled = !manual || generating;
  buildForm.elements.versionCode.min = String(nextBuildCode || 2);
  buildForm.elements.versionCode.placeholder = nextBuildCode ? String(nextBuildCode) : '';
  $('#build-auto').textContent = nextBuildCode ? 'Versão visível e código Android: ' + nextBuildCode + '.' : 'Consultando o próximo código…';
  $('#build-code-help').textContent = nextBuildCode ? 'Código mínimo: ' + nextBuildCode + '.' : '';
  $('#generate').disabled = !buildConnected || !nextBuildCode || generating;
  $('#build-submit').disabled = $('#generate').disabled;
  $('#build-cancel').disabled = generating;
}
function buildFormStatus(message) {
  $('#build-form-status').textContent = message;
  $('#build-form-status').hidden = !message;
}
let watching=false, buildSeq=0;
async function loadBuilds(sync=false) {
  if (fetchingBuilds || state.busy) return;
  const seq=++buildSeq;
  fetchingBuilds = true;
  $('#sync-builds').disabled = true;
  try {
    const data = await api('/api/admin/builds'+(sync===true?'?sync=1':''));
    if(seq!==buildSeq)return;
    watching=data.jobs.some(j=>Date.now()/1000-j.created<7200&&!data.files.some(f=>f.code===j.code)&&['queued','requested','in_progress','pending','waiting'].includes(j.status));
    $('#connection').textContent = data.error || (data.connected ? 'GitHub configurado' : 'GitHub App pendente');
    buildConnected = data.connected;
    nextBuildCode = Number.isSafeInteger(data.nextVersionCode) && data.nextVersionCode >= 2 &&
      data.nextVersionCode <= 999999999 ? data.nextVersionCode : 0;
    syncBuildForm();
    if (!data.connected) $('#build-status').textContent = 'Configure a instalação do GitHub App no Worker para liberar a compilação.';
    if (state.busy) return;
    if(!data.error && data.connected && !watching && $('#build-status').textContent.startsWith('Compilação solicitada'))
      $('#build-status').textContent='Confira o resultado na fila abaixo.';
    const selected = source.value;
    const hosted = new Set(data.files.map(file => file.code));
    const options = data.eligible.map(build => {
      const label = build.ob === build.name ? build.name : build.ob + ' · versão ' + build.name;
      const option = new Option(label + ' · código ' + build.code, String(build.code));
      option.dataset.name = build.name;
      option.dataset.hash = build.hash;
      option.dataset.hosted = String(hosted.has(build.code));
      return option;
    });
    source.replaceChildren(new Option(options.length ? 'Selecione uma OB' : 'Nenhuma OB liberada para atualização', ''), ...options);
    if (options.some(option => option.value === selected)) source.value = selected;
    syncSource(selected !== source.value);
    const labels = { unknown:'Envio sem confirmação', deleted:'APK apagado do R2', deleting:'Exclusão pendente no R2', ready:'Link validado', link:'Aguardando link', missing:'Execução concluída sem registro do APK', requested:'Solicitada', queued: 'Na fila', waiting: 'Aguardando aprovação', pending: 'Pendente', in_progress: 'Compilando',
      cancelled: 'Cancelada', success: 'Concluída', failure: 'Falhou', timed_out: 'Tempo esgotado', skipped: 'Ignorada' };
    const rows = data.jobs.filter(j => !data.files.some(f => f.code === j.code)).map(job => {
      const line = el('article', '', 'update-row');
      const label = job.ob && job.ob !== job.name ? job.ob + ' · versão ' + job.name : job.name;
      line.append(el('h3', label + ' · código ' + job.code), el('span', labels[job.status] || 'Aguardando confirmação', 'badge neutral'));
      if(job.run){
        const run=el('a','Ver execução','quiet-link');
        run.href='https://github.com/Jonathha/free-claude-code/actions/runs/'+job.run;
        run.target='_blank';run.rel='noopener';
        line.append(run);
      }
      if(job.status==='link')line.append(action('Validar link',()=>linkDialog(job)));
      if(job.status==='ready' && job.method==='external')line.append(distributionAction(job.code,job.location));
      return line;
    });
    rows.push(...data.files.map(buildRow));
    $('#builds').replaceChildren(...(rows.length ? rows : [el('p', 'Nenhuma compilação por aqui ainda.', 'muted')]));
  } catch (error) {
    if (seq===buildSeq && !goToLogin(error)) {
      $('#build-status').textContent = error.message;
      if (!$('#nova').hidden) draftError(error.message);
    }
  } finally {
    if(seq===buildSeq){
      fetchingBuilds = false;
      $('#sync-builds').disabled = false;
    }
  }
}

$('#generate').addEventListener('click', () => {
  if ($('#generate').disabled || buildDialog.open) return;
  buildForm.reset();
  buildFormStatus('');
  syncBuildForm();
  buildDialog.showModal();
});
$('#build-mode').addEventListener('change', syncBuildForm);
$('#build-cancel').addEventListener('click', () => { if (!generating) buildDialog.close(); });
buildDialog.addEventListener('cancel', event => { if (generating) event.preventDefault(); });
buildForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (generating || !state.authorized || !buildDialog.open || $('#build-submit').disabled) return;
  const data = new FormData(buildForm);
  const body = {versionMode:data.get('versionMode'),method:'r2'};
  const ob = data.get('ob').trim();
  if (ob) body.ob = ob;
  if (body.versionMode === 'manual') {
    body.versionName = data.get('versionName').trim();
    body.versionCode = Number(data.get('versionCode'));
  }
  generating = true;
  syncBuildForm();
  buildFormStatus('Solicitando compilação…');
  try {
    const result = await api('/api/admin/builds', jsonPost(body));
    $('#build-status').textContent = 'Compilação solicitada · código ' + result.code +
      (result.run ? ' · execução ' + result.run : '') + '. O APK ficará privado.';
    buildDialog.close();
  } catch (error) {
    if (!goToLogin(error)) buildFormStatus(error.message);
  } finally {
    await loadBuilds();
    generating = false;
    syncBuildForm();
  }
});
$('#sync-builds').addEventListener('click', () => loadBuilds(true));

const countLabel = value => Number(value ?? 0).toLocaleString('pt-BR');
const portion = new Intl.NumberFormat('pt-BR', { style: 'percent', maximumFractionDigits: 1 });

function distribution(versions) {
  const total = versions.reduce((sum, version) => sum + version.total, 0);
  if (!total) return el('p', 'Ainda não há dispositivos verificados.', 'muted');
  const online = versions.every(version => version.online != null);
  const root = el('div', '', 'population');
  const chart = el('div', '', 'ring');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 120 120');
  svg.setAttribute('aria-hidden', 'true');
  const center = el('div');
  center.append(el('strong', countLabel(total)), el('span', total === 1 ? 'dispositivo' : 'dispositivos'));
  chart.append(svg, center);

  const table = el('table', '', 'ob-share');
  const header = table.createTHead().insertRow();
  for (const name of ['Versão', ...(online ? ['Online'] : []), 'Total', 'Participação']) {
    const th = el('th', name);
    th.scope = 'col';
    header.append(th);
  }
  const body = table.createTBody();
  let offset = 0;
  const rows = [...versions].sort((a,b) => b.total - a.total);
  for (const [index, v] of rows.entries()) {
    const share = v.total / total;
    const color = 'slice-' + (index % 7);
    const arc = document.createElementNS(svg.namespaceURI, 'circle');
    const gap = rows.length === 1 ? 0 : Math.min(0.65, share * 10);
    const length = share * 100 - gap;
    for (const [key, value] of Object.entries({
      cx:60, cy:60, r:53, pathLength:100, class:color,
      'stroke-dasharray':length+' '+(100-length), 'stroke-dashoffset':-offset
    })) arc.setAttribute(key, value);
    svg.append(arc);
    offset += share * 100;
    const row = body.insertRow();
    row.className = 'usage ' + color;
    const version = el('th');
    version.scope = 'row';
    const identity = el('div');
    identity.append(el('strong', v.name || 'APK ' + v.code), el('small', 'Código ' + v.code + (v.name ? '' : ' · ' + v.hash.slice(0,8))));
    version.append(identity);
    row.append(version);
    if (online) {
      const active = row.insertCell();
      active.append(el('span', countLabel(v.online), v.online ? 'online' : ''));
      active.title = 'Última atividade em ' + formatTime(v.last);
    }
    row.insertCell().textContent = countLabel(v.total);
    const percent = share < 0.001 ? '< 0,1%' : portion.format(share);
    row.insertCell().append(el('span', percent, 'proportion'));
  }
  const list = el('div', '', 'share-list');
  list.append(table);
  root.append(chart, list);
  return root;
}

async function presence() {
  const seq = ++sequence;
  $('#prev').disabled = $('#next').disabled = true;
  try {
    const data = await api('/api/admin/devices?page=' + devicePage + '&online=' + Number(onlyOnline)+'&filter='+$('#usage-filter').value+'&ob='+$('#usage-ob').value);
    if (seq !== sequence) return;
    const count = data.count;
    const selector=$('#usage-ob'),selected=selector.value;
    if(selected && !data.versions.some(v=>v.hash===selected)){
      selector.value='';
      devicePage=1;
      return presence();
    }
    if(!selector.matches(':focus')){
      selector.replaceChildren(new Option('Todas as OBs',''),...data.versions.map(v=>new Option((v.name||'APK')+' · '+v.code,v.hash)));
      selector.value=selected;
    }
    const pages = Math.max(1, Math.ceil(count / 5));
    if (devicePage > pages) { devicePage = pages; return presence(); }
    $('#online-count').textContent = countLabel(data.online);
    $('#total-count').textContent = countLabel(data.total);
    $('#checked-at').textContent = 'Atualizado às ' + new Date().toLocaleTimeString('pt-BR');
    $('#checked-at').classList.add('current');
    $('#versions').replaceChildren(distribution(data.versions));
    $('#device-count').textContent = count + (count === 1 ? ' dispositivo' : ' dispositivos');
    $('#page').textContent = devicePage + ' de ' + pages;
    $('#prev').disabled = devicePage === 1;
    $('#next').disabled = devicePage === pages;
    $('#device-list').replaceChildren(...data.devices.map(deviceRow));
    if (!count) $('#device-list').append(el('p', onlyOnline ? 'Nenhum dispositivo online.' : 'Nenhuma instalação verificada.', 'muted'));
  } catch (error) {
    if (seq === sequence && !goToLogin(error)) {
      $('#page').textContent = '—';
      $('#checked-at').textContent = 'Atividade indisponível';
      $('#checked-at').classList.remove('current');
      $('#versions').textContent = 'Não foi possível consultar as versões.';
      $('#total-count').textContent = '—';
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
$('#prev').onclick = () => { devicePage = Math.max(1, devicePage - 1); presence(); };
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
  const badge = $('#site-badge');
  const status = $('#site-status');
  const deploy = $('#site-deploy');
  const waiting = data.deploy?.state === 'waiting';
  badge.textContent = !data.configured ? 'Gatilho pendente' : waiting ? 'Deploy em andamento' : 'Pronto para implantar';
  badge.className = 'badge ' + (data.configured && !waiting ? 'good' : 'neutral');
  $('#site-d1').textContent = data.applied === undefined ? 'Não verificado' : data.applied +
    (data.applied === 1 ? ' migração do site aplicada' : ' migrações do site aplicadas');
  deploy.disabled = checkingSite || requestingSite || !data.configured || waiting;
  if (!data.configured) status.textContent = 'O Worker precisa de um Deploy Hook da main.';
  else if (waiting) status.textContent = 'Aguarde a Cloudflare terminar. Esta aba confere o resultado automaticamente.';
  else if (data.deploy?.state === 'deployed') status.textContent = !data.deploy.target || data.deployed === data.deploy.target
    ? 'Implantação confirmada. Migrações do D1 conferidas.'
    : 'A Cloudflare implantou outra revisão. Confira o commit em produção.';
  else if (data.deploy?.state === 'superseded') status.textContent = 'O último pedido foi confirmado. Há uma implantação mais recente em produção.';
  else if (data.deploy?.state === 'failed') status.textContent = 'O último pedido foi recusado pela Cloudflare.';
  else if (data.deploy?.state === 'not_confirmed') status.textContent = 'Deploy não confirmado. Confira o histórico na Cloudflare antes de repetir.';
  else status.textContent = '';
}
async function loadSite() {
  if (!state.authorized || checkingSite || requestingSite) return;
  checkingSite = true;
  $('#site-check').disabled = $('#site-deploy').disabled = true;
  try {
    siteData = await api('/api/admin/site-update');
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
$('#site-check').addEventListener('click', () => loadSite());
$('#site-deploy').addEventListener('click', async () => {
  if (!siteData?.configured || $('#site-deploy').disabled || requestingSite) return;
  requestingSite = true;
  $('#site-check').disabled = $('#site-deploy').disabled = true;
  $('#site-status').textContent = 'Solicitando à Cloudflare…';
  try {
    await api('/api/admin/site-update', jsonPost({}));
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
  if (!inspector.open && (!$('#dispositivos').hidden || !$('#visao-geral').hidden)) presence();
  if(!$('#obs').hidden && !dialog.open && !inspector.open && (initial || !$('#ob-list details[open]'))) loadObs(!initial);
  if(initial && !$('#metricas').hidden) loadMetrics();
  if ((!$('#compilacoes').hidden && (initial || watching)) || (initial && !$('#nova').hidden)) loadBuilds();
  if (!$('#site').hidden && (initial || siteData?.deploy?.state === 'waiting')) loadSite();
  if (!$('#relatorios').hidden && !reportLogsDialog.open && (initial || (!reportState.q && !reportState.loading && reportState.rows.length <= 20))) {
    loadReports(false, !initial);
  }
}
setInterval(() => refresh(), 20000);
document.addEventListener('visibilitychange', () => refresh(true));

async function start() {
  try {
    const session = await api('/api/admin/session');
    state.authorized = true;
    updateSubmit();
    $('#session').textContent = session.email;

    $('#signout').disabled = false;
    route(false);
    await loadReleases();
  } catch (error) {
    if (!goToLogin(error)) feedback(error.message, true);
  }
}

const inspector=$('#inspector');
$('#dismiss').onclick=()=>inspector.close();
function inspect(title,...nodes){
  delete inspector.dataset.obHash;
  $('#inspect-title').textContent=title;
  $('#inspect-message').textContent='';
  $('#inspect-body').replaceChildren(...nodes);
  if(!inspector.open) inspector.showModal();
}
function linkDialog(job){
  const input=el('input');
  input.type='url';input.placeholder='https://';input.required=true;
  const label=el('label','Link direto de '+job.name);
  label.append(input);
  inspect('Validar arquivo',label,el('p','O arquivo hospedado deve corresponder exatamente ao APK da execução.','hint'),
    action('Verificar SHA-256',async()=>{
      if(!input.reportValidity())return;
      $('#inspect-message').textContent='Verificando arquivo…';
      await api('/api/admin/link',{...jsonPost({code:job.code,url:input.value}),signal:AbortSignal.timeout(100000)});
      inspector.close();await loadBuilds();
    }));
}
const states={pending:'Aguardando liberação',active:'Ativa',retired:'Descontinuada',suspended:'Temporariamente suspensa',blocked:'Bloqueada'};
const effects={
  active:'Permite comunicação normal. A distribuição depende da publicação.',
  retired:'Mantém verificações e atualizações. O APK sai das ofertas.',
  suspended:'Pausa a comunicação normal até a reativação. O uso local continua.',
  blocked:'Nega acesso protegido e retira o APK das ofertas.'
};
const obChanges = typeof BroadcastChannel === 'function' ? new BroadcastChannel('fcc-ob-removed') : null;
if(obChanges) obChanges.onmessage=({data})=>refreshAfterRemoval(data);

async function refreshAfterRemoval({code,hash}){
  // Ignore late responses, but keep drafts for other APKs in open tabs.
  ++buildSeq;
  fetchingBuilds=false;
  $('#sync-builds').disabled=false;
  if(inspector.dataset.obHash===hash) inspector.close();
  const removed=[...source.options].find(option=>option.value===String(code) && option.dataset.hash===hash);
  const reset=removed?.selected;
  removed?.remove();
  if(reset) syncSource(true);
  const filter=$('#usage-ob');
  if(filter.value===hash) devicePage=1;
  [...filter.options].find(option=>option.value===hash)?.remove();
  $('#builds').replaceChildren();
  $('#numbers').replaceChildren();
  ++metricSeq;
  const tasks=[loadReleases(),presence(),loadObs()];
  if(!$('#compilacoes').hidden || !$('#nova').hidden) tasks.push(loadBuilds());
  if(!$('#metricas').hidden) tasks.push(loadMetrics());
  await Promise.all(tasks);
}

function deleteObButton(ob){
  return action('Apagar OB',async()=>{
    if(!await confirmPublish({
      title:'Apagar esta OB?',
      message:'A OB sai de todas as abas e não poderá ser publicada novamente. O APK, as instalações e as ofertas existentes serão preservados.',
      preview:ob.ob+' · código '+ob.code,
      action:'Apagar OB',destructive:true
    }))return;
    const result=await api('/api/admin/obs',{...jsonPost({code:ob.code,hash:ob.hash}),method:'DELETE'});
    if(!result.deleted)throw new Error('Exclusão da OB não confirmada.');
    obChanges?.postMessage({code:ob.code,hash:ob.hash});
    await refreshAfterRemoval(ob);
    feedback('OB removida de todas as abas. O APK foi preservado.');
  },true);
}

function changeOb(ob){
  const select=el('select'),help=el('p',effects[ob.state],'muted');
  for(const value of Object.keys(effects)) select.add(new Option(states[value],value));
  select.value=ob.state;
  select.onchange=()=>help.textContent=effects[select.value];
  const label=el('label','Estado de '+ob.ob);label.append(select);
  const controls=el('div','','row-actions');
  controls.append(deleteObButton(ob),action('Salvar estado',async()=>{
    await api('/api/admin/obs',jsonPost({code:ob.code,hash:ob.hash,state:select.value}));
    inspector.close();await loadObs();
  }));
  controls.lastElementChild.className='button primary';
  inspect('Gerenciar OB',label,help,controls);
  inspector.dataset.obHash=ob.hash;
}
async function releaseOb(ob){
  if(!await confirmPublish({
    title:'Liberar esta OB?',
    message:'O servidor aceitará instalações verificadas deste APK. A liberação mantém o arquivo privado e não publica uma atualização.',
    preview:ob.ob+' · código '+ob.code+' · SHA-256 '+ob.hash,
    action:'Liberar OB'
  }))return;
  await api('/api/admin/obs',jsonPost({action:'release',code:ob.code,hash:ob.hash}));
  await loadObs();
  feedback(ob.ob+' liberada. Nenhuma atualização foi publicada.');
}

let obsRequest=0, lastObs='';
async function loadObs(silent=false){
  const request=++obsRequest;
  const list=$('#ob-list');
  if(!silent)list.textContent='Consultando versões…';
  try{
    const rows=await api('/api/admin/obs');
    const snapshot=JSON.stringify(rows);
    if(request!==obsRequest || (silent && (snapshot===lastObs || dialog.open || inspector.open)))return;
    lastObs=snapshot;
    list.replaceChildren(...rows.map(ob=>{
      const item=el('article','','card stack ob-entry');
      const head=el('div','','section-heading compact'),title=el('div');
      title.append(el('p','ANDROID · '+ob.code,'eyebrow'),el('h2',ob.ob));
      head.append(title,el('span',states[ob.state],'badge '+(ob.state==='active'?'good':ob.state==='pending'?'pending':ob.state==='blocked'?'retired':'neutral')));
      const distribution=(ob.storage==='deleted'?'APK apagado do R2':ob.storage==='deleting'?'Exclusão pendente no R2':ob.method==='r2'?'Cloudflare R2':ob.method==='external'?'Link externo':'Registro histórico')+' · '+(ob.live && ob.state==='active'?'Em distribuição':'Sem oferta ativa');
      const info=hashes(ob.hash);
      info.querySelector('summary').textContent='Integridade e versão';
      info.append(el('p','Certificado'),el('code',ob.cert||'Sem prova de compilação registrada'),
        el('p','Versão '+ob.name+(ob.size?' · '+(ob.size/1048576).toFixed(1)+' MB':'')),
        el('p',ob.built?'Compilado em '+formatTime(ob.built*1000):'Data de compilação indisponível'));
      const foot=el('div','','section-heading compact');
      const controls=el('div','','row-actions');
      if(ob.state==='pending'){
        const release=action('Liberar OB',()=>releaseOb(ob),false,'release');
        release.className='button primary';
        controls.append(release,deleteObButton(ob));
      }else controls.append(action('Gerenciar OB',()=>changeOb(ob),false,'settings'));
      if(['stored','deleting'].includes(ob.storage))controls.append(removeButton(ob));
      foot.append(info,controls);
      const installs=ob.total===1?'1 instalação':countLabel(ob.total)+' instalações';
      const publication=ob.released?'Lançamento em '+formatTime(ob.released):'Sem publicação';
      item.append(head,el('p',distribution),el('p',countLabel(ob.active)+' online de '+installs+' · '+publication,'muted'),foot);
      return item;
    }));
    if(!rows.length)list.textContent='Ainda não há APKs registrados.';
  }catch(e){
    if(request===obsRequest && !goToLogin(e) && !silent){lastObs='';list.textContent=e.message;}
  }
}
$('#reload-obs').onclick=()=>loadObs();
function deviceRow(d){
  const info=JSON.parse(d.info||'{}');
  const item=el('article','','device-entry'),actions=el('div','','device-actions');
  const head=el('div','','section-heading compact');
  const status=d.banned?'Banido':d.state!=='active'?states[d.state]:d.expires<Date.now()?'Revalidar':d.online?'Online':'Offline';
  head.append(el('h3',info.model||'ID '+d.id.slice(0,12)),el('span',status,'badge '+(status==='Online'?'good':'neutral')));
  const version=d.obRemoved?'Instalação':(d.name||'APK')+' · código '+d.code;
  const time=formatTime(d.seen)+' · '+(d.hits===1?'1 sinal de atividade':countLabel(d.hits)+' sinais de atividade');
  const details=()=>{
    inspect('Instalação',el('p',version),el('p',time),
      el('p',d.expires>Date.now()?'Atestado válido até '+formatTime(d.expires):'Atestado expirado'),
      d.obRemoved?el('code',d.id):hashes(d.hash,d.id));
    if(d.hash) inspector.dataset.obHash=d.hash;
  };
  const more=()=>inspect('Ações da instalação',el('code',d.id),el('p',d.banned?'O acesso dependerá também da OB e da integridade.':'O bloqueio impede operações protegidas e preserva o uso local.'),
    action('Copiar identificador',()=>navigator.clipboard.writeText(d.id)),
    action(d.banned?'Desbanir dispositivo':'Banir dispositivo',async()=>{
      await api('/api/admin/ban',jsonPost({id:d.id,banned:!d.banned}));inspector.close();await presence();
    },!d.banned,d.banned?null:'ban'));
  actions.append(action('Detalhes',details),action('Logs',()=>logs(d)));
  if(!d.obRemoved)actions.append(action('Ver OB',async()=>{
    const rows=await api('/api/admin/obs');
    const ob=rows.find(r=>r.code===d.code && r.hash===d.hash);
    if(ob)changeOb(ob);
    else inspect('OB indisponível',el('p','O APK não está no catálogo.'),hashes(d.hash));
  }));
  actions.append(action('Mais…',more));
  item.append(head,el('p',version+(info.android?' · Android API '+info.android:'')),el('time',time,'muted'),actions);
  return item;
}
$('#usage-filter').onchange=$('#usage-ob').onchange=()=>filterDevices(onlyOnline);
function logs(device){
  const filters=el('div','','log-filters'),list=el('div','','events');
  const field=(title,input)=>{
    const label=el('label',title);label.append(input);filters.append(label);return input;
  };
  const level=field('Gravidade',el('select'));
  for(const [value,text] of [['','Todas'],['ERROR','Erros'],['WARN','Avisos'],['INFO','Informações']])level.add(new Option(text,value));
  const from=field('De',el('input')),to=field('Até',el('input'));
  from.type=to.type='datetime-local';
  let last,seq=0;
  const more=action('Carregar mais',()=>read(true));
  const note=el('p','','hint');
  async function read(append=false){
    const n=++seq;
    more.hidden=true;
    if(!append){list.replaceChildren();last=null;}
    note.textContent='Carregando…';
    const q=new URLSearchParams({id:device.id,level:level.value});
    if(from.value)q.set('from',Date.parse(from.value));
    if(to.value)q.set('to',Date.parse(to.value)+59999);
    if(last){q.set('seq',last.seq);q.set('at',last.at);}
    try{
      const result=await api('/api/admin/logs?'+q);
      if(seq!==n)return;
      for(const e of result.items){
        const data=JSON.parse(e.data);
        const row=el('div','','event');
        row.append(el('time',new Date(e.at).toLocaleString('pt-BR')),el('strong',e.level),el('span',data.source+' · '+data.context));
        list.append(row);last=e;
      }
      more.hidden=!result.more;
      note.textContent=last?list.children.length+' eventos · hora local':'Sem eventos no intervalo.';
    }catch(e){if(seq===n)note.textContent=e.message;}
  }
  filters.onchange=()=>read();
  inspect('Logs · '+device.id.slice(0,10),filters,note,list,more);
  read();
}
let metricSeq=0;
async function loadMetrics(){
  const n=++metricSeq,root=$('#numbers');
  root.textContent='Agregando atividade…';
  try{
    const data=await api('/api/admin/metrics?days='+$('#period').value);
    if(n!==metricSeq)return;
    const group = (heading, values) => {
      const block = el('section', '', 'stack');
      const stats = el('div', '', 'metrics');
      stats.append(...values.map(([label,value]) => metric(label, countLabel(value))));
      block.append(el('h2', heading), stats);
      return block;
    };
    const period = group('Últimos ' + $('#period').value + ' dias', [
      ['Dispositivos ativos', data.active], ['Downloads R2 enviados', data.downloads], ['Erros registrados', data.errors]
    ]);
    const current = group('Base atual', [
      ['Instalações', data.total], ['Versões antigas', data.old], ['Dispositivos banidos', data.banned]
    ]);
    const versions = el('section', '', 'card stack');
    versions.append(el('h2', 'Instalações por OB'), distribution(data.obs));
    const activity = el('section', '', 'card stack');
    activity.append(el('h2', 'Dispositivos ativos por dia'));
    const peak = Math.max(1, ...data.series.map(row => row.devices));
    for (const day of data.series) {
      const row = el('div', '', 'meter');
      const bar = el('progress');
      bar.max = peak;
      bar.value = day.devices;
      bar.setAttribute('aria-label', day.day);
      row.append(el('span', day.day.split('-').reverse().join('/')), bar, el('strong', countLabel(day.devices)));
      activity.append(row);
    }
    if (!data.series.length) activity.append(el('p', 'Ainda não há atividade registrada no período.', 'muted'));
    root.replaceChildren(period, activity, current, versions);
  }catch(e){if(!goToLogin(e))root.textContent=e.message;}
}
$('#period').onchange=loadMetrics;

const reportLogsDialog = $('#report-logs-dialog');
const reportViewport = $('#report-log-viewport');
const reportTopSpacer = $('#report-log-top-spacer');
const reportLinesRoot = $('#report-log-lines');
const reportBottomSpacer = $('#report-log-bottom-spacer');
const reportState = { rows: [], nextBefore: null, totalCount: 0, q: '', seq: 0, loading: false, snapshot: '' };
const reportViewer = {
  reportId: null,
  detail: null,
  activeType: 'errors',
  text: '',
  lines: [],
  measuredHeights: new Map(),
  seq: 0,
  rafId: 0,
  lastStart: -1,
  lastEnd: -1,
};

function renderReportRow(row) {
  const model = buildReportCardModel(row);
  const entry = el('article', '', 'report-entry');

  const head = el('div', '', 'report-entry-head');
  const titleBox = el('div');
  titleBox.append(
    el('h3', `${model.idLabel} · ${model.deviceName}`),
    el('span', model.receivedLabel || model.brtDay, 'muted'),
  );
  head.append(
    titleBox,
    el('span', model.hasErrors ? 'Com erros' : 'Sem erros', 'badge ' + (model.hasErrors ? 'retired' : 'neutral')),
  );
  entry.append(head);

  const meta = el('div', '', 'report-entry-meta');
  meta.append(
    el('span', model.androidLabel),
    el('span', model.appLabel),
    el('span', `Dia BRT ${model.brtDay}`),
    el('span', `ID ${model.deviceIdShort}…`),
  );
  entry.append(meta);

  if (model.message !== null) {
    entry.append(el('p', model.message, 'report-message'));
  }
  if (model.errorSummary) {
    entry.append(el('p', model.errorSummary, 'report-error-summary'));
  }

  const foot = el('div', '', 'report-entry-foot');
  const details = el('details');
  details.append(el('summary', 'ID do dispositivo'), el('code', model.deviceId));
  const left = el('div', '', 'stack');
  left.append(el('span', model.countsLabel, 'hint'), details);

  const openButton = el('button', 'Abrir logs', 'button secondary');
  openButton.type = 'button';
  openButton.addEventListener('click', () => openReportLogs(row.id));

  foot.append(left, openButton);
  entry.append(foot);
  return entry;
}

async function loadReports(append = false, silent = false) {
  if (!state.authorized) return;
  if (append && (!reportState.nextBefore || reportState.loading)) return;
  const seq = ++reportState.seq;
  reportState.loading = true;
  const more = $('#more-reports');
  const reload = $('#reload-reports');
  more.disabled = true;
  if (!silent) reload.disabled = true;
  if (append) {
    more.textContent = 'Consultando…';
  } else if (!silent) {
    $('#reports-list').replaceChildren(el('p', 'Consultando relatórios…', 'muted'));
  }

  try {
    const params = new URLSearchParams({ limit: '20' });
    if (reportState.q) params.set('q', reportState.q);
    if (append && reportState.nextBefore) params.set('before', reportState.nextBefore);
    const data = await api('/api/admin/reports?' + params.toString());
    if (seq !== reportState.seq) return;
    const rows = Array.isArray(data.reports) ? data.reports : [];
    const snapshot = !append ? JSON.stringify({ rows, totalCount: data.totalCount, nextBefore: data.nextBefore, q: reportState.q }) : '';
    if (silent && !append && snapshot === reportState.snapshot) return;
    if (!append) reportState.snapshot = snapshot;

    const merged = append ? [...reportState.rows, ...rows] : rows;
    reportState.rows = [...new Map(merged.map(item => [item.id, item])).values()];
    reportState.nextBefore = data.nextBefore ?? null;
    reportState.totalCount = Number(data.totalCount ?? reportState.rows.length);

    $('#reports-count').textContent = reportState.totalCount === 1
      ? '1 relatório'
      : `${formatReportCount(reportState.totalCount)} relatórios`;

    const list = $('#reports-list');
    if (reportState.rows.length) {
      list.replaceChildren(...reportState.rows.map(renderReportRow));
    } else {
      list.replaceChildren(el('p', reportState.q ? 'Nenhum relatório encontrado para essa busca.' : 'Nenhum relatório registrado ainda.', 'empty catalog-empty'));
    }
  } catch (error) {
    if (seq === reportState.seq && !goToLogin(error) && !silent) {
      reportState.snapshot = '';
      $('#reports-list').replaceChildren(el('p', error.message, 'feedback error'));
    }
  } finally {
    if (seq === reportState.seq) {
      reportState.loading = false;
      reload.disabled = false;
      more.hidden = !reportState.nextBefore;
      more.disabled = false;
      more.textContent = 'Carregar relatórios anteriores';
    }
  }
}

function renderVirtualLogWindow(force = false) {
  const totalLines = reportViewer.lines.length;
  if (!totalLines) {
    reportTopSpacer.style.height = '0px';
    reportBottomSpacer.style.height = '0px';
    return;
  }

  const win = computeVirtualWindow({
    scrollTop: reportViewport.scrollTop,
    viewportHeight: reportViewport.clientHeight || 420,
    totalLines,
    measuredHeights: reportViewer.measuredHeights,
    defaultLineHeight: 22,
    overscan: 20,
  });

  reportTopSpacer.style.height = `${win.topSpacerPx}px`;
  reportBottomSpacer.style.height = `${win.bottomSpacerPx}px`;

  if (!force && win.startIndex === reportViewer.lastStart && win.endIndex === reportViewer.lastEnd) {
    return;
  }

  reportViewer.lastStart = win.startIndex;
  reportViewer.lastEnd = win.endIndex;

  const frag = document.createDocumentFragment();
  for (let i = win.startIndex; i < win.endIndex; i++) {
    const row = el('div', '', 'report-log-line');
    row.dataset.lineIndex = String(i);
    row.append(el('span', String(i + 1), 'report-log-num'), el('span', reportViewer.lines[i], 'report-log-text'));
    frag.append(row);
  }
  reportLinesRoot.replaceChildren(frag);

  let changed = false;
  for (const child of reportLinesRoot.children) {
    const idx = Number(child.dataset.lineIndex);
    const height = child.getBoundingClientRect().height;
    if (height > 0 && reportViewer.measuredHeights.get(idx) !== height) {
      reportViewer.measuredHeights.set(idx, height);
      changed = true;
    }
  }
  if (changed) {
    const updated = computeVirtualWindow({
      scrollTop: reportViewport.scrollTop,
      viewportHeight: reportViewport.clientHeight || 420,
      totalLines,
      measuredHeights: reportViewer.measuredHeights,
      defaultLineHeight: 22,
      overscan: 20,
    });
    reportTopSpacer.style.height = `${updated.topSpacerPx}px`;
    reportBottomSpacer.style.height = `${updated.bottomSpacerPx}px`;
  }
}

function scheduleVirtualRender(force = false) {
  if (reportViewer.rafId) return;
  reportViewer.rafId = requestAnimationFrame(() => {
    reportViewer.rafId = 0;
    renderVirtualLogWindow(force);
  });
}

function setReportLogTab(type) {
  reportViewer.activeType = type;
  $('#report-log-errors').setAttribute('aria-pressed', String(type === 'errors'));
  $('#report-log-screen').setAttribute('aria-pressed', String(type === 'screen'));
  const detail = reportViewer.detail;
  const text = detail ? (type === 'errors' ? (detail.errorLogs || '') : (detail.screenLogs || '')) : '';
  reportViewer.text = text;
  reportViewer.lines = splitLogLines(text);
  reportViewer.measuredHeights.clear();
  reportViewer.lastStart = -1;
  reportViewer.lastEnd = -1;
  reportViewport.scrollTop = 0;

  const chars = text.length;
  const linesCount = reportViewer.lines.length;
  $('#report-logs-stats').textContent = `${formatReportCount(linesCount)} ${linesCount === 1 ? 'linha' : 'linhas'} · ${formatReportCount(chars)} caracteres`;
  $('#report-logs-status').textContent = '';
  $('#report-logs-copy').disabled = !text;
  $('#report-logs-download').disabled = !text;

  if (!text) {
    reportTopSpacer.style.height = '0px';
    reportBottomSpacer.style.height = '0px';
    reportLinesRoot.replaceChildren(
      el('p', type === 'errors' ? 'Nenhum log de erro registrado neste relatório.' : 'Nenhum log de tela registrado neste relatório.', 'report-log-empty'),
    );
    return;
  }
  renderVirtualLogWindow(true);
}

async function openReportLogs(reportId) {
  const seq = ++reportViewer.seq;
  reportViewer.reportId = reportId;
  reportViewer.detail = null;
  reportViewer.text = '';
  reportViewer.lines = [];
  reportViewer.measuredHeights.clear();
  reportViewer.lastStart = -1;
  reportViewer.lastEnd = -1;
  reportTopSpacer.style.height = '0px';
  reportBottomSpacer.style.height = '0px';
  reportLinesRoot.replaceChildren(el('p', 'Carregando logs…', 'report-log-empty'));

  $('#report-logs-title').textContent = `Relatório #${reportId}`;
  $('#report-logs-meta').textContent = '';
  $('#report-logs-message').hidden = true;
  $('#report-logs-message').textContent = '';
  $('#report-logs-stats').textContent = '';
  $('#report-logs-status').textContent = 'Carregando…';
  $('#report-logs-copy').disabled = true;
  $('#report-logs-download').disabled = true;
  $('#report-log-errors').setAttribute('aria-pressed', 'true');
  $('#report-log-screen').setAttribute('aria-pressed', 'false');

  if (!reportLogsDialog.open) reportLogsDialog.showModal();

  try {
    const detail = await api(`/api/admin/reports/${reportId}`);
    if (seq !== reportViewer.seq) return;
    reportViewer.detail = detail;
    const model = buildReportCardModel(detail);
    $('#report-logs-title').textContent = `${model.idLabel} · ${model.deviceName}`;
    $('#report-logs-meta').textContent = [
      model.receivedLabel || model.brtDay,
      model.androidLabel,
      model.appLabel,
      `ID ${detail.deviceId}`,
    ].filter(Boolean).join(' · ');

    if (typeof detail.message === 'string' && detail.message.length > 0) {
      $('#report-logs-message').textContent = detail.message;
      $('#report-logs-message').hidden = false;
    } else {
      $('#report-logs-message').hidden = true;
      $('#report-logs-message').textContent = '';
    }
    setReportLogTab('errors');
  } catch (error) {
    if (seq === reportViewer.seq && !goToLogin(error)) {
      $('#report-logs-status').textContent = error.message;
      reportLinesRoot.replaceChildren(el('p', error.message, 'report-log-empty'));
    }
  }
}

reportViewport.addEventListener('scroll', () => scheduleVirtualRender(false), { passive: true });
$('#report-log-errors').addEventListener('click', () => setReportLogTab('errors'));
$('#report-log-screen').addEventListener('click', () => setReportLogTab('screen'));
$('#report-logs-close').addEventListener('click', () => reportLogsDialog.close());
reportLogsDialog.addEventListener('close', () => {
  if (reportViewer.rafId) {
    cancelAnimationFrame(reportViewer.rafId);
    reportViewer.rafId = 0;
  }
  reportViewer.measuredHeights.clear();
});

$('#report-logs-copy').addEventListener('click', async () => {
  if (!reportViewer.text) return;
  try {
    await navigator.clipboard.writeText(reportViewer.text);
    $('#report-logs-status').textContent = 'Logs copiados para a área de transferência.';
  } catch {
    $('#report-logs-status').textContent = 'Não foi possível copiar os logs.';
  }
});

$('#report-logs-download').addEventListener('click', () => {
  if (!reportViewer.reportId || !reportViewer.text) return;
  const link = el('a');
  link.href = `/api/admin/reports/${reportViewer.reportId}/download?type=${reportViewer.activeType}`;
  link.download = `relatorio-${reportViewer.reportId}-${reportViewer.activeType === 'errors' ? 'erros' : 'tela'}.txt`;
  document.body.append(link);
  link.click();
  link.remove();
});

let reportSearchTimer = 0;
$('#reports-search-form').addEventListener('submit', event => {
  event.preventDefault();
  clearTimeout(reportSearchTimer);
  reportState.q = $('#reports-search').value.trim();
  loadReports(false, false);
});
$('#reports-search').addEventListener('input', () => {
  clearTimeout(reportSearchTimer);
  reportSearchTimer = setTimeout(() => {
    const nextQ = $('#reports-search').value.trim();
    if (nextQ !== reportState.q) {
      reportState.q = nextQ;
      loadReports(false, false);
    }
  }, 260);
});
$('#reload-reports').addEventListener('click', () => loadReports(false, false));
$('#more-reports').addEventListener('click', () => loadReports(true, false));

start();
