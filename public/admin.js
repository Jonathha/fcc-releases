import { api, el, stamp, updateBadge, verifiedDownload } from '/common.js';

const $ = (selector) => document.querySelector(selector);
const form = $('#draft-form');
const table = $('#repo-list');
const dialog = $('#confirm-dialog');
const notice = $('#dashboard-notice');
const submit = $('#save-draft');
const selections = new Set();
const selectedEligibility = new Map();
let repoVisible = 100;
const panels = [...document.querySelectorAll('.panel')];
const navigation = [...document.querySelectorAll('[data-page]')];
const releases = { rows: null, builds: [], error: null, nextBefore: null, nextBuildBefore: null, loading: false, totals: null };
const pendingPublications = new Map();
const repository = { commit: '', files: [], changes: [], truncated: false, requested: false, loading: false, id: 0, recentDays: 0, compared: false, requestedRef: '' };
let selectedCommit = '';
let apkChoice = '';
let filter = 'all';
let authorized = false;
let actionInFlight = false;
let releaseRequest = 0;
let activePage = '';
let githubStateLoaded = false;

function returnIfSignedOut(error) {
  if (error?.status !== 401) return false;
  authorized = false;
  window.location.replace('/admin/');
  return true;
}

function feedback(message, error = false) {
  notice.textContent = message;
  notice.hidden = !message;
  notice.classList.toggle('error', error);
}

function draftError(message) {
  const err = $('#draft-error');
  err.textContent = message;
  err.hidden = !message;
}

function panelFor(code) {
  return panels.find(panel => panel.id === code) || panels[0];
}

