import { describe, expect, it } from 'vitest';
import { isFontFile } from '../font-file';

describe('isFontFile', () => {
  it.each([
    ['Brand-Bold.otf', 'font/otf'],
    ['Brand.woff2', 'font/woff2'],
    ['Brand.ttf', 'application/x-font-ttf'],
    ['Brand.woff', 'application/font-woff'],
    ['Brand.eot', 'application/vnd.ms-fontobject'],
    ['whatever', 'FONT/TTF'],
  ])('a font mime is a font: %s (%s)', (name, mimeType) => {
    expect(isFontFile({ name, mimeType })).toBe(true);
  });

  it.each(['.otf', '.ttf', '.woff', '.woff2', '.eot', '.ttc', '.pfb', '.pfm'])(
    'a generic mime decides on the name: %s',
    (ext) => {
      expect(isFontFile({ name: `Brand-Bold${ext}`, mimeType: 'application/octet-stream' })).toBe(
        true,
      );
      expect(
        isFontFile({ name: `BRAND${ext.toUpperCase()}`, mimeType: 'binary/octet-stream' }),
      ).toBe(true);
      expect(isFontFile({ name: `Brand-Bold${ext}`, mimeType: '' })).toBe(true);
    },
  );

  it('a generic mime with another extension is not a font', () => {
    expect(isFontFile({ name: 'Brand.zip', mimeType: 'application/octet-stream' })).toBe(false);
    expect(isFontFile({ name: 'otf', mimeType: 'application/octet-stream' })).toBe(false);
  });

  it('a specific non-font mime is not a font, whatever the name', () => {
    expect(isFontFile({ name: 'hero.png', mimeType: 'image/png' })).toBe(false);
    expect(isFontFile({ name: 'fonts.zip.otf', mimeType: 'application/zip' })).toBe(false);
    expect(isFontFile({ name: 'Brand.otf.pdf', mimeType: 'application/pdf' })).toBe(false);
  });
});
