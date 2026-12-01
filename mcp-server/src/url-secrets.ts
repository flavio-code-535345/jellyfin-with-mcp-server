// Credentials inside addresses. Debrid resolve links, Stremio addon manifest URLs, IPTV
// streams and webhooks carry API keys, passwords or encoded settings in the user name,
// the path or the query. Only those parts are masked: the host and the rest of the path
// stay readable, so an address can still be used to find a fault.

/** A masked value: "****", or the first and last four characters around "…". */
const PLACEHOLDER = /^(?:\*{4}|[^…/]{4}…[^…/]{4})$/;

export function isMaskPlaceholder(value: string): boolean {
  return PLACEHOLDER.test(value);
}

/** Masks one part of an address. Short values are hidden completely. */
function maskPart(value: string): string {
  if (isMaskPlaceholder(value)) return value;
  return value.length >= 20 ? `${value.slice(0, 4)}…${value.slice(-4)}` : '****';
}

const DEBRID_SERVICES = new Set([
  'alldebrid', 'debrider', 'debridlink', 'easydebrid', 'offcloud', 'pikpak', 'premiumize', 'putio', 'realdebrid', 'torbox',
]);
const PASSWORD_NAMES = /^(?:pass|passwd|pwd)$|password$/;
const SECRET_NAMES = /^(?:key|auth|authkey|passkey|torrent_pass|rsskey|sig|signature|jwt|sessionid)$|(?:token|secret|api[_-]?key)$/;

/** Runs of text that can be an address: no spaces, quotes, angle brackets or backslashes. */
const CANDIDATE = /[^\s"'`<>\\]+/g;
const SCHEME = /[a-z][a-z0-9+.-]*(?::|%3a)(?:\/\/|%2f%2f)/i;
/** An address written without a scheme: "host.example/…". */
const BARE_HOST = /^(?:[\w.-]+=)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:\/|%2f)/i;