function route() {
  const next = panelFor(location.hash.slice(1)).id;
  if (next === activePage) return;
  panels.forEach(panel => { panel.hidden = panel.id !== next; });
  const menuPage = next === 'nova' ? 'atualizacoes' : next;
  navigation.forEach(link => {
    if (link.dataset.page === menuPage) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  if (activePage) {
    panelFor(next).querySelector('h1')?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
  activePage = next;
  if (next === 'arquivos' && authorized && !repository.requested) loadRepo();
  if (next === 'nova') renderSelection();
  if (next === 'configuracao' && authorized && !githubStateLoaded) loadGitHubConnection();
}
window.addEventListener('hashchange', route);

function statusName(row) {
  return row.removedAt ? 'Retirada' : 'Publicada';
}

function makeButton(label, handler, classes = 'secondary') {
  const button = el('button', label, `button ${classes}`);
  button.type = 'button';
  button.addEventListener('click', () => handler(button));
  return button;
}

function makeUpdate(row, withActions) {
  const entry = el('article', '', 'update-row');
  entry.dataset.revision = String(row.revision);
  const description = el('div');
  const meta = el('div', '', 'history-meta');
  meta.append(
    el('span', statusName(row), `badge ${row.removedAt ? 'retired' : 'good'}`),
    el('span', `${updateBadge(row)} · Revisão ${row.revision}`, 'muted'),
  );
  const date = stamp(row.createdAt);
  if (date) meta.append(el('span', date, 'muted'));
  description.append(meta, el('h3', row.title));
  const versions = Number.isInteger(row.maxVersion) && row.maxVersion < 2147483647
    ? `Versões ${row.minVersion} a ${row.maxVersion}` : `A partir da versão ${row.minVersion}`;
  const info = el('details', '', 'row-notes');
  const summary = el('summary', 'Ver detalhes');
  const source = row.kind === 'apk' ? verifiedDownload(row.apkUrl) : null;
  const details = el('p', [
    versions,
    row.commit ? `Commit ${row.commit.slice(0, 12)}` : '',
    ...(row.files || []).map(({ path }) => path),
    source ? `Origem do APK: ${source}` : '',
    row.notes,
  ].filter(Boolean).join('\n'));
  info.append(summary, details);
  description.append(info);
  entry.append(description);
  if (withActions && !row.removedAt) {
    const buttons = el('div', '', 'item-actions');
    buttons.append(makeButton('Retirar do ar', () => askRemove(row)));
    entry.append(buttons);
  }
  return entry;
}

function renderReleaseList(target, rows, withActions) {
  if (releases.error) {
    target.replaceChildren(el('p', releases.error, 'empty'), makeButton('Tentar de novo', () => loadReleases()));
  } else if (!rows) {
    target.replaceChildren(el('p', 'Carregando atualizações…', 'empty'));
  } else if (!rows.length) {
    target.replaceChildren(el('p', 'Nenhuma atualização neste filtro.', 'empty'));
  } else {
    const expanded = new Set([...target.querySelectorAll('.update-row:has(details[open])')].map(row => row.dataset.revision));
    const entries = rows.map(row => {
      const entry = makeUpdate(row, withActions);
      if (expanded.has(String(row.revision))) entry.querySelector('details').open = true;
      return entry;
    });
    target.replaceChildren(...entries);
  }
  target.setAttribute('aria-busy', String(!rows && !releases.error));
}

function renderReleaseState() {
  const rows = releases.rows;
  const totals = releases.totals;
  const values = [
    ['Em circulação', totals?.live],
    ['Revisões remotas', totals?.content],
    ['Retiradas', totals?.removed],
  ];
  const metrics = $('#metrics');
  metrics.setAttribute('aria-busy', String(!rows && !releases.error));
  metrics.replaceChildren(...values.map(([label, count]) => {
    const block = el('div', '', 'metric');
    block.append(el('strong', count === undefined ? '—' : String(count)), el('span', label));
    return block;
  }));
  renderReleaseList($('#recent-list'), rows?.slice(0, 4), false);
  renderReleaseList($('#all-list'), rows?.filter(row => filter === 'all'
    || (filter === 'removed' ? row.removedAt : !row.removedAt)), true);
  updateBuildChooser();
  renderPageControls();
}

function renderPageControls() {
  for (const [selector, cursor, label] of [
    ['#more-releases', releases.nextBefore, 'Carregar atualizações anteriores'],
    ['#more-builds', releases.nextBuildBefore, 'Carregar compilações anteriores'],
  ]) {
    const button = $(selector);
    button.hidden = !cursor || !!releases.error;
    button.disabled = releases.loading;
    button.textContent = releases.loading ? 'Consultando…' : label;
  }
}

async function loadReleases(page = '') {
  if (!authorized || (page && releases.loading)) return;
  const cursor = page === 'releases' ? releases.nextBefore : page === 'builds' ? releases.nextBuildBefore : null;
  if (page && !cursor) return;
  const req = ++releaseRequest;
  releases.error = null;
  releases.loading = true;
  if (page) renderPageControls();
  else renderReleaseState();
  try {
    const query = page ? '?' + new URLSearchParams({ [page === 'releases' ? 'before' : 'buildBefore']: String(cursor) }) : '';
    const data = await api('/api/admin/releases' + query);
    if (req !== releaseRequest) return;
    if (!Array.isArray(data.releases) || !Array.isArray(data.apkBuilds)) throw new Error('A lista de atualizações retornou dados inválidos.');
    releases.totals = data.totals ?? null;
    if (page !== 'builds') {
      releases.rows = [...new Map([...(page ? releases.rows || [] : []), ...data.releases].map(row => [row.revision, row])).values()].sort((a, b) => b.revision - a.revision);
      releases.nextBefore = data.nextBefore ?? null;
    }
    if (page !== 'releases') {
      releases.builds = [...new Map([...(page ? releases.builds : []), ...data.apkBuilds].map(build => [build.versionCode, build])).values()].sort((a, b) => b.versionCode - a.versionCode);
      releases.nextBuildBefore = data.nextBuildBefore ?? null;
    }
  } catch (error) {
    if (req !== releaseRequest || returnIfSignedOut(error)) return;
    if (page) feedback(error.message, true);
    else releases.error = error.message;
  } finally {
    if (req === releaseRequest) {
      releases.loading = false;
      renderReleaseState();
    }
  }
}
$('#more-releases').addEventListener('click', () => loadReleases('releases'));
$('#more-builds').addEventListener('click', () => loadReleases('builds'));
$('#filters').addEventListener('click', event => {
  const button = event.target.closest('button[data-filter]');
  if (!button) return;
  filter = button.dataset.filter;
  [...$('#filters').querySelectorAll('button')].forEach(node => node.setAttribute('aria-pressed', String(node === button)));
  renderReleaseState();
});

function requiresApk() {
  return [...selections].some(path => !selectedEligibility.get(path));
}

function updateBuildChooser() {
  const select = $('#apk-build');
  const current = select.value || apkChoice;
  const live = new Set((releases.rows || []).filter(row => row.kind === 'apk' && !row.removedAt && row.versionCode)
    .map(row => row.versionCode));
  const selectedSource = requiresApk() ? selectedCommit : '';
  const options = releases.builds.filter(build => !build.published && !live.has(build.versionCode) &&
    (!selectedSource || build.commit === selectedSource))
    .map(build => {
      const option = el('option', `${build.versionName} · código ${build.versionCode}`);
      option.value = String(build.versionCode);
      return option;
    });
  const empty = el('option', 'Escolha uma compilação');
  empty.value = '';
  select.replaceChildren(empty, ...options);
  if (options.some(option => option.value === current)) select.value = current;
  else if (selectedSource && options.length === 1) select.value = options[0].value;
  apkChoice = select.value;
  $('#build-status').textContent = selectedSource && !options.length && !releases.error && releases.rows
    ? 'Não há compilação assinada disponível para o commit ' + selectedSource.slice(0,12) + '. Compile esse commit no GitHub antes de publicar.'
    : versionsNote(options.length);
}

function versionsNote(count) {
  if (releases.error) return 'Não foi possível consultar as compilações verificadas.';
  if (!releases.rows) return 'Consultando compilações…';
  return count ? 'Somente compilações recebidas do fluxo de release são exibidas.'
    : releases.nextBuildBefore ? 'Não há compilações disponíveis nesta página. Consulte as anteriores.'
      : 'Nenhuma compilação verificada disponível. Execute primeiro o fluxo de release no GitHub.';
}
$('#apk-build').addEventListener('change', event => { apkChoice = event.target.value; });

function renderSelection() {
  const count = selections.size;
  const incompatible = [...selections].filter(path => !selectedEligibility.get(path)).length;
  $('#selection-count').textContent = count ? `${count} ${count === 1 ? 'arquivo selecionado' : 'arquivos selecionados'} · ${selectedCommit.slice(0, 12)}` : 'Nenhum arquivo selecionado';
  $('#selection-warning').hidden = !incompatible;
  $('#selection-warning').textContent = incompatible ? 'A seleção inclui arquivos que precisam de uma compilação assinada do mesmo commit.' : '';
  $('#clear-selection').hidden = !count;
  $('#review-selection').setAttribute('aria-disabled', String(!count));
  updateBuildChooser();
  for (const target of [$('#selected-files'), $('#draft-files')]) {
    target.replaceChildren();
    target.hidden = target.id === 'selected-files' && !count;
    if (!count && target.id === 'draft-files') target.append(el('p', 'Nenhum arquivo selecionado.', 'muted'));
    if (count && target.id === 'draft-files') target.append(el('p', 'Commit ' + selectedCommit.slice(0, 12), 'muted'));
    for (const path of selections) {
      const row = el('div', '', 'picked-file');
      const info = el('div', '', 'picked-info');
      info.append(el('code', path), el('span', selectedEligibility.get(path) ? 'Conteúdo remoto' : 'Requer APK', 'muted'));
      const remove = makeButton('Remover', () => {
        if (actionInFlight) return;
        selections.delete(path);
        selectedEligibility.delete(path);
        if (!selections.size) selectedCommit = '';
        renderSelection();
        syncSelectionRows();
        if ($('#repo-filter').value === 'selected') renderRepo();
      });
      remove.setAttribute('aria-label', 'Remover ' + path);
      row.append(info, remove);
      target.append(row);
    }
  }
}

function syncSelectionRows() {
  const locked = !!selectedCommit && selectedCommit !== repository.commit;
  for (const row of table.querySelectorAll('[data-file]')) {
    const input = row.querySelector('input');
    const picked = !locked && selections.has(row.dataset.file);
    input.checked = picked;
    input.disabled = locked || repository.loading || actionInFlight;
    row.classList.toggle('picked', picked);
  }
  $('#selection-lock').hidden = !locked;
}

$('#clear-selection').addEventListener('click', () => {
  if (actionInFlight) return;
  selections.clear();
  selectedEligibility.clear();
  selectedCommit = '';
  renderSelection();
  renderRepo();
});
$('#review-selection').addEventListener('click', event => {
  if (!selections.size || actionInFlight) {
    event.preventDefault();
    return;
  }
  form.querySelector('input[name=kind][value="'+(requiresApk()?'apk':'content')+'"]').checked = true;
  setKind();
  updateBuildChooser();
});

function renderRepo() {
  if (repository.loading) return;
  if (!repository.commit) return;
  const needle = $('#repo-search').value.trim().toLowerCase();
  const scope = $('#repo-filter').value;
  const order = $('#repo-order').value;
  const deltas = new Map(repository.changes.map(change => [change.path, change.status]));
  const sorted = repository.files.filter(file => file.path.toLowerCase().includes(needle)
    && (!repository.recentDays || deltas.has(file.path))
    && (scope === 'all' || (scope === 'compatible' && file.eligible) || (scope === 'changed' && deltas.has(file.path)) || (scope === 'selected' && selectedCommit === repository.commit && selections.has(file.path))))
    .sort((a, b) => (order === 'changed' ? Number(deltas.has(b.path)) - Number(deltas.has(a.path)) : order === 'compatible' ? Number(b.eligible) - Number(a.eligible) : 0) || a.path.localeCompare(b.path));
  const visible = sorted.slice(0, repoVisible);
  const rows = visible.map(file => {
    const row = el('label', '', 'file-row selectable browser-file');
    row.dataset.file = file.path;
    const choose = el('input');
    choose.type = 'checkbox';
    choose.setAttribute('aria-label', 'Selecionar ' + file.path);
    choose.addEventListener('change', () => {
      if (repository.loading || actionInFlight || (selectedCommit && selectedCommit !== repository.commit)) {
        syncSelectionRows();
        return;
      }
      if (choose.checked) {
        selectedCommit = repository.commit;
        selections.add(file.path);
        selectedEligibility.set(file.path, file.eligible === true);
      } else {
        selections.delete(file.path);
        selectedEligibility.delete(file.path);
        if (!selections.size) selectedCommit = '';
      }
      renderSelection();
      syncSelectionRows();
      if (scope === 'selected') renderRepo();
    });
    row.append(choose);
    const cells = el('span', '', 'meta-pair');
    cells.append(el('span', file.eligible ? 'Remoto' : 'Requer APK', file.eligible ? 'badge good' : 'badge neutral'));
    const delta = deltas.get(file.path);
    if (delta) cells.append(el('span', { added: 'Novo', modified: 'Alterado', renamed: 'Renomeado', removed: 'Removido' }[delta] || 'Alterado', 'badge neutral'));
    const slash = file.path.lastIndexOf('/');
    const name = el('span', '', 'file-label');
    name.append(el('strong', file.path.slice(slash + 1), 'file-name'));
    if (slash >= 0) name.append(el('code', file.path.slice(0, slash + 1), 'file-directory'));
    row.append(name, cells);
    return row;
  });
  for (const file of repository.changes.filter(change => (scope === 'all' || scope === 'changed') && change.status === 'removed' && change.path.toLowerCase().includes(needle)).slice(0, 20)) {
    const row = el('div', '', 'file-row');
    row.append(el('code', file.path, 'file-path'), el('span', 'Removido', 'badge retired'));
    rows.push(row);
  }
  if (!rows.length) rows.push(el('p', 'Nenhum arquivo encontrado.', 'empty'));
  if (!needle && scope === 'compatible' && !repository.files.some(file => file.eligible)) {
    const message = repository.truncated
      ? 'Nenhum arquivo compatível foi encontrado na parte consultada deste commit.'
      : 'Este commit ainda não contém recursos compatíveis com revisão remota.';
    rows.unshift(el('p', message, 'empty repo-hint'));
  }
  if (repository.truncated) rows.push(el('p', 'O GitHub retornou uma lista parcial. Podem existir outras alterações.', 'empty'));
  if (scope === 'changed' && !repository.compared) rows.unshift(el('p', 'Informe um commit de base ou um período para comparar alterações.', 'empty repo-hint'));
  $('#repo-result-count').textContent = `${visible.length} de ${sorted.length} arquivos` + (repository.recentDays ? ` · diferenças em ${repository.recentDays} dias` : '');
  const more = $('#repo-more');
  more.hidden = visible.length >= sorted.length;
  table.replaceChildren(...rows);
  syncSelectionRows();
}

async function loadRepo(preserveCommit = false) {
  if (!authorized || repository.loading) return;
  const head = $('#repo-head').value.trim();
  const days = $('#repo-days').value;
  const base = days === '0' ? $('#repo-base').value.trim() : '';
  if (!head) {
    $('#repo-commit').textContent = 'Informe um commit ou uma branch.';
    $('#repo-head').focus();
    return;
  }
  repository.requested = true;
  repository.loading = true;
  syncSelectionRows();
  const req = ++repository.id;
  const status = $('#repo-commit');
  const overview = $('#overview-repo');
  status.textContent = 'Consultando o GitHub…';
  overview.textContent = status.textContent;
  $('#reload-repo').disabled = true;
  $('#repo-days').disabled = true;
  if (!repository.commit) table.replaceChildren();
  table.setAttribute('aria-busy', 'true');
  try {
    const ref = preserveCommit === true && repository.requestedRef === head && repository.commit ? repository.commit : head;
    const query = new URLSearchParams({ ref });
    if (base) query.set('base', base);
    if (days !== '0') query.set('days', days);
    const data = await api(`/api/admin/repository?${query}`);
    if (req !== repository.id) return;
    if (!/^[a-f0-9]{40}$/i.test(data.commit) || !Array.isArray(data.files)) throw new Error('O GitHub não retornou um commit válido.');
    repository.commit = data.commit;
    repository.requestedRef = head;
    repository.files = data.files.filter(file => file && typeof file.path === 'string');
    repository.changes = Array.isArray(data.changes) ? data.changes : [];
    repository.truncated = data.truncated === true;
    repository.recentDays = Number(days);
    repository.compared = !!base || repository.recentDays > 0;
    repoVisible = 100;
    const other = selections.size && selectedCommit !== repository.commit;
    status.textContent = `Commit ${data.commit.slice(0, 12)} · ${repository.files.length} arquivos${other ? ' · Seleção mantida em outro commit.' : ''}`;
    const changes = repository.changes.length;
    const current = `Commit ${data.commit.slice(0, 12)}`;
    const changeText = repository.truncated ? ` · Lista parcial: ${changes} alterações encontradas.`
      : changes ? ` · ${changes} ${changes === 1 ? 'arquivo diferente' : 'arquivos diferentes'} da base.` : ' · Sem alterações de arquivos em relação à base.';
    overview.textContent = current + (repository.compared ? changeText : ' · Ainda não há uma revisão base para comparar.');
  } catch (error) {
    if (req !== repository.id || returnIfSignedOut(error)) return;
    $('#repo-days').value = String(repository.recentDays);
    $('#repo-base').disabled = repository.recentDays > 0;
    const last = repository.commit ? ` Mostrando a última consulta: ${repository.commit.slice(0, 12)}.` : '';
    status.textContent = error.message + last;
    overview.textContent = status.textContent;
  } finally {
    if (req === repository.id) {
      repository.loading = false;
      $('#reload-repo').disabled = false;
      $('#repo-days').disabled = false;
      $('#repo-base').disabled = repository.recentDays > 0;
      table.setAttribute('aria-busy', 'false');
      renderSelection();
      renderRepo();
    }
  }
}

$('#reload-repo').addEventListener('click', loadRepo);
for (const [selector, event] of [['#repo-search', 'input'], ['#repo-filter', 'change'], ['#repo-order', 'change']]) {
  $(selector).addEventListener(event, () => {
    repoVisible = 100;
    renderRepo();
  });
}
$('#repo-more').addEventListener('click', () => {
  repoVisible += 100;
  renderRepo();
});
$('#repo-days').addEventListener('change', () => {
  $('#repo-base').disabled = $('#repo-days').value !== '0';
  loadRepo(true);
});
for (const input of [$('#repo-head'), $('#repo-base')]) input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.isComposing) {
    event.preventDefault();
    loadRepo();
  }
});

