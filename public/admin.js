import { api, el, stamp, updateBadge } from '/common.js';

const $ = selector => document.querySelector(selector);
const form = $('#draft-form');
const dialog = $('#confirm-dialog');
const notice = $('#dashboard-notice');
const submit = $('#save-draft');
const pages = [...document.querySelectorAll('.panel')];
const nav = [...document.querySelectorAll('[data-page]')];
const state = { rows: [], nextBefore: null, filter: 'all', preview: null, busy: false, authorized: false };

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

async function verifyApk() {
  if (state.busy) return;
  const url = $('#apk-url').value.trim();
  $('#apk-status').textContent = 'Validando a publicação do GitHub…';
  $('#apk-summary').hidden = true;
  state.preview = null;
  submit.disabled = true;
  try {
    const preview = await api('/api/admin/apk/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    state.preview = { ...preview, url };
    $('#apk-status').textContent = 'APK assinado confirmado. O site fará o download durante a publicação.';
    $('#apk-summary').replaceChildren(
      el('p', `Versão ${preview.versionName} · código ${preview.versionCode}`),
      el('p', `SHA-256 ${preview.sha256}`),
      el('p', `Tamanho ${new Intl.NumberFormat('pt-BR').format(preview.size)} bytes`),
    );
    $('#apk-summary').hidden = false;
    submit.disabled = false;
  } catch (error) {
    $('#apk-status').textContent = error.message;
    if (goToLogin(error)) return;
  }
}

$('#verify-apk').addEventListener('click', verifyApk);
$('#apk-url').addEventListener('input', () => {
  state.preview = null;
  submit.disabled = true;
  $('#apk-summary').hidden = true;
  $('#apk-status').textContent = 'Valide o link para conferir a versão, o certificado e o hash.';
});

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
  const minVersion = Number(data.get('minVersion'));
  const apk = state.preview;
  if (!apk || apk.url !== $('#apk-url').value.trim()) return draftError('Valide o link do APK antes de publicar.');
  if (!title) return draftError('Preencha o título.');
  if (!Number.isSafeInteger(minVersion) || minVersion < 1 || minVersion >= apk.versionCode) {
    return draftError('A versão inicial precisa ser anterior ao código do APK novo.');
  }
  const maxVersion = apk.versionCode - 1;
  const requestData = { kind: 'apk', url: apk.url, title, notes, minVersion, maxVersion };
  if (!await confirmPublish({
    title: 'Publicar atualização por APK?',
    message: 'O site vai baixar o asset validado do GitHub e disponibilizá-lo ao aplicativo.',
    preview: `${title}\nVersão ${apk.versionName} · código ${apk.versionCode}\nCompatível com versões ${minVersion} a ${maxVersion}\n${apk.url}`,
    action: 'Publicar APK',
  })) return;

  state.busy = true;
  submit.disabled = true;
  submit.textContent = 'Baixando e publicando…';
  try {
    const request = await publicationRequest(requestData);
    const result = await api('/api/admin/releases', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...requestData, requestId: request.id }),
    });
    try { sessionStorage.removeItem(request.key); } catch {}
    if (!Number.isInteger(result.revision)) throw new Error('Não foi possível confirmar a publicação. Confira o histórico antes de tentar de novo.');
    form.reset();
    state.preview = null;
    $('#apk-summary').hidden = true;
    $('#apk-status').textContent = 'Cole o link publicado no GitHub e valide antes de publicar.';
    submit.disabled = true;
    feedback(`Atualização ${result.revision} publicada.`);
    location.hash = 'atualizacoes';
    await loadReleases();
  } catch (error) {
    if (!goToLogin(error)) draftError(error.message);
  } finally {
    state.busy = false;
    submit.textContent = 'Revisar publicação';
    submit.disabled = !state.preview;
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
    await loadReleases();
  } catch (error) {
    if (!goToLogin(error)) feedback(error.message, true);
  }
}

start();
