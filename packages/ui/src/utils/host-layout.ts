/** The Android fnOS viewport is already below its native titlebar. */
export function hasAndroidFnosTitlebar(userAgent: string) {
  return /Android/i.test(userAgent) && /\bFNApp(?:Type\/\w+|Ver\/[\d.]+)/i.test(userAgent);
}
