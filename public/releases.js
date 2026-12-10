import { api, el, stamp, updateBadge, verifiedDownload } from '/common.js';

const featured = document.querySelector('#featured');
const history = document.querySelector('#public-releases');

function download(url, primary = false) {
  const anchor = el('a', 'Baixar APK', primary ? 'button primary' : 'button secondary');
  anchor.href = url;
  return anchor;
}

function releaseEntry(release) {
  const row = el('article', '', 'history-row');
  const details = el('div');
  const meta = el('div', '', 'history-meta');
  meta.append(el('span', updateBadge(release), 'badge neutral'));
  if (release.kind === 'apk' && release.versionName) meta.append(el('span', `Versão ${release.versionName}`));
  const date = stamp(release.createdAt);
  if (date) meta.append(el('span', date, 'muted'));
  details.append(meta, el('h3', release.title));
  if (release.notes) details.append(el('p', release.notes, 'history-note'));
  row.append(details);
  const url = release.kind === 'apk' ? verifiedDownload(release.url) : null;
  if (url) row.append(download(url));
  return row;
}

async function render() {
  featured.setAttribute('aria-busy', 'true');
  history.setAttribute('aria-busy', 'true');
  try {
    const data = await api('/api/v1/releases');
    if (!Array.isArray(data.releases)) throw new Error('Histórico indisponível.');
    const updates = data.releases.filter(row => row && typeof row.title === 'string');
    const apk = updates.filter(row => row.kind === 'apk' && verifiedDownload(row.url))
      .sort((a, b) => b.versionCode - a.versionCode)[0];
    featured.replaceChildren();
    if (apk) {
      featured.append(download(verifiedDownload(apk.url), true));
      if (apk.versionName) featured.append(el('span', `Versão ${apk.versionName}`, 'muted'));
    } else {
      featured.append(el('p', 'Nenhum APK publicado por enquanto.', 'muted'));
    }
    history.replaceChildren(...updates.map(releaseEntry));
    if (!updates.length) history.append(el('p', 'As atualizações publicadas aparecem aqui.', 'empty'));
  } catch {
    featured.replaceChildren(el('p', 'Download indisponível no momento.', 'muted'));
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
  }
}

render();
