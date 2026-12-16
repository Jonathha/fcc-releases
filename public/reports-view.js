const timestampFormatter = new Intl.DateTimeFormat('pt-BR', {
  dateStyle: 'short',
  timeStyle: 'medium',
});

export function formatReportTimestamp(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return '';
  return timestampFormatter.format(new Date(value));
}

export function formatReportCount(value) {
  return Number(value ?? 0).toLocaleString('pt-BR');
}

export function buildReportCardModel(report) {
  const manufacturer = typeof report?.manufacturer === 'string' ? report.manufacturer.trim() : '';
  const model = typeof report?.model === 'string' ? report.model.trim() : '';
  const deviceName = [manufacturer, model].filter(Boolean).join(' ') || 'Dispositivo Android';
  const deviceId = typeof report?.deviceId === 'string' ? report.deviceId : '';
  const hasMessage = typeof report?.message === 'string' && report.message.length > 0;
  const errorChars = Number(report?.errorChars ?? 0);
  const errorLines = Number(report?.errorLines ?? 0);
  const screenChars = Number(report?.screenChars ?? 0);
  const screenLines = Number(report?.screenLines ?? 0);
  const hasErrors = Boolean(report?.hasErrors) || errorChars > 0;
  const errorSummary = typeof report?.errorSummary === 'string' && report.errorSummary.trim()
    ? report.errorSummary.trim()
    : null;

  return {
    id: report?.id,
    idLabel: `#${report?.id ?? ''}`,
    deviceName,
    deviceId,
    deviceIdShort: deviceId.slice(0, 12),
    receivedLabel: formatReportTimestamp(report?.receivedAt),
    brtDay: typeof report?.brtDay === 'string' ? report.brtDay : '',
    androidLabel: `Android ${report?.androidVersion || '?'} (SDK ${report?.androidSdk ?? '?'})`,
    appLabel: `FCC ${report?.appVersion || '?'} · código ${report?.appCode ?? '?'}`,
    message: hasMessage ? report.message : null,
    hasErrors,
    errorSummary,
    countsLabel:
      `Erros: ${formatReportCount(errorLines)} linhas (${formatReportCount(errorChars)} carac.) · ` +
      `Tela: ${formatReportCount(screenLines)} linhas (${formatReportCount(screenChars)} carac.)`,
  };
}

export function splitLogLines(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  return text.split(/\r\n|\r|\n/);
}

function readMeasuredHeight(measuredHeights, index, fallback) {
  if (!measuredHeights) return fallback;
  const raw = typeof measuredHeights.get === 'function'
    ? measuredHeights.get(index)
    : measuredHeights[index];
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

export function computeVirtualWindow({
  scrollTop = 0,
  viewportHeight = 400,
  totalLines = 0,
  measuredHeights = null,
  defaultLineHeight = 22,
  overscan = 15,
} = {}) {
  const count = Math.max(0, Number(totalLines) || 0);
  if (count === 0) {
    return {
      startIndex: 0,
      endIndex: 0,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      totalHeightPx: 0,
    };
  }

  const fallback = Math.max(12, Number(defaultLineHeight) || 22);
  const viewH = Math.max(1, Number(viewportHeight) || 400);
  const pad = Math.max(0, Number(overscan) || 0);
  const top = Math.max(0, Number(scrollTop) || 0);

  const offsets = new Float64Array(count + 1);
  for (let i = 0; i < count; i++) {
    offsets[i + 1] = offsets[i] + readMeasuredHeight(measuredHeights, i, fallback);
  }
  const totalHeightPx = offsets[count];
  const maxScroll = Math.max(0, totalHeightPx - viewH);
  const clampedTop = Math.min(top, maxScroll);
  const viewBottom = clampedTop + viewH;

  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1] <= clampedTop) lo = mid + 1;
    else hi = mid;
  }
  const visibleStart = lo;

  let endLo = visibleStart;
  let endHi = count;
  while (endLo < endHi) {
    const mid = (endLo + endHi) >>> 1;
    if (offsets[mid] < viewBottom) endLo = mid + 1;
    else endHi = mid;
  }
  const visibleEnd = endLo;

  const startIndex = Math.max(0, visibleStart - pad);
  const endIndex = Math.min(count, Math.max(visibleStart + 1, visibleEnd + pad));

  return {
    startIndex,
    endIndex,
    topSpacerPx: Math.round(offsets[startIndex]),
    bottomSpacerPx: Math.round(totalHeightPx - offsets[endIndex]),
    totalHeightPx: Math.round(totalHeightPx),
  };
}
