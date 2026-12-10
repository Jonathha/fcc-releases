export const el = (tag, text, classes) => {
  const node = document.createElement(tag);
  if (typeof text === 'string') node.textContent = text;
  if (classes) node.className = classes;
  return node;
};

export function stamp(raw) {
  const date = new Date(raw);
  if (!raw || Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat('pt-BR', { dateStyle: 'medium' }).format(date);
}

export async function api(path, options = {}) {
  let response;
  try {
    response = await fetch(path, {
      credentials: 'same-origin', redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout ? AbortSignal.timeout(14000) : undefined,
      ...options,
      headers: { Accept: 'application/json', ...options.headers },
    });
  } catch {
    throw new Error('Não foi possível acessar o servidor. Confira a conexão e tente de novo.');
  }
  if ((response.headers.get('content-type') || '').indexOf('application/json') < 0) {
    throw new Error(response.status === 401 || response.status === 403
      ? 'Seu acesso ao painel não foi confirmado. Recarregue e entre novamente.'
      : 'O servidor não retornou os dados esperados.');
  }
  const body = await response.json();
  if (!response.ok) {
    const reason = typeof body?.error === 'string' && body.error.length <= 220 ? body.error : '';
    const error = new Error(reason || 'Não foi possível concluir a operação.');
    error.status = response.status;
    throw error;
  }
  return body;
}

export function verifiedDownload(raw) {
  try {
    const link = new URL(raw);
    if (link.protocol !== 'https:' || link.hostname !== 'github.com' || link.username
      || link.password || link.port || link.search || link.hash) return null;
    const paths = link.pathname.split('/');
    if (paths.length !== 7 || paths[1].toLowerCase() !== 'jonathha'
      || paths[2] !== 'fcc-releases'
      || paths[3] !== 'releases' || paths[4] !== 'download' || !/^[\w.-]+$/.test(paths[5])
      || !/^[\w.-]+\.apk$/i.test(paths[6])) return null;
    return link.href;
  } catch {
    return null;
  }
}

export function updateBadge(update) {
  return update.kind === 'apk' ? 'APK' : update.mode === 'silent' ? 'Em segundo plano' : 'Com aviso';
}
