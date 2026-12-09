/**
 * font-file.ts — is this Drive file a font?
 *
 * A folder of nothing but fonts is the brand's type, an account fact — never
 * evidence of a campaign (owner ruling, 2026-12-09). The binaries-only folder
 * pass uses this to route such folders to the account.
 *
 * Mime first: font/*, application/x-font-*, application/font-*, and the
 * Embedded OpenType mime. Drive often reports fonts as a generic binary
 * mime; only for those does the file extension decide.
 */

const FONT_MIME_PREFIXES = ['font/', 'application/x-font-', 'application/font-'];
const FONT_MIMES = new Set(['application/vnd.ms-fontobject']);

/** Mimes that say nothing about the content: the name decides. */
const GENERIC_MIMES = new Set([
  '',
  'application/octet-stream',
  'binary/octet-stream',
  'application/binary',
  'application/x-binary',
  'application/unknown',
  'application/x-unknown',
]);

const FONT_EXTENSIONS = ['.otf', '.ttf', '.woff', '.woff2', '.eot', '.ttc', '.pfb', '.pfm'];

export function isFontFile(file: { name: string; mimeType: string | null | undefined }): boolean {
  const mime = (file.mimeType ?? '').trim().toLowerCase();
  if (FONT_MIMES.has(mime) || FONT_MIME_PREFIXES.some((p) => mime.startsWith(p))) return true;
  if (!GENERIC_MIMES.has(mime)) return false;
  const name = file.name.trim().toLowerCase();
  return FONT_EXTENSIONS.some((ext) => name.endsWith(ext));
}