function setKind() {
  const apk = new FormData(form).get('kind') === 'apk';
  $('#remote-section').hidden = apk;
  $('#remote-mode').hidden = apk;
  $('#apk-section').hidden = !apk;
  $('#apk-build').required = apk;
  draftError('');
}
form.querySelectorAll('input[name=kind]').forEach(node => node.addEventListener('change', setKind));

function confirm({ title, explanation, preview, verb, danger = false }) {
  if (dialog.open) return Promise.resolve(false);
  $('#confirm-title').textContent = title;
  $('#confirm-text').textContent = explanation;
  $('#confirm-preview').textContent = preview || '';
  const yes = $('#confirm-yes');
  yes.className = `button ${danger ? 'danger' : 'primary'}`;
  yes.textContent = verb;
  dialog.returnValue = '';
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'accept'), { once: true });
    dialog.showModal();
  });
}

async function askRemove(row) {
  if (!authorized || actionInFlight) return;
  if (!await confirm({
    title: 'Retirar atualização do ar?',
    explanation: 'Ela deixa de ser oferecida em novas consultas. O histórico fica salvo. Isso não desinstala um APK que alguém já instalou.',
    preview: row.title,
    verb: 'Retirar do ar',
    danger: true,
  }) || actionInFlight) return;
  actionInFlight = true;
  feedback('Retirando atualização do ar…');
  try {
    await api(`/api/admin/releases/${encodeURIComponent(row.revision)}`, { method: 'DELETE' });
    feedback('Atualização retirada do ar.');
    await loadReleases();
  } catch (error) {
    if (!returnIfSignedOut(error)) feedback(error.message, true);
  } finally {
    actionInFlight = false;
  }
}

