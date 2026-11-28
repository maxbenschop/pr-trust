/**
 * Reader for Vouch's `.td` trust list format (https://github.com/mitchellh/vouch):
 *
 *   # comment
 *   username
 *   platform:username
 *   -platform:denounced-user optional details
 *
 * Only GitHub entries are kept. Logins are compared case-insensitively, as GitHub does.
 */
export type VouchList = {
  vouched: ReadonlySet<string>;
  denounced: ReadonlySet<string>;
};

export const EMPTY_LIST: VouchList = { vouched: new Set(), denounced: new Set() };

export function normalizeLogin(login: string): string {
  return login.trim().replace(/^@/, "").toLowerCase();
}

/**
 * The GitHub login a list line is about, and whether it denounces it; null for a comment,
 * a blank line or another platform's entry.
 */
function parseEntry(rawLine: string): { login: string; denounced: boolean } | null {
  let line = rawLine.trim();
  if (line === "" || line.startsWith("#")) return null;

  let denounced = false;
  if (line.startsWith("-")) {
    denounced = true;
    line = line.slice(1).trim();
  } else if (line.startsWith("+")) {
    line = line.slice(1).trim();
  }

  const handle = line.split(/\s+/, 1)[0] ?? "";
  const colon = handle.indexOf(":");
  const platform = colon === -1 ? "github" : handle.slice(0, colon).toLowerCase();
  const login = normalizeLogin(colon === -1 ? handle : handle.slice(colon + 1));
  if (login === "" || (platform !== "github" && platform !== "github.com")) return null;
  return { login, denounced };
}

export function parseVouchFile(text: string): VouchList {
  const vouched = new Set<string>();
  const denounced = new Set<string>();

  for (const rawLine of text.split(/\r?\n/)) {
    const entry = parseEntry(rawLine);
    if (entry) (entry.denounced ? denounced : vouched).add(entry.login);
  }

  // If a login appears both ways, the denouncement wins.
  for (const login of denounced) vouched.delete(login);
  return { vouched, denounced };
}

/** A GitHub login: letters, digits and hyphens, not starting with a hyphen, at most 39 long. */
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;

export function isLogin(value: string): boolean {
  return LOGIN.test(value);
}

/** The header Vouch's `init-file` writes into a new list. */
export const NEW_VOUCH_FILE_HEADER = `# Vouched contributors for this project.
#
# See https://github.com/mitchellh/vouch for details.
#
# Syntax:
#   - One handle per line (without @), sorted alphabetically.
#   - Optional platform prefix: platform:username (e.g., github:user).
#   - Denounce with minus prefix: -username or -platform:username.
#   - Optional details after a space following the handle.
`;

export type AddVouchResult =
  | { result: "added"; text: string }
  | { result: "already-vouched" }
  | { result: "denounced" };

/**
 * Adds a vouch for `login` to a list's text (`null`: no list yet), the way Vouch's
 * `vouch add` writes it: the bare lowercased login on its own line, entries sorted
 * case-insensitively by username, a trailing newline.
 *
 * Unlike Vouch, which rewrites the whole file (comments to the top, every entry lowercased
 * and re-sorted), only the one line is inserted, so the diff is a single line. On a file
 * Vouch wrote, the result is the same. If the existing entries are not sorted, the line is
 * appended after the last entry instead. If every existing entry has the `github:` prefix,
 * the new one gets it too. A denounced login is never changed.
 */
export function addVouch(text: string | null, login: string): AddVouchResult {
  if (!isLogin(login)) throw new Error(`not a GitHub username: ${JSON.stringify(login)}`);
  const key = login.toLowerCase();
  if (text === null) return { result: "added", text: `${NEW_VOUCH_FILE_HEADER}${key}\n` };

  const list = parseVouchFile(text);
  if (list.denounced.has(key)) return { result: "denounced" };
  if (list.vouched.has(key)) return { result: "already-vouched" };

  return { result: "added", text: insertEntry(text, key, vouchEntry(text, login)) };
}

/**
 * Inserts `entry` (for the lowercased username `key`) the way `addVouch` does: before the
 * first entry sorting after it when the entries are sorted, else after the last entry.
 */
