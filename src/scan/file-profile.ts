// Part of the scan core (src/scan/) — what reading one file will need, from
// its metadata alone (D54, ub-drive-sync#115). The scheduler starts a file's
// read only when these resources have room.
import { isDownloadedMime, predictExtractionSkip } from '../drive/extract';
import type { TraversedFile } from '../drive/types';
import type { FileProfile } from '../sched/types';

// The Google-native mimes extractText reads through their own APIs
// (extract.ts MIME: extractGoogleDoc / Slides / Sheets, each via pacedCall).
const NATIVE_GATE: Readonly<Record<string, FileProfile['gates'][number]>> = {
  'application/vnd.google-apps.document': 'docs',
  'application/vnd.google-apps.presentation': 'slides',
  'application/vnd.google-apps.spreadsheet': 'sheets',
};

const SHORTCUT = 'application/vnd.google-apps.shortcut';

/** A file that is only recorded: no API call, no download, no model call. */
export function recordedOnly(): FileProfile {
  return { gates: [], bytes: null, llm: false };
}

/**
 * The resources extractText + interpretFile will use for `file`, following
 * extractText's own routing: predictExtractionSkip's metadata-only skips
 * (folders, unsupported mimes, oversized, unverifiable shortcuts) are recorded
 * only; a shortcut is profiled as its target; Google-native files go through
 * their paced API; everything else extractText reads is downloaded through
 * Drive (PDF, DOCX, PPTX, text/*). Every file that is read is interpreted, so
 * `llm` is true for all of them. Skips found only after the read (empty text,
 * too many characters, unchanged after the read) can't be known here.
 */
export function fileProfile(file: TraversedFile): FileProfile {
  if (predictExtractionSkip(file) !== null) return recordedOnly();
  const mimeType =
    file.mimeType === SHORTCUT && file.shortcutTarget
      ? file.shortcutTarget.mimeType
      : file.mimeType;
  const native = NATIVE_GATE[mimeType];
  if (native) return { gates: [native], bytes: null, llm: true };
  // A followed shortcut to a downloaded type always skips above (its target's
  // size is unknown), so the size here is the file's own.
  if (isDownloadedMime(mimeType)) return { gates: ['drive'], bytes: file.size, llm: true };
  // extractText's defensive fall-through: skipped without I/O.
  return recordedOnly();
}