async function publicationRequest(input) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(input)));
  const key = 'fcc-publish:' + Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
  let id = pendingPublications.get(key);
  try { id ||= sessionStorage.getItem(key); } catch {}
  id ||= crypto.randomUUID();
  pendingPublications.set(key, id);
  try { sessionStorage.setItem(key, id); } catch {}
  return { key, id };
}

function formPayload() {
  const data = new FormData(form);
  const title = data.get('title').trim();
  const notes = data.get('notes').trim();
  if (!title) throw new Error('Preencha o título.');
  const minVersion = Number(data.get('minVersion'));
  const chosenMax = data.get('maxVersion') ? Number(data.get('maxVersion')) : null;
  if (chosenMax !== null && chosenMax < minVersion) throw new Error('A versão final precisa ser igual ou maior que a inicial.');
  const kind = data.get('kind');
  if (kind === 'apk') {
    const build = releases.builds.find(item => String(item.versionCode) === data.get('build'));
    if (!build) throw new Error('Selecione uma compilação assinada.');
    if (requiresApk() && build.commit !== selectedCommit) throw new Error('A compilação deve corresponder ao commit selecionado.');
    const maxVersion = chosenMax ?? build.versionCode - 1;
    if (minVersion >= build.versionCode || maxVersion >= build.versionCode) {
      throw new Error('Escolha versões anteriores ao código da compilação nova.');
    }
    return { kind, commit: build.commit, paths: [], title, notes, mode: 'notice', minVersion, maxVersion, versionCode: build.versionCode };
  }
  if (!selections.size || !selectedCommit) throw new Error('Selecione os arquivos compatíveis na aba Arquivos.');
  if ([...selections].some(path => !selectedEligibility.get(path))) throw new Error('Esta seleção precisa de um APK assinado. Escolha o tipo APK ou selecione somente recursos remotos.');
  return { kind, commit: selectedCommit, paths: [...selections], title, notes, mode: data.get('mode'), minVersion, maxVersion: chosenMax ?? 2147483647 };
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!authorized || actionInFlight) return;
  draftError('');
  let input;
  try {
    input = formPayload();
  } catch (error) {
    draftError(error.message);
    return;
  }
  const versions = input.maxVersion === 2147483647 ? `A partir da versão ${input.minVersion}`
    : `Versões ${input.minVersion} a ${input.maxVersion}`;
  const preview = [input.title, updateBadge(input), versions, `Commit ${input.commit.slice(0, 12)}`, ...input.paths, input.notes].join('\n');
  if (!await confirm({
    title: 'Publicar atualização?',
    explanation: input.kind === 'apk' ? 'O APK completo deste commit será oferecido ao grupo de versões selecionado. A instalação depende da confirmação do Android.' : 'A revisão passa a ser oferecida ao grupo de versões selecionado.',
    preview,
    verb: 'Publicar agora',
  }) || actionInFlight) return;
  actionInFlight = true;
  submit.disabled = true;
  submit.textContent = 'Publicando…';
  try {
    const request = await publicationRequest(input);
    const result = await api('/api/admin/releases', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...input, requestId: request.id }),
    });
    if (!Number.isInteger(result.revision)) throw new Error('Não foi possível confirmar a publicação. Confira o histórico antes de tentar de novo.');
    pendingPublications.delete(request.key);
    try { sessionStorage.removeItem(request.key); } catch {}
    form.reset();
    selections.clear();
    selectedEligibility.clear();
    selectedCommit = '';
    apkChoice = '';
    setKind();
    renderSelection();
    renderRepo();
    feedback(`Revisão ${result.revision} publicada.`);
    filter = 'all';
    [...$('#filters').querySelectorAll('button')].forEach(button => button.setAttribute('aria-pressed', String(button.dataset.filter === filter)));
    location.hash = 'atualizacoes';
    await loadReleases();
  } catch (error) {
    if (!returnIfSignedOut(error)) draftError(error.message);
  } finally {
    submit.disabled = false;
    submit.textContent = 'Revisar publicação';
    actionInFlight = false;
  }
});

