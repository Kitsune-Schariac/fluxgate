import { describe, expect, it } from 'vitest';

import { detectAndroid } from './platform';

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36';
const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Mobile Safari/537.36';

describe('detectAndroid', () => {
  it('detects Android from the user agent', () => {
    expect(detectAndroid(ANDROID_UA, '', false)).toBe(true);
    expect(detectAndroid(DESKTOP_UA, '', false)).toBe(false);
  });

  it('honours the dev-only platform query parameter', () => {
    expect(detectAndroid(DESKTOP_UA, '?platform=android', true)).toBe(true);
    expect(detectAndroid(DESKTOP_UA, '?foo=1&platform=android', true)).toBe(true);
  });

  it('ignores the query parameter outside dev builds', () => {
    expect(detectAndroid(DESKTOP_UA, '?platform=android', false)).toBe(false);
  });

  it('does not treat other platform values or a missing value as Android', () => {
    expect(detectAndroid(DESKTOP_UA, '?platform=ios', true)).toBe(false);
    expect(detectAndroid(DESKTOP_UA, '?platform=', true)).toBe(false);
    expect(detectAndroid(DESKTOP_UA, '', true)).toBe(false);
  });
});