/** What separates the parts of a path and query, also when the address is percent-encoded. */
const SEPARATORS = /(\/|\?|&|#|%2f|%3f|%26|%23)/i;
const QUERY_START = /^(?:\?|#|%3f|%23)$/i;

export interface Candidate {
  /** Punctuation or text before the address, such as "url(". */
  lead: string;
  address: string;
  /** Punctuation after the address that belongs to the sentence around it. */
  trail: string;
}

function splitCandidate(token: string): Candidate {
  const trail = /[).,;:!\]}]*$/.exec(token)?.[0] ?? '';
  const body = token.slice(0, token.length - trail.length);
  const scheme = SCHEME.exec(body);
  const start = scheme ? scheme.index : (/^[([{]*/.exec(body)?.[0].length ?? 0);
  return { lead: body.slice(0, start), address: body.slice(start), trail };
}

/** Calls `replace` for every address-like run of text and puts its result in its place. */
export function replaceAddresses(text: string, replace: (address: string) => string): string {
  return text.replace(CANDIDATE, (token) => {
    if (!/[/?]|%2f/i.test(token)) return token;
    const { lead, address, trail } = splitCandidate(token);
    // Inline data (images and fonts in CSS) is not an address.
    if (/^data:/i.test(address) || /\bdata:[\w.+/-]*[;,]/i.test(lead + address)) return token;
    return `${lead}${replace(address)}${trail}`;
  });
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Words joined by separators, like "jellyfin-plugin-mediabar", "10.11" or "Season2". */
function isSlug(value: string): boolean {
  return value.split(/[-_.]|%20/).every((piece) => /^(?:[a-z]*\d{0,4}|v\d+)$/i.test(piece));
}

/** Long and random-looking: mixed case and digits that change all the time, as base64 does. */
function isRandomBlob(value: string): boolean {
  if (value.length < 32 || !/^[\w+=~%-]+$/.test(value) || value.includes('%20') || isSlug(value)) return false;
  if (!/[a-z]/.test(value) || !/[A-Z]/.test(value) || !/\d/.test(value)) return false;
  const kinds = [...value.replace(/%[0-9a-f]{2}|[^a-z0-9]/gi, '')].map((char) => (/\d/.test(char) ? 0 : /[a-z]/.test(char) ? 1 : 2));
  const changes = kinds.filter((kind, index) => index > 0 && kind !== kinds[index - 1]).length;
  return changes >= kinds.length * 0.3;
}

/** Encoded settings or a token, whatever the address is. */
function isEncodedBlob(value: string): boolean {
  if (value.length >= 20 && /^(?:eyJ|%7b|\{)/i.test(value)) return true;
  return isRandomBlob(value);
}

/** "providers=yts|torbox=…": the settings Torrentio-style addons put in the path. */
function isSettingsList(value: string): boolean {
  return value.split(/\||%7c/i).every((setting) => /^[a-z_]{2,24}(?:=|%3d)(?!=|%3d)./i.test(setting));
}

/** A path part of a Stremio addon address that is not a plain route name. */
function isAddonSecret(value: string): boolean {
  if (isSettingsList(value)) return false;
  if (isEncodedBlob(value) || /^eyJ.{9}/.test(value) || /^[{[].{7}/.test(decode(value))) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return true;
  if (value.length >= 32 && !/[-_.]|%20/.test(value)) return true;
  if (value.length < 16 || isSlug(value)) return false;
  return (/[a-z]/i.test(value) && /\d/.test(value)) || /[=|]|%3d|%7c/i.test(value);
}

/** Masks secret values in "name=value" settings and query parameters. */
function maskSettings(part: string): string {
  return part
    .split(/(\||%7c)/i)
    .map((setting) => {
      const match = /^(.*?)(=|%3d)(.+)$/i.exec(setting);
      if (!match) return setting;
      const [, rawName = '', equals = '', value = ''] = match;
      const name = rawName.toLowerCase().replace(/^.*(?:;|%3b)/, '');
      if (isMaskPlaceholder(value)) return setting;
      if (PASSWORD_NAMES.test(name)) return `${rawName}${equals}****`;
      if (DEBRID_SERVICES.has(name) || SECRET_NAMES.test(name) || /^eyJ.{17}/.test(value)) return `${rawName}${equals}${maskPart(value)}`;
      return setting;
    })
    .join('');
}

interface Segment {
  /** Index in the split address, where text and separators alternate. */
  at: number;
  text: string;
}

/** The positions in the path that hold a credential, with the mask for each. */
function pathMasks(path: Segment[], host: string, isUrl: boolean): Map<number, string> {
  const masks = new Map<number, string>();
  const lower = path.map((segment) => segment.text.toLowerCase());
  const mask = (index: number, masked?: string): void => {
    const segment = path[index];
    if (segment && segment.text) masks.set(segment.at, masked ?? maskPart(segment.text));
  };

  path.forEach((segment, index) => {
    // Debrid links: …/resolve/<service>/<api key>/<info hash>/…
    const service = lower[index - 1] ?? '';
    if (lower[index - 2] === 'resolve' && (DEBRID_SERVICES.has(service) || /torrentio|strem/i.test(host))) {
      if (!/^(?:null|undefined)$/i.test(segment.text)) mask(index);
    }
    if (/^bot\d+(?::|%3a)/i.test(segment.text)) mask(index);
    if (isUrl && isEncodedBlob(segment.text)) mask(index);
  });

  // Webhooks: the last parts of the address are the credential.
  if (/(?:^|\.)discord(?:app)?\.com$/i.test(host)) {
    const hook = lower.indexOf('webhooks');
    if (hook >= 0) mask(hook + 2);
  }
  if (/^hooks\.slack\.com$/i.test(host)) {
    const services = lower.indexOf('services');
    if (services >= 0) for (let index = services + 1; index < path.length; index += 1) mask(index);
  }

  // IPTV (Xtream) streams: …/live/<user>/<password>/<number>.ts
  const stream = lower.findIndex((text) => /^\d+\.(?:ts|m3u8|mkv|mp4|avi)$/.test(text));
  if (isUrl && stream >= 3 && /^(?:live|movie|series|timeshift)$/.test(lower[stream - 3] ?? '')) {
    mask(stream - 2);
    mask(stream - 1, '****');
  }

  // Stremio addons keep settings and keys in front of the route: …/<settings>/manifest.json
  const route = lower.findIndex(
    (text, index) =>
      text === 'manifest.json' ||
      (/^(?:stream|catalog|meta|subtitles|addon_catalog)$/.test(text) && /^(?:movie|series|channel|tv|anime|events|other)$/.test(lower[index + 1] ?? '')) ||
      (text === 'configure' && index === lower.length - 1),
  );
  const stremio = lower.indexOf('stremio');
  if ((route >= 0 && (isUrl || stremio >= 0)) || stremio >= 0) {
    // Without a route (a base address), only what follows "stremio" belongs to the addon.
    const from = route >= 0 ? 0 : stremio + 1;
    const to = route >= 0 ? route : path.length;
    for (let index = from; index < to; index += 1) {
      if (isAddonSecret(path[index]?.text ?? '')) mask(index);
    }
  }
  return masks;
}

/** Masks the credentials in one address (or path) and leaves the rest as it is. */
export function maskAddress(address: string): string {
  const scheme = SCHEME.exec(address);
  const prefix = scheme && scheme.index === 0 ? scheme[0] : '';
  const parts = address.slice(prefix.length).split(SEPARATORS);
  const isUrl = prefix !== '' || BARE_HOST.test(address);
  const out = [...parts];

  let host = '';
  if (isUrl) {
    const authority = parts[0] ?? '';
    const at = authority.lastIndexOf('@');
    host = authority.slice(at + 1).replace(/:\d+$/, '');
    if (prefix && at > 0) {
      const userInfo = authority.slice(0, at);
      const colon = userInfo.search(/:|%3a/i);
      const masked = colon < 0 ? maskPart(userInfo) : `${userInfo.slice(0, colon)}:****`;
      out[0] = `${masked}${authority.slice(at)}`;
    }
  }
  // A percent-encoded or nested address ("…/proxy/https%3A%2F%2Fhost/…") names its host later.
  if (/torrentio|strem\.fun/i.test(address)) host ||= 'torrentio';

  const path: Segment[] = [];
  let inQuery = false;
  for (let at = isUrl ? 2 : 0; at < parts.length; at += 2) {
    if (QUERY_START.test(parts[at - 1] ?? '')) inQuery = true;
    if (!inQuery) path.push({ at, text: parts[at] ?? '' });
    out[at] = maskSettings(parts[at] ?? '');
  }
  for (const [at, masked] of pathMasks(path, host, isUrl)) out[at] = masked;

  return prefix + out.join('');
}

export function maskAddresses(text: string): string {
  return replaceAddresses(text, maskAddress);
}

/** Whether an address holds a mask where a credential belongs, as copied from tool output. */
export function hasMaskedPart(address: string): boolean {
  const plain = address.replace(/%e2%80%a6/gi, '…').replace(/%2a/gi, '*');
  const looksLikeAddress = SCHEME.test(plain) || BARE_HOST.test(plain) || /\?|(?:resolve|stremio)\//i.test(plain);
  if (!looksLikeAddress) return false;
  return plain.split(/[/?#&|=@:]|%2f|%7c|%3d|%3f|%26|%23|%40|%3a/i).some(isMaskPlaceholder);
}
