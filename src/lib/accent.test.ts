import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ACCENT_PRESETS,
  accentColor,
  contrastRatio,
  DEFAULT_ACCENT,
  deriveAccent,
  parseAccent,
  readAccent,
  serializeAccent,
  toRgb,
  writeAccent,
} from './accent';

const LIGHT_BG = toRgb('#f5f5f7');
const LIGHT_CARD = toRgb('#ffffff');
const DARK_CARD = toRgb('#2c2c2e');

describe('accent', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('parses presets and custom colors, falling back to blue', () => {
    expect(parseAccent(null)).toEqual(DEFAULT_ACCENT);
    expect(parseAccent('indigo')).toEqual({ kind: 'preset', id: 'indigo' });
    expect(parseAccent('custom:#FFE066')).toEqual({ kind: 'custom', color: '#ffe066' });
    expect(parseAccent('custom:red')).toEqual(DEFAULT_ACCENT);
    expect(parseAccent('teal-ish')).toEqual(DEFAULT_ACCENT);
  });

  it('serializes back to the stored form', () => {
    expect(serializeAccent({ kind: 'preset', id: 'pink' })).toBe('pink');
    expect(serializeAccent({ kind: 'custom', color: '#123456' })).toBe('custom:#123456');
    expect(accentColor({ kind: 'preset', id: 'green' })).toBe('#248a3d');
    expect(accentColor({ kind: 'custom', color: '#123456' })).toBe('#123456');
  });

  it('round-trips through storage and survives storage that throws', () => {
    writeAccent({ kind: 'custom', color: '#e8590c' });
    expect(readAccent()).toEqual({ kind: 'custom', color: '#e8590c' });

    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage disabled');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage disabled');
    });
    expect(() => {
      writeAccent({ kind: 'preset', id: 'blue' });
    }).not.toThrow();
    expect(readAccent()).toEqual(DEFAULT_ACCENT);
  });

  // 预设、很浅的黄、纯黑、纯白：两种主题下都必须达标
  const samples = [...ACCENT_PRESETS.map((p) => p.color), '#ffe066', '#000000', '#ffffff'];

  it.each(samples)('keeps %s readable in light theme', (hex) => {
    const t = deriveAccent(hex, 'light');
    expect(contrastRatio(toRgb(t.accentText), LIGHT_BG)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(toRgb(t.accentText), LIGHT_CARD)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(toRgb(t.accent), LIGHT_BG)).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(toRgb(t.accent), toRgb(t.accentFg))).toBeGreaterThanOrEqual(4.5);
  });

  it.each(samples)('keeps %s readable in dark theme', (hex) => {
    const t = deriveAccent(hex, 'dark');
    expect(contrastRatio(toRgb(t.accentText), DARK_CARD)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(toRgb(t.accent), DARK_CARD)).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(toRgb(t.accent), toRgb(t.accentFg))).toBeGreaterThanOrEqual(4.5);
  });

  it('leaves a color that already passes unchanged', () => {
    expect(deriveAccent('#0040dd', 'light').accent).toBe('#0040dd');
  });
});