$('#signout').addEventListener('click', async () => {
  const button = $('#signout');
  if (!authorized || actionInFlight) return;
  actionInFlight = true;
  button.disabled = true;
  button.textContent = 'Saindo…';
  try {
    const result = await api('/api/admin/logout', {method:'POST'});
    if (result?.ok !== true || !['/admin/login/', '/cdn-cgi/access/logout'].includes(result.redirect)) throw new Error('Não foi possível confirmar a saída.');
    authorized = false;
    window.location.replace(result.redirect);
  } catch (error) {
    if (!returnIfSignedOut(error)) feedback(error.message, true);
  } finally {
    actionInFlight = false;
    button.disabled = !authorized;
    button.textContent = 'Sair do painel';
  }
});

const git = {
  badge: $('#github-badge'),
  status: $('#github-status'),
  form: $('#github-connect'),
  start: $('#github-start'),
  install: $('#github-install'),
  verify: $('#github-verify'),
};
const githubPost = pathname => api('/api/admin/github/' + pathname, { method: 'POST' });

function applyGitHubConnection(data) {
  const link = typeof data?.installUrl === 'string'
    && /^https:\/\/github\.com\/apps\/[a-z0-9][a-z0-9-]{0,99}\/installations\/new$/.test(data.installUrl)
    ? data.installUrl : null;
  git.form.hidden = data.state !== 'disconnected';
  git.install.hidden = !link || data.state === 'verified';
  if (link) git.install.href = link;
  git.verify.hidden = !['configured', 'install', 'verified'].includes(data.state);
  git.badge.classList.toggle('good', data.state === 'verified');
  git.badge.textContent = ({
    unavailable: 'Não habilitado', disconnected: 'Desconectado', install: 'Falta instalar',
    configured: 'A verificar', verified: 'Verificado',
  })[data.state] || 'Não verificado';
  git.status.textContent = ({
    unavailable: 'A integração ainda não foi habilitada no Worker. A leitura pública continua sujeita aos limites do GitHub.',
    disconnected: 'Conecte sua conta e instale somente no repositório free-claude-code.',
    install: 'No GitHub, escolha somente o repositório free-claude-code. Depois, volte e verifique a conexão.',
    configured: 'Existe uma credencial configurada. Verifique se o painel consegue ler o repositório.',
    verified: 'Leitura do repositório confirmada na última verificação.',
  })[data.state] || 'A conexão não pôde ser verificada.';
  if (data.state === 'verified' && Number.isInteger(data.verifiedAt)) {
    git.status.textContent += ' ' + new Date(data.verifiedAt * 1000).toLocaleString('pt-BR') + '.';
  }
}

