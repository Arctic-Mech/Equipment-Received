/**
 * Just enough of Firestore's REST API for the notification worker.
 *
 * Copied from the Fantasy Contests site (worker/src/firestore.ts); only the project, the key
 * and the TypeScript annotations changed.
 *
 * The Firebase SDK is far heavier than a Cloudflare Worker's CPU allowance
 * wants, and this needs four things: read a document, write some fields of it,
 * delete some fields of it, and do so only if nobody changed it meanwhile.
 * The database rules are open (see firestore.rules), so the web API key — the same one
 * app.js already ships to every browser — is all the access needed.
 */
const PROJECT = 'equipment-received';
const API_KEY = 'AIzaSyBwf2lyLcJWz8qfuEHn76-tIbOm117Tltg';
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;

/* ------------------------------------------------------------- the codec -- */

function decode(value) {
  if ('nullValue' in value) return null;
  if ('booleanValue' in value) return value.booleanValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('stringValue' in value) return value.stringValue;
  if ('timestampValue' in value) return value.timestampValue;
  if ('arrayValue' in value) {
    return (value.arrayValue.values ?? []).map(decode);
  }
  if ('mapValue' in value) return decodeFields(value.mapValue.fields ?? {});
  return null;
}

export function decodeFields(fields) {
  const out = {};
  for (const [key, value] of Object.entries(fields)) out[key] = decode(value);
  return out;
}

function encode(value) {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  if (typeof value === 'string') return { stringValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encode) } };
  const fields = {};
  for (const [key, inner] of Object.entries(value)) {
    if (inner !== undefined) fields[key] = encode(inner);
  }
  return { mapValue: { fields } };
}

/** Field-path segments that are not plain identifiers must be back-quoted. */
function quote(segment) {
  return /^[A-Za-z_][A-Za-z_0-9]*$/.test(segment) ? segment : '`' + segment.replace(/[`\\]/g, (c) => '\\' + c) + '`';
}

/* ------------------------------------------------------------- reading -- */

/** Resolves to { data, updateTime }; updateTime is absent when the document does not exist yet. */
export async function getDoc(path) {
  const response = await fetch(`${BASE}/${path}?key=${API_KEY}`);
  if (response.status === 404) return { data: {} };
  if (!response.ok) throw new Error(`firestore get ${path}: ${response.status}`);
  const body = await response.json();
  return { data: decodeFields(body.fields ?? {}), updateTime: body.updateTime };
}

/* ------------------------------------------------------------- writing -- */

export const DELETE = Symbol('delete');
/* A change is [path into the document, value] — or [path, DELETE]. */

export class PreconditionFailed extends Error {}

/**
 * Write some fields of a document, leaving the rest alone. With `ifUpdateTime`
 * the write only happens if the document is unchanged since it was read —
 * which is how a message is claimed by exactly one sender.
 */
export async function patchDoc(path, changes, ifUpdateTime) {
  if (changes.length === 0) return;
  const document = {};
  const mask = [];
  for (const [segments, value] of changes) {
    mask.push(segments.map(quote).join('.'));
    if (value === DELETE) continue; // in the mask, absent from the body: deleted
    let node = document;
    segments.forEach((segment, index) => {
      if (index === segments.length - 1) node[segment] = value;
      else node = node[segment] = node[segment] ?? {};
    });
  }
  const params = new URLSearchParams({ key: API_KEY });
  for (const field of mask) params.append('updateMask.fieldPaths', field);
  if (ifUpdateTime) params.set('currentDocument.updateTime', ifUpdateTime);
  const response = await fetch(`${BASE}/${path}?${params}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: encode(document).mapValue.fields }),
  });
  if (response.ok) return;
  const text = await response.text();
  if (ifUpdateTime && (response.status === 409 || /FAILED_PRECONDITION|ABORTED/.test(text))) {
    throw new PreconditionFailed(text);
  }
  throw new Error(`firestore patch ${path}: ${response.status} ${text.slice(0, 200)}`);
}
