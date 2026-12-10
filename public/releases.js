import { api, el, stamp, updateBadge } from '/common.js';

const featured = document.querySelector('#featured');
const history = document.querySelector('#public-releases');
const filters = document.querySelector('#history-filters');
let records = [];
let kind = 'all';
let nextBefore = null;
let loading = false;
const more = document.querySelector('#more-history');

function releaseEntry(release) {
  const row = el('article', '', 'history-row catalog-entry');
  const details = el('div');
  const meta = el('div', '', 'history-meta');
  meta.append(el('span', updateBadge(release), 'badge neutral'));
  if (release.kind === 'apk' && release.versionName) meta.append(el('span', `Versão ${release.versionName}`));
  const date = stamp(release.createdAt);
  if (date) meta.append(el('span', date, 'muted'));
  details.append(meta, el('h3', release.title));
  if (release.notes) details.append(el('p', release.notes, 'history-note'));
  row.append(details);
  return row;
}

function renderHistory() {
  const rows = kind === 'all' ? records : records.filter(release => release.kind === kind);
  history.replaceChildren(...rows.map(releaseEntry));
  if (!rows.length) history.append(el('p', records.length ? 'Nenhuma publicação neste filtro.' : 'Nenhuma atualização publicada ainda.', 'empty catalog-empty'));
}

filters.addEventListener('click', event => {
  const selected = event.target.closest('button[data-kind]');
  if (!selected) return;
  kind = selected.dataset.kind;
  for (const button of filters.querySelectorAll('button')) button.setAttribute('aria-pressed', String(button === selected));
  renderHistory();
});

async function render(append = false) {
  if (loading || (append && !nextBefore)) return;
  loading = true;
  more.disabled = true;
  more.textContent = 'Consultando…';
  if (!append) featured.setAttribute('aria-busy', 'true');
  history.setAttribute('aria-busy', 'true');
  try {
    const data = await api('/api/v1/releases' + (append ? '?before=' + nextBefore : ''));
    if (!Array.isArray(data.releases)) throw new Error('Histórico indisponível.');
    const rows = data.releases.filter(row => row && typeof row.title === 'string' && ['apk', 'content'].includes(row.kind));
    records = [...new Map([...(append ? records : []), ...rows].map(row => [row.revision, row])).values()];
    nextBefore = data.nextBefore ?? null;
    const apk = data.latestApk;
    featured.replaceChildren();
    if (apk) {
      featured.append(el('p', apk.versionName ? `Versão ${apk.versionName}` : apk.title, 'ticket-title'));
      const date = stamp(apk.createdAt);
      if (date) featured.append(el('p', `Publicada em ${date}`, 'muted'));
      featured.append(el('span', 'Atualização pelo app', 'badge good'));
    } else {
      featured.append(el('p', 'Aguardando primeira versão', 'ticket-title'), el('p', 'Quando uma versão for publicada, ela aparece no histórico e chega pelo app.', 'muted'));
    }
    filters.hidden = !records.length;
    renderHistory();
  } catch {
    if (append) {
      more.textContent = 'Não foi possível carregar. Tentar novamente';
      return;
    }
    nextBefore = null;
    filters.hidden = true;
    featured.replaceChildren(el('p', 'Status indisponível', 'ticket-title'), el('p', 'Tente consultar as versões de novo.', 'muted'));
    const retry = el('button', 'Tentar de novo', 'button secondary');
    retry.addEventListener('click', () => {
      retry.disabled = true;
      retry.textContent = 'Consultando…';
      render();
    });
    const card = el('div', '', 'card stack');
    card.append(el('p', 'Não foi possível carregar o histórico.', 'muted'), retry);
    history.replaceChildren(card);
  } finally {
    featured.setAttribute('aria-busy', 'false');
    history.setAttribute('aria-busy', 'false');
    loading = false;
    more.hidden = !nextBefore;
    more.disabled = false;
    if (more.textContent === 'Consultando…') more.textContent = 'Carregar versões anteriores';
  }
}

more.addEventListener('click', () => render(true));
render();