function insertEntry(text: string, key: string, entry: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop(); // the trailing newline

  // Every entry line and its username, whatever its platform, as Vouch sorts them.
  const entries: { index: number; username: string }[] = [];
  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return;
    const handle = line.replace(/^[-+]/, "").trim().split(/\s+/, 1)[0] ?? "";
    entries.push({ index, username: handle.slice(handle.indexOf(":") + 1).toLowerCase() });
  });

  let at: number;
  const sorted = entries.every((e, i) => i === 0 || entries[i - 1]!.username <= e.username);
  const after = entries.find((e) => e.username > key);
  if (entries.length === 0) at = lines.length;
  else if (sorted && after) at = after.index;
  else at = entries.at(-1)!.index + 1;

  lines.splice(at, 0, entry);
  return lines.join(eol) + eol;
}

/** Removes every GitHub line about `key`, vouch or denouncement; other lines stay as they are. */
function removeEntries(text: string, key: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const kept = text.split(/\r?\n/).filter((line) => parseEntry(line)?.login !== key);
  return kept.join(eol);
}

/**
 * A denouncement's details as written after the handle: one line of plain text, whitespace
 * collapsed, no control characters, at most 200 characters; null when nothing is left.
 */
export function cleanReason(reason: string | null | undefined): string | null {
  if (!reason) return null;
  const clean = reason.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim();
  if (clean === "") return null;
  return clean.length > 200 ? clean.slice(0, 200).trimEnd() : clean;
}

/** The line `denounce` writes for `login`: `-` and the login in the list's style, then the reason. */
export function denounceEntry(text: string | null, login: string, reason: string | null): string {
  const details = cleanReason(reason);
  return `-${vouchEntry(text, login)}${details ? ` ${details}` : ""}`;
}

export type DenounceResult = { result: "denounced"; text: string } | { result: "already-denounced" };

/**
 * Denounces `login` in a list's text (`null`: no list yet), as Vouch's `vouch denounce`
 * does: any line vouching for them is removed, and a `-login reason` line is inserted in
 * sorted order. Like `addVouch`, every other line stays as it is. A login that is denounced
 * already is left alone, reason and all.
 */
export function denounce(text: string | null, login: string, reason: string | null): DenounceResult {
  if (!isLogin(login)) throw new Error(`not a GitHub username: ${JSON.stringify(login)}`);
  const key = login.toLowerCase();
  if (text === null) return { result: "denounced", text: `${NEW_VOUCH_FILE_HEADER}${denounceEntry(null, login, reason)}\n` };
  if (parseVouchFile(text).denounced.has(key)) return { result: "already-denounced" };
  // The style is decided before the vouch line goes, so a list of github: lines stays one.
  const entry = denounceEntry(text, login, reason);
  return { result: "denounced", text: insertEntry(removeEntries(text, key), key, entry) };
}

export type RemoveVouchResult = { result: "removed"; text: string } | { result: "not-vouched" } | { result: "denounced" };

/**
 * Removes every line vouching for `login`, as Vouch's `vouch remove` does, except that a
 * denounced login is never changed: lifting a denouncement is left to a person editing the
 * list.
 */
export function removeVouch(text: string | null, login: string): RemoveVouchResult {
  if (!isLogin(login)) throw new Error(`not a GitHub username: ${JSON.stringify(login)}`);
  const key = login.toLowerCase();
  if (text === null) return { result: "not-vouched" };
  const list = parseVouchFile(text);
  if (list.denounced.has(key)) return { result: "denounced" };
  if (!list.vouched.has(key)) return { result: "not-vouched" };
  return { result: "removed", text: removeEntries(text, key) };
}

/**
 * The line `addVouch` writes for `login` into a list's text (`null`: no list yet): the
 * lowercased login, with the `github:` prefix when every existing entry is written that way.
 */
export function vouchEntry(text: string | null, login: string): string {
  const key = login.toLowerCase();
  if (text === null) return key;
  const handles = text
    .split(/\r?\n/)
    .map((raw) => raw.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => (line.replace(/^[-+]/, "").trim().split(/\s+/, 1)[0] ?? "").toLowerCase());
  return handles.length > 0 && handles.every((h) => h.startsWith("github:")) ? `github:${key}` : key;
}
