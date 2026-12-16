import { assert, HttpError, int, queryInt, string } from "./policy.mjs";
import { verifyDeviceRequest } from "./presence.mjs";
import {
  brtDay,
  DAILY_REPORT_LIMIT,
  reportPayloadHash,
  secondsUntilBrtMidnight,
  validateErrorLogs,
  validateMessage,
  validateScreenLogs,
} from "./report-validation.mjs";

const REQUEST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REPORTS_PAGE_DEFAULT = 20;
const REPORTS_PAGE_MAX = 50;

function errorSummaryFromText(errorLogs, errorLines) {
  if (!errorLogs) return "";
  const trimmed = errorLogs.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      const entry = Array.isArray(parsed.entries) && parsed.entries.length > 0
        ? parsed.entries[parsed.entries.length - 1]
        : (Array.isArray(parsed.fccErrors) && parsed.fccErrors.length > 0
          ? parsed.fccErrors[parsed.fccErrors.length - 1]
          : null);
      if (typeof entry === "string") {
        return entry.replace(/\s+/g, " ").trim().slice(0, 180);
      }
      if (entry && typeof entry === "object") {
        const parts = [entry.source, entry.message || entry.kind || entry.code, entry.detail]
          .filter(v => typeof v === "string" && v.trim())
          .map(v => v.trim());
        if (parts.length) return parts.join(" · ").replace(/\s+/g, " ").slice(0, 180);
      }
    } catch {
      // Fall back to first non-empty line below when JSON preview parsing fails.
    }
  }
  const lines = trimmed.split(/\r\n|\r|\n/).map(line => line.trim()).filter(Boolean);
  if (!lines.length) return "";
  const interesting = [...lines].reverse().find(line => /(?:ERROR|FATAL|CRASH|Exception|Error|fail)/i.test(line)) ?? lines[lines.length - 1];
  return interesting.replace(/\s+/g, " ").slice(0, 180);
}

function escapeLike(term) {
  return term.replace(/[\\%_]/g, ch => "\\" + ch);
}

function formatReportMetadata(row) {
  return {
    id: row.id,
    deviceId: row.device_id,
    brtDay: row.brt_day,
    receivedAt: row.received_at,
    manufacturer: row.manufacturer,
    model: row.model,
    androidVersion: row.android_version,
    androidSdk: row.android_sdk,
    appVersion: row.app_version,
    appCode: row.app_code,
    message: row.message,
    messageGraphemes: row.message_graphemes,
    hasErrors: row.error_chars > 0,
    errorSummary: row.error_summary ?? errorSummaryFromText(row.error_logs ?? "", row.error_lines),
    errorLines: row.error_lines,
    errorChars: row.error_chars,
    screenLines: row.screen_lines,
    screenChars: row.screen_chars,
  };
}

export async function submitProblemReport(env, body, fetcher) {
  assert(body && typeof body === "object" && !Array.isArray(body), 400, "Corpo inválido.");
  const requestIdRaw = body.requestId;
  assert(typeof requestIdRaw === "string" && REQUEST_ID_RE.test(requestIdRaw), 400, "Identificador da requisição inválido.");
  const requestId = requestIdRaw.toLowerCase();

  const manufacturer = string(body.manufacturer ?? "", 1, 64);
  const model = string(body.model ?? "", 1, 64);
  const androidVersion = string(body.androidVersion ?? "", 1, 32);
  const androidSdk = int(body.androidSdk, 24, 100);
  const appVersion = string(body.appVersion ?? "", 1, 64);

  const { message, graphemes } = validateMessage(body.message ?? "");
  const { errorLogs, lines: errorLines, chars: errorChars } = validateErrorLogs(body.errorLogs ?? "");
  const { screenLogs, lines: screenLines, chars: screenChars } = validateScreenLogs(body.screenLogs ?? "");

  const payloadHash = await reportPayloadHash({
    manufacturer,
    model,
    androidVersion,
    androidSdk,
    appVersion,
    message,
    errorLogs,
    screenLogs,
  });

  const { id, code, hash, now, stamp, key, expires, attested } = await verifyDeviceRequest(
    env,
    body,
    fetcher,
    async (identity, t) => `fcc-report-v1:${identity}:${t}:${requestId}:${payloadHash}`,
  );

  const db = env.DB;
  if (attested) {
    await db.prepare(`INSERT INTO devices(id,code,hash,public_key,seen,signed,expires) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET code=excluded.code,hash=excluded.hash,public_key=excluded.public_key,
      seen=max(devices.seen,excluded.seen),signed=max(devices.signed,excluded.signed),expires=excluded.expires`)
      .bind(id, code, hash, key, now, stamp, expires).run();
  }

  const existing = await db.prepare(
    "SELECT id, received_at, brt_day FROM problem_reports WHERE device_id=? AND request_id=?"
  ).bind(id, requestId).first();
  if (existing) {
    return {
      ok: true,
      accepted: true,
      duplicate: true,
      reportId: `FCC-${existing.id}`,
      id: existing.id,
      receivedAt: existing.received_at,
      brtDay: existing.brt_day,
    };
  }

  const day = brtDay(now);
  const inserted = await db.prepare(`
    INSERT INTO problem_reports(
      device_id, request_id, brt_day, received_at,
      manufacturer, model, android_version, android_sdk,
      app_version, app_code, app_hash,
      message, message_graphemes,
      error_logs, error_lines, error_chars,
      screen_logs, screen_lines, screen_chars
    )
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    FROM (SELECT 1)
    WHERE (SELECT count(*) FROM problem_reports WHERE device_id=? AND brt_day=?) < ?
    ON CONFLICT(device_id, request_id) DO NOTHING
    RETURNING id, received_at, brt_day
  `).bind(
    id, requestId, day, now,
    manufacturer, model, androidVersion, androidSdk,
    appVersion, code, hash,
    message, graphemes,
    errorLogs, errorLines, errorChars,
    screenLogs, screenLines, screenChars,
    id, day, DAILY_REPORT_LIMIT,
  ).first();

  if (inserted) {
    return {
      ok: true,
      accepted: true,
      reportId: `FCC-${inserted.id}`,
      id: inserted.id,
      receivedAt: inserted.received_at,
      brtDay: inserted.brt_day,
    };
  }

  const concurrent = await db.prepare(
    "SELECT id, received_at, brt_day FROM problem_reports WHERE device_id=? AND request_id=?"
  ).bind(id, requestId).first();
  if (concurrent) {
    return {
      ok: true,
      accepted: true,
      duplicate: true,
      reportId: `FCC-${concurrent.id}`,
      id: concurrent.id,
      receivedAt: concurrent.received_at,
      brtDay: concurrent.brt_day,
    };
  }

  throw new HttpError(
    429,
    "Limite diário de 3 relatórios atingido para este dispositivo hoje. Tente novamente após a meia-noite (horário de Brasília).",
    secondsUntilBrtMidnight(now),
    "DAILY_LIMIT_REACHED",
  );
}

