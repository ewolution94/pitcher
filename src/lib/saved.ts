// What this device kept, read back with care: a value of the wrong kind (an older version, a cut-off write, a hand
// in the storage) falls back on its own instead of taking the page down. No Svelte here, so the tests load it as it is.

import type { Prefs, Recent } from './prefs.svelte.ts';
import { MAX_BPM, MIN_BPM } from './music.ts';

export const MAX_RECENT = 8;

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const number = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && v >= min && v <= max;
const text = (v: unknown) => (typeof v === 'string' ? v : '');

function parse(raw: string | null): unknown {
  try {
    return JSON.parse(raw ?? 'null');
  } catch {
    return null;
  }
}

export function readPrefs(raw: string | null, fallback: Prefs, zooms: number): Prefs {
  const v = parse(raw);
  if (!isMap(v)) return { ...fallback };
  const flag = (key: 'kick' | 'autoMultiple' | 'restoreSaved') => (typeof v[key] === 'boolean' ? (v[key] as boolean) : fallback[key]);
  return {
    language: v.language === 'en' || v.language === 'de' || v.language === 'system' ? v.language : fallback.language,
    mode: v.mode === 'keep' || v.mode === 'resample' ? v.mode : fallback.mode,
    kick: flag('kick'),
    loopBars: v.loopBars === 4 || v.loopBars === 8 || v.loopBars === 16 ? v.loopBars : fallback.loopBars,
    autoMultiple: flag('autoMultiple'),
    restoreSaved: flag('restoreSaved'),
    zoom: Number.isInteger(v.zoom) && number(v.zoom, 0, zooms - 1) ? v.zoom : fallback.zoom,
  };
}

/** The recent tracks: one per video, each with a tempo it can open at (none when what was kept makes no sense). */
export function readRecent(raw: string | null): Recent[] {
  const v = parse(raw);
  if (!Array.isArray(v)) return [];
  const list = new Map<string, Recent>();
  for (const r of v) {
    if (!isMap(r) || typeof r.id !== 'string' || !r.id || list.has(r.id)) continue;
    list.set(r.id, {
      id: r.id,
      title: text(r.title) || r.id,
      channel: text(r.channel),
      tempo: number(r.tempo, MIN_BPM, MAX_BPM) ? r.tempo : undefined,
      shift: number(r.shift, -12, 12) ? r.shift : 0,
      mode: r.mode === 'resample' ? 'resample' : 'keep',
      mult: r.mult === 0.5 || r.mult === 2 ? r.mult : 1,
      at: number(r.at, 0, Infinity) ? r.at : 0,
    });
  }
  return [...list.values()].slice(0, MAX_RECENT);
}