async function loadGitHubConnection() {
  if (!authorized || githubStateLoaded) return;
  githubStateLoaded = true;
  git.status.textContent = 'Consultando a integração…';
  try {
    applyGitHubConnection(await api('/api/admin/github'));
  } catch (error) {
    githubStateLoaded = false;
    if (!returnIfSignedOut(error)) git.status.textContent = error.message;
  }
}

git.start.addEventListener('click', async () => {
  if (!authorized || git.start.disabled) return;
  git.start.disabled = true;
  git.status.textContent = 'Preparando autorização de leitura…';
  try {
    const data = await githubPost('start');
    if (!/^https:\/\/github\.com\/settings\/apps\/new\?state=[A-Za-z0-9_-]{43}$/.test(data?.action) || !data.manifest) {
      throw new Error('A autorização do GitHub não foi confirmada.');
    }
    git.form.action = data.action;
    git.form.elements.manifest.value = JSON.stringify(data.manifest);
    git.form.requestSubmit();
  } catch (error) {
    if (!returnIfSignedOut(error)) git.status.textContent = error.message;
  } finally {
    git.start.disabled = false;
  }
});

git.verify.addEventListener('click', async () => {
  if (!authorized || git.verify.disabled) return;
  git.verify.disabled = true;
  git.status.textContent = 'Testando a leitura no GitHub…';
  try {
    const result = await githubPost('verify');
    if (!/^[a-f0-9]{40}$/.test(result?.commit)) throw new Error('O GitHub não confirmou a leitura.');
    const installUrl = git.install.getAttribute('href');
    applyGitHubConnection({ state: 'verified', verifiedAt: result.verifiedAt, installUrl });
    git.status.textContent += ' Commit ' + result.commit.slice(0, 12) + '.';
    repository.requested = false;
  } catch (error) {
    if (!returnIfSignedOut(error)) {
      git.badge.classList.remove('good');
      git.badge.textContent = 'Não verificado';
      git.install.hidden = git.install.getAttribute('href') === '#';
      git.status.textContent = error.message;
    }
  } finally {
    git.verify.disabled = false;
  }
});

async function init() {
  route();
  setKind();
  renderSelection();
  submit.disabled = true;
  $('#reload-repo').disabled = true;
  try {
    const user = await api('/api/admin/session');
    if (typeof user.email !== 'string' || !user.email.includes('@')) throw new Error('Seu acesso ao painel não foi confirmado.');
    authorized = true;
    $('#session').textContent = user.email;
    $('#signout').disabled = false;
    submit.disabled = false;
    $('#reload-repo').disabled = false;
    await loadReleases();
    const history = releases.rows?.find(row => !row.removedAt && /^[a-f0-9]{40}$/.test(row.commit));
    if (history && !$('#repo-base').value && !repository.requested) $('#repo-base').value = history.commit;
    if (activePage === 'arquivos' && !repository.requested) loadRepo();
    if (activePage === 'configuracao' && !githubStateLoaded) loadGitHubConnection();
  } catch (error) {
    if (returnIfSignedOut(error)) return;
    releases.error = error.message;
    feedback(error.message, true);
    renderReleaseState();
  }
}
init();
