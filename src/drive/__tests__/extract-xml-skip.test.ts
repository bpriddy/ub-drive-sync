/**
 * text/xml is skipped before any I/O: on client drives it is almost all XMP
 * sidecars, so reading it would spend a model call per file for nothing.
 * Other text/* files are still read, and the content gate no longer treats
 * text/xml as a downloaded mime.
 */

import { describe, it, expect, vi } from 'vitest';

const { downloadFileBuffer } = vi.hoisted(() => ({ downloadFileBuffer: vi.fn() }));

vi.mock('googleapis', () => ({
  google: { docs: vi.fn(), slides: vi.fn(), sheets: vi.fn(), drive: vi.fn(() => ({})) },
}));
vi.mock('../../workspace', () => ({ buildBotOAuthClient: vi.fn().mockResolvedValue({}) }));
vi.mock('../../config', () => ({
  config: { DRIVE_MAX_FILE_SIZE_BYTES: 26214400, NATIVE_MAX_CHARS: 2_000_000 },
}));
vi.mock('../../logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../client', () => ({ downloadFileBuffer }));

import { extractText, isDownloadedMime, predictExtractionSkip } from '../extract';
import type { TraversedFile } from '../types';

function file(mimeType: string, extra: Partial<TraversedFile> = {}): TraversedFile {
  return {
    id: 'f-1',
    name: 'IMG_0001.xmp',
    mimeType,
    path: 'Acme / Shoot',
    modifiedTime: null,
    modifiedByEmail: null,
    createdTime: null,
    size: 40,
    isFolder: false,
    ...extra,
  };
}

describe('text/xml skip', () => {
  it('predicts an unsupported_mime skip for text/xml', () => {
    expect(predictExtractionSkip(file('text/xml'))).toEqual({
      kind: 'skip',
      reason: 'unsupported_mime',
      detail: 'text/xml',
    });
  });

  it('skips text/xml reached through a shortcut', () => {
    const shortcut = file('application/vnd.google-apps.shortcut', {
      shortcutTarget: { id: 't-1', mimeType: 'text/xml' },
    });
    expect(predictExtractionSkip(shortcut)).toEqual({
      kind: 'skip',
      reason: 'unsupported_mime',
      detail: 'text/xml',
    });
  });

  it('never downloads a text/xml file', async () => {
    const outcome = await extractText(file('text/xml'));
    expect(outcome).toMatchObject({ kind: 'skip', reason: 'unsupported_mime' });
    expect(downloadFileBuffer).not.toHaveBeenCalled();
  });

  it('still reads other text/* files', () => {
    for (const m of ['text/plain', 'text/csv', 'text/html']) {
      expect(predictExtractionSkip(file(m))).toBeNull();
      expect(isDownloadedMime(m)).toBe(true);
    }
  });

  it('does not count text/xml as a downloaded mime', () => {
    expect(isDownloadedMime('text/xml')).toBe(false);
  });
});