export async function listReports(db, params = new URLSearchParams()) {
  const limitRaw = params.get("limit");
  const limit = limitRaw ? queryInt(limitRaw, 1) : REPORTS_PAGE_DEFAULT;
  const pageSize = Math.min(limit, REPORTS_PAGE_MAX);

  const qRaw = (params.get("q") ?? "").trim();
  assert(qRaw.length <= 120, 400, "Busca muito longa.");

  const beforeRaw = params.get("before");
  let beforeTime = null;
  let beforeId = null;
  if (beforeRaw !== null && beforeRaw !== "") {
    const match = /^(\d+):(\d+)$/.exec(beforeRaw);
    assert(match, 400, "Cursor inválido.");
    beforeTime = Number(match[1]);
    beforeId = Number(match[2]);
    assert(Number.isSafeInteger(beforeTime) && beforeTime >= 0 && Number.isSafeInteger(beforeId) && beforeId >= 1, 400, "Cursor inválido.");
  }

  const filters = [];
  const filterArgs = [];
  if (qRaw) {
    const pattern = `%${escapeLike(qRaw)}%`;
    filters.push(`(
      device_id LIKE ? ESCAPE '\\' OR
      manufacturer LIKE ? ESCAPE '\\' OR
      model LIKE ? ESCAPE '\\' OR
      app_version LIKE ? ESCAPE '\\' OR
      message LIKE ? ESCAPE '\\' OR
      error_logs LIKE ? ESCAPE '\\'
    )`);
    filterArgs.push(pattern, pattern, pattern, pattern, pattern, pattern);
  }

  const baseWhere = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
  const pageFilters = [...filters];
  const pageArgs = [...filterArgs];
  if (beforeTime !== null) {
    pageFilters.push("(received_at < ? OR (received_at = ? AND id < ?))");
    pageArgs.push(beforeTime, beforeTime, beforeId);
  }
  const pageWhere = pageFilters.length ? `WHERE ${pageFilters.join(" AND ")}` : "";

  const [countRow, listResult] = await db.batch([
    db.prepare(`SELECT count(*) AS total FROM problem_reports ${baseWhere}`).bind(...filterArgs),
    db.prepare(`
      SELECT id, device_id, brt_day, received_at, manufacturer, model, android_version, android_sdk,
             app_version, app_code, message, message_graphemes,
             error_logs, error_lines, error_chars, screen_lines, screen_chars
      FROM problem_reports
      ${pageWhere}
      ORDER BY received_at DESC, id DESC
      LIMIT ?
    `).bind(...pageArgs, pageSize + 1),
  ]);

  const rows = listResult.results ?? [];
  const hasMore = rows.length > pageSize;
  const sliced = rows.slice(0, pageSize);
  const reports = sliced.map(row => formatReportMetadata({
    ...row,
    error_summary: errorSummaryFromText(row.error_logs, row.error_lines),
  }));
  const tail = sliced.at(-1);
  return {
    reports,
    nextBefore: hasMore && tail ? `${tail.received_at}:${tail.id}` : null,
    totalCount: countRow.results?.[0]?.total ?? 0,
  };
}

export async function getReport(db, id) {
  const reportId = int(id, 1);
  const row = await db.prepare(`
    SELECT id, device_id, brt_day, received_at, manufacturer, model, android_version, android_sdk,
           app_version, app_code, app_hash, message, message_graphemes,
           error_logs, error_lines, error_chars, screen_logs, screen_lines, screen_chars
    FROM problem_reports
    WHERE id = ?
  `).bind(reportId).first();
  assert(row, 404, "Relatório não encontrado.");
  return {
    ...formatReportMetadata(row),
    appHash: row.app_hash,
    errorLogs: row.error_logs,
    screenLogs: row.screen_logs,
  };
}

export async function downloadReportLogs(db, id, type) {
  const reportId = int(id, 1);
  assert(type === "errors" || type === "screen", 400, "Tipo de log inválido.");
  const column = type === "errors" ? "error_logs" : "screen_logs";
  const row = await db.prepare(`SELECT id, ${column} AS content FROM problem_reports WHERE id = ?`).bind(reportId).first();
  assert(row, 404, "Relatório não encontrado.");
  const label = type === "errors" ? "erros" : "tela";
  return {
    filename: `relatorio-${row.id}-${label}.txt`,
    content: row.content ?? "",
  };
}
