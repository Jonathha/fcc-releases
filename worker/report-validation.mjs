import { assert, digest, enc, HttpError } from "./policy.mjs";

export const MAX_MESSAGE_GRAPHEMES = 1000;
export const MAX_ERROR_LINES = 2000;
export const MAX_ERROR_CHARS = 10_000;
export const DAILY_REPORT_LIMIT = 3;

const graphemeSegmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
const brtDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Sao_Paulo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const brtTimeFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Sao_Paulo",
  hourCycle: "h23",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

// Disallow C0 controls except \t (0x09), \n (0x0a), \r (0x0d) and disallow DEL (0x7f).
const DISALLOWED_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;

// Unicode emoji detection on each complete grapheme cluster.
// Note: typographic text-default symbols such as ©, ®, ™, •, →, ✓, ℹ, ↩, digits 0-9, # and *
// remain allowed unless explicitly promoted to emoji with U+FE0F (or U+20E3 keycap).
const RE_EMOJI_PRES = /\p{Emoji_Presentation}/u;
const RE_VS16_EMOJI = /\uFE0F/u;
const RE_EMOJI_OR_EXT_PICT = /[\p{Emoji}\p{Extended_Pictographic}]/u;
const RE_KEYCAP = /^[0-9#*]\uFE0F?\u20E3$/u;
const RE_REGIONAL_INDICATOR = /[\u{1F1E6}-\u{1F1FF}]/u;
const RE_SKIN_TONE = /[\u{1F3FB}-\u{1F3FF}]/u;
const RE_TAG_CHARS = /[\u{E0020}-\u{E007F}]/u;
const RE_SMP_EMOJI = /\p{Emoji}/u;
const RE_SMP_RANGE = /[\u{1F000}-\u{1FAFF}]/u;
const RE_BMP_PICTOGRAPH = /[\u2600-\u27BF]/u;
const RE_EXT_PICT = /\p{Extended_Pictographic}/u;

export function hasUnpairedSurrogates(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xDC00 && next <= 0xDFFF)) return true;
      i++;
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      return true;
    }
  }
  return false;
}

export function segmentGraphemes(text) {
  if (!text) return [];
  const list = [];
  for (const part of graphemeSegmenter.segment(text)) list.push(part.segment);
  return list;
}

export function countGraphemes(text) {
  if (!text) return 0;
  let count = 0;
  for (const _ of graphemeSegmenter.segment(text)) count++;
  return count;
}

export function isEmojiGrapheme(cluster) {
  if (!cluster) return false;
  if (RE_EMOJI_PRES.test(cluster)) return true;
  if (RE_VS16_EMOJI.test(cluster) && RE_EMOJI_OR_EXT_PICT.test(cluster)) return true;
  if (RE_KEYCAP.test(cluster)) return true;
  if (RE_REGIONAL_INDICATOR.test(cluster)) return true;
  if (RE_SKIN_TONE.test(cluster)) return true;
  if (RE_TAG_CHARS.test(cluster)) return true;
  if (RE_SMP_RANGE.test(cluster) && RE_SMP_EMOJI.test(cluster)) return true;
  if (RE_BMP_PICTOGRAPH.test(cluster) && RE_EXT_PICT.test(cluster) && RE_SMP_EMOJI.test(cluster)) return true;
  return false;
}

export function containsEmoji(text) {
  if (!text) return false;
  for (const part of graphemeSegmenter.segment(text)) {
    if (isEmojiGrapheme(part.segment)) return true;
  }
  return false;
}

export function countLines(text) {
  if (!text) return 0;
  return text.split(/\r\n|\r|\n/).length;
}

export function brtDay(ms) {
  return brtDateFormatter.format(new Date(ms));
}

export function secondsUntilBrtMidnight(ms) {
  const parts = {};
  for (const part of brtTimeFormatter.formatToParts(new Date(ms))) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  const elapsed = (parts.hour || 0) * 3600 + (parts.minute || 0) * 60 + (parts.second || 0);
  const remaining = 86_400 - elapsed;
  return Math.max(1, remaining);
}

export function validateOptionalTextField(value, fieldName, maxLength) {
  assert(typeof value === "string", 400, `${fieldName} inválido.`);
  assert(!hasUnpairedSurrogates(value), 400, `${fieldName} contém Unicode inválido.`);
  assert(!DISALLOWED_CONTROL_RE.test(value), 400, `${fieldName} contém caracteres de controle inválidos.`);
  if (maxLength !== undefined) assert(value.length <= maxLength, 400, `${fieldName} excede o tamanho máximo.`);
  return value;
}

export function validateMessage(rawMessage) {
  const message = validateOptionalTextField(rawMessage, "Mensagem");
  if (containsEmoji(message)) {
    throw new HttpError(400, "A mensagem não pode conter emojis.", undefined, "EMOJI_NOT_ALLOWED");
  }
  const graphemes = countGraphemes(message);
  if (graphemes > MAX_MESSAGE_GRAPHEMES) {
    throw new HttpError(400, `A mensagem não pode ultrapassar ${MAX_MESSAGE_GRAPHEMES} caracteres.`, undefined, "MESSAGE_TOO_LONG");
  }
  return { message, graphemes };
}

export function validateErrorLogs(rawLogs) {
  const errorLogs = validateOptionalTextField(rawLogs, "Logs de erros");
  const lines = countLines(errorLogs);
  const chars = errorLogs.length;
  if (lines > MAX_ERROR_LINES || chars > MAX_ERROR_CHARS) {
    throw new HttpError(400, `Logs de erros excedem o limite de ${MAX_ERROR_LINES} linhas ou ${MAX_ERROR_CHARS} caracteres.`, undefined, "ERROR_LOGS_TOO_LARGE");
  }
  return { errorLogs, lines, chars };
}

export function validateScreenLogs(rawLogs) {
  const screenLogs = validateOptionalTextField(rawLogs, "Logs de tela");
  return {
    screenLogs,
    lines: countLines(screenLogs),
    chars: screenLogs.length,
  };
}

export async function reportPayloadHash(fields) {
  const parts = [
    fields.manufacturer,
    fields.model,
    fields.androidVersion,
    String(fields.androidSdk),
    fields.appVersion,
    fields.message,
    fields.errorLogs,
    fields.screenLogs,
  ];
  const canonical = parts.map(part => `${enc.encode(part).byteLength}:${part}`).join("\n");
  return digest(enc.encode(canonical));
}
