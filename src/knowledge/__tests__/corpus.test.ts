/**
 * A knowledge corpus is configured, never discovered (corpus.ts): which
 * folders, which office each is, which files are out by id, and which kinds of
 * document a source never indexes. Titles here are generic, as in the drive.
 */
import { describe, expect, it } from 'vitest';
import { linkOf, parseCorpora, selectFiles, type Corpus } from '../corpus';
import type { DriveFolderRec } from '../../drive/client';
import type { TraversedFile } from '../../drive/types';

const corpus: Corpus = {
  source: 'hr_handbook',
  driveId: 'drive-1',
  folders: { 'f-nyc': 'New York', 'f-global': null },
  excludeIds: ['personal-1'],
};

const folders: DriveFolderRec[] = [
  { id: 'f-nyc', name: 'NYC', parentId: 'drive-1', parentCount: 1 },
  { id: 'f-nyc-benefits', name: 'Benefits', parentId: 'f-nyc', parentCount: 1 },
  { id: 'f-global', name: 'Global', parentId: 'drive-1', parentCount: 1 },
  { id: 'f-other', name: 'Other', parentId: 'drive-1', parentCount: 1 },
] as DriveFolderRec[];

function file(
  id: string,
  name: string,
  parent: string,
  over: Partial<TraversedFile> = {},
): TraversedFile {
  return {
    id,
    name,
    mimeType: 'application/pdf',
    parents: [parent],
    path: name,
    modifiedTime: '2026-10-01T00:00:00Z',
    modifiedByEmail: null,
    createdTime: null,
    size: 1000,
    isFolder: false,
    ...over,
  };
}

describe('parseCorpora', () => {
  it('reads the config and refuses anything malformed', () => {
    expect(parseCorpora(undefined)).toEqual([]);
    expect(parseCorpora(JSON.stringify([corpus]))).toEqual([corpus]);
    expect(() => parseCorpora(JSON.stringify([{ ...corpus, source: 'HR Handbook' }]))).toThrow();
    expect(() => parseCorpora(JSON.stringify([{ ...corpus, folders: {} }]))).toThrow();
    expect(() => parseCorpora(JSON.stringify([corpus, corpus]))).toThrow(/twice/);
    expect(() => parseCorpora(JSON.stringify([{ ...corpus, extra: 1 }]))).toThrow();
  });
});

describe('selectFiles', () => {
  it('keeps files under a configured folder, with its office and the path down to them', () => {
    const { selected } = selectFiles(corpus, folders, [
      file('a', 'sabbatical-policy-NYC-2026', 'f-nyc-benefits'),
      file('b', 'remote-work-policy-GLOBAL-2026.pdf', 'f-global'),
    ]);
    expect(selected.map((s) => [s.file.id, s.officeName, s.folderPath])).toEqual([
      ['a', 'New York', 'NYC / Benefits'],
      ['b', null, 'Global'],
    ]);
  });

  it('leaves out files outside the folders, excluded ids and hiring-side or people documents', () => {
    const { selected, skipped } = selectFiles(corpus, folders, [
      file('root', 'Employee Directory', 'drive-1'),
      file('other', 'some-policy', 'f-other'),
      file('personal-1', 'a personal receipt', 'f-nyc'),
      file('t1', 'us-flex-offer-template-NYC-2026', 'f-nyc'),
      file('t2', 'independent-contractor-contract-offer-template-LA-2026', 'f-nyc'),
      file('t3', 'hiring-brief-TOR-2026', 'f-nyc'),
      file('t4', 'offer approval process-LON-2026.pdf', 'f-nyc'),
      file('t5', 'recruiting-faqs-nyc-2026', 'f-nyc'),
      file('t6', 'Strategy _ JD & Core Competencies (1).pptx', 'f-nyc'),
      file('t7', 'account-management-job-descriptions-TOR-2026', 'f-nyc'),
      file('t8', 'performance-improvement-plan-process-NYC-2026', 'f-nyc'),
      file('t9', 'PIP-policy-LON-2026', 'f-nyc'),
      file('t10', 'who’s-who-NYC-2026.pptx', 'f-nyc'),
      file('t11', 'Code of Conduct Exception Letter and Employee Appearance Release.pdf', 'f-nyc'),
      file('t12', 'hiring-process-nyc-2026', 'f-nyc'),
      file('k1', 'office-perks-overview-NYC-2026.pdf', 'f-nyc'),
      file('k2', 'internal-hiring-policy-LON-2026.pdf', 'f-nyc'),
      file('k3', 'employee-referral-bonus-policy-ny-2026', 'f-nyc'),
    ]);
    expect(selected.map((s) => s.file.id)).toEqual(['k1', 'k2', 'k3']);
    const reasons = Object.fromEntries(skipped.map((s) => [s.file.id, s.reason]));
    expect(reasons['root']).toBe('outside_folders');
    expect(reasons['other']).toBe('outside_folders');
    expect(reasons['personal-1']).toBe('excluded_id');
    for (let i = 1; i <= 12; i++) expect(reasons[`t${i}`]).toBe('excluded_title');
  });

  it('excludes a shortcut whose target is excluded by id', () => {
    const { skipped } = selectFiles(corpus, folders, [
      file('s', 'a shortcut', 'f-nyc', {
        mimeType: 'application/vnd.google-apps.shortcut',
        shortcutTarget: { id: 'personal-1', mimeType: 'application/pdf' },
      }),
    ]);
    expect(skipped[0]?.reason).toBe('excluded_id');
  });
});

describe('linkOf', () => {
  it('links a Google file to its editor, anything else to Drive, a shortcut to its target', () => {
    expect(linkOf(file('d', 'x', 'f', { mimeType: 'application/vnd.google-apps.document' }))).toBe(
      'https://docs.google.com/document/d/d',
    );
    expect(linkOf(file('p', 'x', 'f'))).toBe('https://drive.google.com/file/d/p/view');
    expect(
      linkOf(
        file('s', 'x', 'f', {
          mimeType: 'application/vnd.google-apps.shortcut',
          shortcutTarget: { id: 't', mimeType: 'application/vnd.google-apps.presentation' },
        }),
      ),
    ).toBe('https://docs.google.com/presentation/d/t');
  });
});
