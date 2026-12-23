// This device's preferences (the theme lives in theme.svelte.ts, which boot.js mirrors before first
// paint), the recent tracks, and what's open right now.

import { MAX_RECENT, readPrefs, readRecent } from './saved.ts';

export type Language = 'system' | 'en' | 'de';
export type Mode = 'keep' | 'resample';

export interface Prefs {
  language: Language;
  /** What happens to the key when the tempo changes. Keep key unless picked otherwise. */
  mode: Mode;
  kick: boolean;
  loopBars: 4 | 8 | 16;
  /** Read the source as half or double time on its own when a tempo is set far from it. Off: the
      reading changes only with ½ and 2×, so any tempo can be set (the user, 2026-10-31). */
  autoMultiple: boolean;
  /** Open links and recent tracks with the tempo, key and mode they were saved with. Off: every
      track opens at its detected tempo and key (the user, 2026-10-31). */
  restoreSaved: boolean;
  /** The waveform's zoom, an index into ZOOM. */
  zoom: number;
}

const KEY = 'pitcher:prefs';
const DEFAULTS: Prefs = { language: 'system', mode: 'keep', kick: false, loopBars: 8, autoMultiple: false, restoreSaved: false, zoom: 2 };

/**
 * The waveform's zoom in pixels per beat, so the beat grid looks the same for every track and a wider
 * screen shows more of the track rather than a bigger one: 77 px a beat is about 11 bars on 3440 px.
 */
export const ZOOM = [160, 110, 77, 55, 38, 26, 18] as const;

/** −1 zooms out, +1 in. */
export function zoomBy(step: number) {
  prefs.zoom = Math.max(0, Math.min(ZOOM.length - 1, prefs.zoom - step));
}

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export const prefs = $state<Prefs>(readPrefs(read(KEY), DEFAULTS, ZOOM.length));

/** What's open: the settings sheet. */
export const ui = $state({ settings: false });

export interface Recent {
  id: string;
  title: string;
  channel: string;
  /** Unset when what was kept made no sense: it opens at the detected one. */
  tempo?: number;
  shift: number;
  mode: Mode;
  /** Read as half or double time (1 when neither). */
  mult?: 0.5 | 1 | 2;
  at: number;
}

const RECENT_KEY = 'pitcher:recent';

export const recent = $state<{ list: Recent[] }>({ list: readRecent(read(RECENT_KEY)) });

// Another tab opened or forgot a track: take its list, or the next save here would undo that.
addEventListener('storage', (event) => {
  if (event.key === RECENT_KEY) recent.list = readRecent(event.newValue);
});

/** Puts a track at the top of the list, with its latest settings. */
export function remember(entry: Omit<Recent, 'at'>) {
  recent.list = [{ ...entry, at: Date.now() }, ...recent.list.filter((r) => r.id !== entry.id)].slice(0, MAX_RECENT);
}

export function forget(id: string) {
  recent.list = recent.list.filter((r) => r.id !== id);
}

$effect.root(() => {
  $effect(() => {
    const snapshot = JSON.stringify(prefs);
    try {
      localStorage.setItem(KEY, snapshot);
    } catch {}
  });
  $effect(() => {
    const snapshot = JSON.stringify(recent.list);
    try {
      localStorage.setItem(RECENT_KEY, snapshot);
    } catch {}
  });
});
