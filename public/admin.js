import { api, el, stamp, updateBadge } from '/common.js';

const $ = selector => document.querySelector(selector);
const form = $('#draft-form');
const dialog = $('#confirm-dialog');
const notice = $('#dashboard-notice');
const submit = $('#save-draft');
const version = $('#apk-build');
const versionStatus = $('#apk-status');
const apkUrl = $('#apk-url');
const reloadBuilds = $('#reload-builds');
const importBuild = $('#import-build');
const proof = $('#build-proof');
const pages = [...document.querySelectorAll('.panel')];
const nav = [...document.querySelectorAll('[data-page]')];
const state = { rows: [], nextBefore: null, filter: 'all', busy: false, loadingVersions: false, authorized: false };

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
  const navId = target.id === 'nova' ? 'visao-geral' : target.id;
  nav.forEach(link => {
    if (link.dataset.page === navId) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  target.querySelector('h1')?.focus({ preventScroll: true });
  window.scrollTo(0, 0);
}

window.addEventListener('hashchange', route);

function releaseRow(row) {
  const entry = el('article', '', 'update-row');
  const details = el('div');
  const meta = el('div', '', 'history-meta');
  meta.append(
    el('span', row.removedAt ? 'Retirada' : 'Publicada', `badge ${row.removedAt ? 'retired' : 'good'}`),
    el('span', `${updateBadge(row)} · Revisão ${row.revision}`, 'muted'),
    el('span', `Versão ${row.versionName} · código ${row.versionCode}`, 'muted'),
  );
  const date = stamp(row.createdAt);
  if (date) meta.append(el('span', date, 'muted'));
  details.append(meta, el('h3', row.title));
  if (row.notes) details.append(el('p', row.notes, 'muted'));
  entry.append(details);
  if (!row.removedAt) {
    const remove = el('button', 'Retirar do ar', 'button secondary');
    remove.type = 'button';
    remove.addEventListener('click', () => removeRelease(row));
    entry.append(remove);
  }
  return entry;
}

function filteredRows() {
  return state.filter === 'all' ? state.rows : state.rows.filter(row =>
    state.filter === 'removed' ? Boolean(row.removedAt) : !row.removedAt);
}

function renderRows() {
  const rows = filteredRows();
  $('#all-list').replaceChildren(...rows.map(releaseRow));
  if (!rows.length) $('#all-list').append(el('p', state.rows.length ? 'Nenhuma atualização neste filtro.' : 'Nenhuma versão publicada ainda.', 'empty catalog-empty'));
  $('#recent-list').replaceChildren(...state.rows.slice(0, 5).map(releaseRow));
  if (!state.rows.length) $('#recent-list').append(el('p', 'Nenhuma atualização publicada ainda.', 'muted'));
  const totals = state.totals ?? { live: 0, removed: 0 };
  $('#metrics').replaceChildren(
    metric('Publicadas', totals.live ?? 0),
    metric('Retiradas', totals.removed ?? 0),
  );
  $('#all-list').setAttribute('aria-busy', 'false');
  $('#recent-list').setAttribute('aria-busy', 'false');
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

function confirmPublish({ title, message, preview, action }) {
  if (dialog.open) return Promise.resolve(false);
  $('#confirm-title').textContent = title;
  $('#confirm-text').textContent = message;
  $('#confirm-preview').textContent = preview;
  $('#confirm-yes').textContent = action;
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'accept'), { once: true });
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
  reloadBuilds.disabled = importBuild.disabled = !state.authorized || state.busy || state.loadingVersions;
  submit.disabled = state.busy || state.loadingVersions || !version.value || !apkUrl.value.trim();
}

async function loadVersions(file = null) {
  if (state.loadingVersions) return;
  state.loadingVersions = true;
  const previous = version.value;
  versionStatus.textContent = file ? 'Verificando assinatura…' : '';
  version.disabled = true;
  version.replaceChildren(new Option('Carregando versões…', ''));
  updateSubmit();
  try {
    let selected = previous;
    if (file) {
      if (file.size > 4000) throw new Error('Escolha o arquivo build-proof.json da compilação.');
      const body = await file.text();
      await api('/api/internal/apk/proof', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
      });
      const payload = JSON.parse(body).payload.replace(/-/g, '+').replace(/_/g, '/');
      selected = String(JSON.parse(atob(payload)).versionCode);
    }
    const { builds } = await api('/api/admin/apk/builds');
    version.replaceChildren(new Option(builds.length ? 'Escolha a versão' : 'Nenhuma versão disponível', ''));
    for (const build of builds) {
      const option = new Option(`${build.versionName} · código ${build.versionCode}`, String(build.versionCode));
      option.dataset.hash = build.sha256;
      version.add(option);
    }
    version.value = selected;
    if (!version.value) version.selectedIndex = !file && builds.length === 1 ? 1 : 0;
    versionStatus.textContent = builds.length ? '' : 'Cadastre uma nova compilação assinada. Versões já publicadas não aparecem aqui.';
    if (file) versionStatus.textContent = version.value ? 'Versão verificada. Confira o link do APK antes de publicar.' : 'Versão registrada, mas fora da lista disponível. Confira o histórico de publicações.';
  } catch (error) {
    version.replaceChildren(new Option('Versões indisponíveis', ''));
    if (file || !goToLogin(error)) versionStatus.textContent = error.message;
  }
  state.loadingVersions = false;
  version.disabled = version.options.length < 2 || state.busy;
  updateSubmit();
}

reloadBuilds.addEventListener('click', () => loadVersions());
importBuild.addEventListener('click', () => proof.click());
proof.addEventListener('change', () => {
  const file = proof.files[0];
  proof.value = '';
  if (file && !state.busy) loadVersions(file);
});
version.addEventListener('change', updateSubmit);
apkUrl.addEventListener('input', updateSubmit);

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
  if (state.busy) return;
  draftError('');
  const data = new FormData(form);
  const title = String(data.get('title') ?? '').trim();
  const notes = String(data.get('notes') ?? '').trim();
  if (!title) return draftError('Preencha o título.');
  if (!version.value) return draftError('Escolha a versão do APK.');
  const requestData = {
    kind: 'apk', delivery: 'direct', url: apkUrl.value.trim(), title, notes,
    versionCode: Number(version.value), sha256: version.selectedOptions[0].dataset.hash, minVersion: 1,
  };

  state.busy = true;
  version.disabled = true;
  apkUrl.readOnly = true;
  updateSubmit();
  submit.textContent = 'Publicando…';
  try {
    const request = await publicationRequest(requestData);
    const result = await api('/api/admin/releases', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...requestData, requestId: request.id }),
    });
    try { sessionStorage.removeItem(request.key); } catch {}
    if (!Number.isInteger(result.revision)) throw new Error('Não foi possível confirmar a publicação. Confira o histórico antes de tentar de novo.');
    form.reset();
    updateSubmit();
    feedback(`Atualização ${result.revision} publicada.`);
    location.hash = 'atualizacoes';
    await Promise.all([loadReleases(), loadVersions()]);
  } catch (error) {
    if (error.status === 409) await loadVersions();
    if (!goToLogin(error)) draftError(error.message);
  } finally {
    state.busy = false;
    version.disabled = version.options.length < 2;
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

async function start() {
  try {
    const session = await api('/api/admin/session');
    state.authorized = true;
    $('#session').textContent = session.email;
    $('#session').className = 'badge good';
    $('#signout').disabled = false;
    route();
    await Promise.all([loadReleases(), loadVersions()]);
  } catch (error) {
    if (!goToLogin(error)) feedback(error.message, true);
  }
}

start();
