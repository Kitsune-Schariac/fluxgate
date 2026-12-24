import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ACCENT_PRESETS, DEFAULT_ACCENT, parseAccent, readAccent, writeAccent } from './accent';

const css = readFileSync('src/index.css', 'utf8');

/** 从 index.css 里读某个选择器下的颜色变量，后写的覆盖先写的 */
function tokens(...selectors: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [, selector = '', body = ''] of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!(selector.split(';').at(-1) ?? '').split(',').some((s) => selectors.includes(s.trim()))) continue;
    for (const [, name = '', value = ''] of body.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})/g)) out[name] = value;
  }
  return out;
}

function contrast(a: string | undefined, b: string | undefined): number {
  const lum = (hex = '') => {
    const n = Number.parseInt(hex.slice(1), 16);
    const [r = 0, g = 0, bl = 0] = [n >> 16, (n >> 8) & 255, n & 255].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi = 0, lo = 0] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe('accent', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [null, 'blue'],
    ['azure', 'azure'],
    // 手机旧预设
    ['blue', 'blue'],
    ['indigo', 'violet'],
    ['purple', 'violet'],
    ['pink', 'blue'],
    ['orange', 'blue'],
    ['teal', 'azure'],
    ['green', 'blue'],
    ['graphite', 'graphite'],
    // 桌面旧预设
    ['route', 'blue'],
    ['sea', 'blue'],
    ['iris', 'violet'],
    ['rose', 'blue'],
    ['ochre', 'blue'],
    ['slate', 'graphite'],
    // 自定义色和坏值
    ['custom:#ffe066', 'blue'],
    ['teal-ish', 'blue'],
  ])('reads %s as %s', (raw, accent) => {
    expect(parseAccent(raw)).toBe(accent);
  });

  it('round-trips through storage, keeps old values untouched and survives storage that throws', () => {
    localStorage.setItem('fluxgate.accent', 'iris');
    expect(readAccent()).toBe('violet');
    expect(localStorage.getItem('fluxgate.accent')).toBe('iris');
    writeAccent('azure');
    expect(readAccent()).toBe('azure');

    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage disabled');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage disabled');
    });
    expect(() => {
      writeAccent('blue');
    }).not.toThrow();
    expect(readAccent()).toBe(DEFAULT_ACCENT);
  });
});

describe('colour tokens', () => {
  const themes = [
    ['light', []],
    ['dark', [":root[data-theme='dark']"]],
  ] as const;
  const cases = themes.flatMap(([theme, base]) =>
    ACCENT_PRESETS.map(({ id }) => {
      const own = theme === 'dark' ? `:root[data-theme='dark'][data-accent='${id}']` : `[data-accent='${id}']`;
      return [theme, id, tokens(':root', ...base, own)] as const;
    }),
  );

  it.each(cases)('stays readable in %s with %s', (_theme, _id, t) => {
    const text: [string, string][] = [
      ...['canvas', 'surface', 'surface-2', 'hover', 'groove', 'accent-soft'].map((bg): [string, string] => ['fg-muted', bg]),
      ...['canvas', 'surface', 'surface-2', 'hover', 'accent-soft'].map((bg): [string, string] => ['fg', bg]),
      ...['canvas', 'surface', 'groove-thumb', 'hover', 'accent-soft'].map((bg): [string, string] => ['accent-text', bg]),
      ...['ok', 'warn', 'danger'].flatMap((c) => ['canvas', 'surface', 'hover', `${c}-soft`].map((bg): [string, string] => [c, bg])),
      ...['jp', 'hk', 'sg', 'tw', 'us', 'other'].map((r): [string, string] => [`r-${r}`, `r-${r}-soft`]),
      ['accent-fg', 'accent'],
    ];
    const shape: [string, string][] = [
      ['accent-line', 'surface'],
      ['accent-line', 'accent-track'],
      ['off-ring', 'off'],
      ['chart-down', 'surface'],
      ['chart-up', 'surface'],
    ];
    const low = [...text.map((p) => [...p, 4.5] as const), ...shape.map((p) => [...p, 3] as const)]
      .map(([a, b, min]) => ({ pair: `${a} / ${b}`, ratio: contrast(t[a], t[b]), min }))
      .filter((x) => !(x.ratio >= x.min));
    expect(low).toEqual([]);
  });
});
