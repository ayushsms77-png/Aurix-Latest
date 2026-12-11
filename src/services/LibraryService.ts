import { Platform } from 'react-native';
import * as SQLite from 'expo-sqlite';
import {
  readJson,
  readJsonStrict,
  removeKey,
  writeJson,
  writeJsonDebounced,
  STORAGE_KEYS,
} from '../core/storage';
import { Playlist, Track } from '../core/types';

/** Optional and never required: 'unspecified' is a first-class answer. */
export type Gender = 'male' | 'female' | 'unspecified';

export type UserProfile = {
  name: string;
  gender: Gender;
  /** Optional, self-reported, local-only. Undefined if left blank. */
  age?: number;
  /** True once the user has been through Get Started. */
  completed: boolean;
};

export const DEFAULT_PROFILE: UserProfile = {
  name: '',
  gender: 'unspecified',
  age: undefined,
  completed: false,
};

export type AppSettings = {
  /** Local-only profile captured by Get Started. */
  profile: UserProfile;
  /** User-supplied playback resolver endpoints. */
  resolverEndpoints: { url: string; kind: 'invidious' | 'piped' | 'custom' }[];
  volume: number;
  /** Skip music videos in favour of official audio where both exist. */
  preferAudioOnly: boolean;
  /** Keep the queue rolling with related tracks when it runs out. */
  autoplayRelated: boolean;
};

export const DEFAULT_SETTINGS: AppSettings = {
  profile: DEFAULT_PROFILE,
  resolverEndpoints: [],
  volume: 1,
  preferAudioOnly: true,
  autoplayRelated: true,
};

/**
 * One listening session: this track was actually played, at this moment.
 *
 * Repeated plays are separate entries on purpose -- this is a history, not a
 * "recently played" set, so playing something twice should show twice.
 */
export type HistoryEntry = {
  /** Unique per entry, so repeated plays of one track never collide as keys. */
  id: string;
  track: Track;
  /** Epoch ms when the listen crossed the threshold. */
  playedAt: number;
};

export type SavedPlaybackState = {
  trackId: string | null;
  position: number;
};

const MAX_RECENTS = 50;
/**
 * Listening history lives in SQLite and has no cap: every listen is kept.
 * Only the newest page is held in memory at first; older pages load on demand
 * as the History screen scrolls.
 */
const HISTORY_PAGE = 200;
/** Cap used ONLY if SQLite cannot be opened and history falls back to AsyncStorage. */
const FALLBACK_MAX_HISTORY = 300;
const HISTORY_DB_NAME = 'aurix.db';
const MIGRATED_FLAG = 'legacy_history_migrated';

type HistoryRow = { id: string; played_at: number; track_json: string };

function rowsToEntries(rows: HistoryRow[]): HistoryEntry[] {
  const out: HistoryEntry[] = [];
  for (const r of rows) {
    try {
      out.push({ id: r.id, playedAt: r.played_at, track: JSON.parse(r.track_json) as Track });
    } catch {
      // One unreadable row must not take the whole page down with it.
    }
  }
  return out;
}

/**
 * All locally-persisted user data: liked songs, playlists, recents, settings.
 * There is no remote database and no account -- this is the whole library.
 */
class LibraryServiceImpl {
  private liked: Track[] = [];
  private likedIds = new Set<string>();
  private playlists: Playlist[] = [];
  private recents: Track[] = [];
  private history: HistoryEntry[] = [];
  /** Total listens ever recorded, not just the page held in memory. */
  private historyTotal = 0;
  private historyHasMore = false;
  private historyLoadingMore = false;
  /** Last row loaded so far; the next older page starts after it. */
  private historyCursor: { playedAt: number; id: string } | null = null;
  /** Bumped by clearHistory so a page fetch already in flight is discarded. */
  private historyEpoch = 0;
  /** Null when SQLite is unavailable; history then falls back to AsyncStorage. */
  private historyDb: SQLite.SQLiteDatabase | null = null;

  /**
   * Notified whenever library data changes from OUTSIDE the React hook --
   * playback records listens and plays, which the UI must see without
   * waiting for an app reload.
   */
  private changeListeners = new Set<() => void>();
  private settings: AppSettings = { ...DEFAULT_SETTINGS };
  private searchHistory: string[] = [];

  /**
   * The in-flight load, shared by every caller.
   *
   * A boolean guard is not enough here: it would have to be set before the
   * reads finish, so a second caller arriving mid-load would be told loading
   * was done and would read defaults. Handing everyone the same promise means
   * they all wait for the same completed state.
   */
  private loadPromise: Promise<void> | null = null;

  load(): Promise<void> {
    if (!this.loadPromise) this.loadPromise = this.performLoad();
    return this.loadPromise;
  }

  private async performLoad(): Promise<void> {

    const [liked, playlists, recents, settings, searchHistory] = await Promise.all([
      readJson<Track[]>(STORAGE_KEYS.likedTracks, []),
      readJson<Playlist[]>(STORAGE_KEYS.playlists, []),
      readJson<Track[]>(STORAGE_KEYS.recentlyPlayed, []),
      readJson<Partial<AppSettings>>(STORAGE_KEYS.settings, {}),
      readJson<string[]>(STORAGE_KEYS.searchHistory, []),
    ]);

    this.liked = Array.isArray(liked) ? liked : [];
    this.likedIds = new Set(this.liked.map((t) => t.id));
    this.playlists = Array.isArray(playlists) ? playlists : [];
    this.recents = Array.isArray(recents) ? recents : [];
    const stored = settings ?? {};
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...stored,
      // Nested, so merge it explicitly: a shallow spread would drop fields
      // written by an older build.
      profile: { ...DEFAULT_PROFILE, ...(stored.profile ?? {}) },
    };
    this.searchHistory = Array.isArray(searchHistory) ? searchHistory : [];
    await this.initHistoryStore();
  }

  /** Subscribe to out-of-band changes. Returns an unsubscribe function. */
  subscribe(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private notifyChanged(): void {
    for (const listener of this.changeListeners) listener();
  }

  // ---- liked songs ------------------------------------------------------

  getLiked(): Track[] {
    return [...this.liked];
  }

  isLiked(trackId: string): boolean {
    return this.likedIds.has(trackId);
  }

  /** Returns the new liked state. */
  toggleLike(track: Track): boolean {
    if (this.likedIds.has(track.id)) {
      this.likedIds.delete(track.id);
      this.liked = this.liked.filter((t) => t.id !== track.id);
      this.persistLiked();
      return false;
    }

    this.likedIds.add(track.id);
    // Newest first, matching how the UI lists them.
    this.liked = [stripStream(track), ...this.liked];
    this.persistLiked();
    return true;
  }

  private persistLiked(): void {
    writeJsonDebounced(STORAGE_KEYS.likedTracks, this.liked, 400);
  }

  // ---- playlists --------------------------------------------------------

  getPlaylists(): Playlist[] {
    return [...this.playlists];
  }

  getPlaylist(id: string): Playlist | undefined {
    return this.playlists.find((p) => p.id === id);
  }

  createPlaylist(
    name: string,
    options: {
      description?: string;
      creator?: string;
      coverImageUrl?: string;
      tracks?: Track[];
      source?: Playlist['source'];
    } = {}
  ): Playlist {
    const now = Date.now();
    const tracks = (options.tracks ?? []).map(stripStream);

    const playlist: Playlist = {
      id: `local:${now}:${Math.random().toString(36).slice(2, 8)}`,
      name: name.trim() || 'New Playlist',
      description: options.description ?? '',
      creator: options.creator ?? 'You',
      coverImageUrl: options.coverImageUrl ?? tracks[0]?.albumImageUrl ?? '',
      tracks,
      source: options.source,
      createdAt: now,
      updatedAt: now,
    };

    this.playlists = [playlist, ...this.playlists];
    this.persistPlaylists();
    return playlist;
  }

  /** Import replaces an existing import of the same source rather than duplicating. */
  importPlaylist(
    name: string,
    tracks: Track[],
    source: NonNullable<Playlist['source']>,
    meta: { description?: string; creator?: string; coverImageUrl?: string } = {}
  ): Playlist {
    const existing = this.playlists.find(
      (p) => p.source?.provider === source.provider && p.source?.browseId === source.browseId
    );

    if (existing) {
      this.updatePlaylist(existing.id, {
        name,
        tracks: tracks.map(stripStream),
        description: meta.description ?? existing.description,
        coverImageUrl: meta.coverImageUrl || existing.coverImageUrl,
      });
      return this.getPlaylist(existing.id)!;
    }

    return this.createPlaylist(name, { ...meta, tracks, source });
  }

  updatePlaylist(id: string, patch: Partial<Omit<Playlist, 'id' | 'createdAt'>>): void {
    this.playlists = this.playlists.map((p) =>
      p.id === id ? { ...p, ...patch, updatedAt: Date.now() } : p
    );
    this.persistPlaylists();
  }

  deletePlaylist(id: string): void {
    this.playlists = this.playlists.filter((p) => p.id !== id);
    this.persistPlaylists();
  }

  addToPlaylist(playlistId: string, tracks: Track | Track[]): void {
    const incoming = (Array.isArray(tracks) ? tracks : [tracks]).map(stripStream);
    const playlist = this.getPlaylist(playlistId);
    if (!playlist) return;

    const existing = new Set(playlist.tracks.map((t) => t.id));
    const fresh = incoming.filter((t) => !existing.has(t.id));
    if (!fresh.length) return;

    this.updatePlaylist(playlistId, { tracks: [...playlist.tracks, ...fresh] });
  }

  removeFromPlaylist(playlistId: string, trackId: string): void {
    const playlist = this.getPlaylist(playlistId);
    if (!playlist) return;

    this.updatePlaylist(playlistId, {
      tracks: playlist.tracks.filter((t) => t.id !== trackId),
    });
  }

  private persistPlaylists(): void {
    writeJsonDebounced(STORAGE_KEYS.playlists, this.playlists, 400);
  }

  // ---- recently played --------------------------------------------------

  getRecentlyPlayed(): Track[] {
    return [...this.recents];
  }

  recordPlay(track: Track): void {
    // Move to the front, dropping any earlier occurrence.
    this.recents = [stripStream(track), ...this.recents.filter((t) => t.id !== track.id)].slice(
      0,
      MAX_RECENTS
    );
    writeJsonDebounced(STORAGE_KEYS.recentlyPlayed, this.recents, 1000);
    this.notifyChanged();
  }

  // ---- playback position ------------------------------------------------

  async getSavedPlayback(): Promise<SavedPlaybackState> {
    return readJson<SavedPlaybackState>(STORAGE_KEYS.playbackState, {
      trackId: null,
      position: 0,
    });
  }

  savePlayback(trackId: string | null, position: number): void {
    writeJsonDebounced(
      STORAGE_KEYS.playbackState,
      { trackId, position: Math.floor(position) },
      2000
    );
  }

  // ---- search history ---------------------------------------------------

  getSearchHistory(): string[] {
    return [...this.searchHistory];
  }

  recordSearch(query: string): void {
    const q = query.trim();
    if (q.length < 2) return;

    this.searchHistory = [q, ...this.searchHistory.filter((s) => s !== q)].slice(0, 12);
    writeJsonDebounced(STORAGE_KEYS.searchHistory, this.searchHistory, 1000);
  }

  clearSearchHistory(): void {
    this.searchHistory = [];
    void writeJson(STORAGE_KEYS.searchHistory, []);
  }

  /**
   * Mark a playlist as recently accessed.
   *
   * Recency rides on the existing updatedAt field rather than a second list,
   * so a recently opened playlist surfaces as a playlist -- not flattened into
   * its individual tracks.
   */
  touchPlaylist(playlistId: string): void {
    const index = this.playlists.findIndex((p) => p.id === playlistId);
    if (index < 0) return; // 'liked' is synthetic and has no stored record

    this.playlists[index] = { ...this.playlists[index], updatedAt: Date.now() };
    writeJsonDebounced(STORAGE_KEYS.playlists, this.playlists, 800);
    this.notifyChanged();
  }

  // ---- listening history ------------------------------------------------

  /** The newest listens currently in memory (older pages load on demand). */
  getHistory(): HistoryEntry[] {
    return [...this.history];
  }

  /** Every listen ever recorded, not just the page currently in memory. */
  getHistoryCount(): number {
    return this.historyTotal;
  }

  /** True while older listens exist in the database beyond what is loaded. */
  hasMoreHistory(): boolean {
    return this.historyHasMore;
  }

  /** Load the next page of older listens into memory. Resolves true if any were added. */
  async loadMoreHistory(): Promise<boolean> {
    const db = this.historyDb;
    const cursor = this.historyCursor;
    if (!db || !cursor || !this.historyHasMore || this.historyLoadingMore) return false;

    const epoch = this.historyEpoch;
    this.historyLoadingMore = true;
    try {
      const rows = await db.getAllAsync<HistoryRow>(
        `SELECT id, played_at, track_json FROM listens
         WHERE played_at < ? OR (played_at = ? AND id < ?)
         ORDER BY played_at DESC, id DESC LIMIT ?`,
        cursor.playedAt,
        cursor.playedAt,
        cursor.id,
        HISTORY_PAGE
      );
      // History was cleared while this page was loading: drop it.
      if (epoch !== this.historyEpoch) return false;

      const last = rows[rows.length - 1];
      if (last) this.historyCursor = { playedAt: last.played_at, id: last.id };
      this.historyHasMore = rows.length === HISTORY_PAGE;

      const older = rowsToEntries(rows);
      if (older.length > 0) this.history = [...this.history, ...older];
      this.notifyChanged();
      return older.length > 0;
    } catch (e) {
      if (__DEV__) console.warn('[history] loading older listens failed', e);
      return false;
    } finally {
      this.historyLoadingMore = false;
    }
  }

  /**
   * Record a real listen. Called only once a track has genuinely been playing
   * for a while -- tapping a track and skipping it immediately must not count.
   */
  recordListen(track: Track): HistoryEntry {
    const playedAt = Date.now();
    const entry: HistoryEntry = {
      id: `${track.id}:${playedAt}`,
      track: stripStream(track),
      playedAt,
    };

    this.history = [entry, ...this.history];
    this.historyTotal += 1;
    if (this.historyDb) {
      void this.persistListen(this.historyDb, entry);
    } else {
      // SQLite unavailable: keep the old bounded AsyncStorage log working.
      this.history = this.history.slice(0, FALLBACK_MAX_HISTORY);
      this.historyTotal = this.history.length;
      writeJsonDebounced(STORAGE_KEYS.history, this.history, 1000);
    }
    this.notifyChanged();
    return entry;
  }

  clearHistory(): void {
    this.history = [];
    this.historyTotal = 0;
    this.historyHasMore = false;
    this.historyCursor = null;
    this.historyEpoch += 1;

    const db = this.historyDb;
    if (db) {
      db.runAsync('DELETE FROM listens').catch((e) => {
        if (__DEV__) console.warn('[history] clear failed', e);
      });
    }
    // Also drop the pre-SQLite copy, so "clear" really clears everything.
    void removeKey(STORAGE_KEYS.history);
  }

  private async persistListen(db: SQLite.SQLiteDatabase, entry: HistoryEntry): Promise<void> {
    try {
      await db.runAsync(
        'INSERT OR IGNORE INTO listens (id, played_at, track_json) VALUES (?, ?, ?)',
        entry.id,
        entry.playedAt,
        JSON.stringify(entry.track)
      );
    } catch (e) {
      if (__DEV__) console.warn('[history] saving listen failed', e);
    }
  }

  /**
   * Open the SQLite history store, import the old AsyncStorage log once, and
   * load the newest page. Any failure falls back to the old bounded
   * AsyncStorage history, so listening history can never break app start-up.
   */
  private async initHistoryStore(): Promise<void> {
    if (Platform.OS !== 'web') {
      try {
        const db = await SQLite.openDatabaseAsync(HISTORY_DB_NAME);
        await db.execAsync(`
          PRAGMA journal_mode = WAL;
          CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS listens (
            id TEXT PRIMARY KEY NOT NULL,
            played_at INTEGER NOT NULL,
            track_json TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_listens_recent ON listens (played_at DESC, id DESC);
        `);
        await this.migrateLegacyHistory(db);

        const countRow = await db.getFirstAsync<{ c: number }>('SELECT COUNT(*) AS c FROM listens');
        const rows = await db.getAllAsync<HistoryRow>(
          'SELECT id, played_at, track_json FROM listens ORDER BY played_at DESC, id DESC LIMIT ?',
          HISTORY_PAGE
        );

        this.historyDb = db;
        this.history = rowsToEntries(rows);
        this.historyTotal = countRow?.c ?? this.history.length;
        this.historyHasMore = rows.length === HISTORY_PAGE;
        const last = rows[rows.length - 1];
        this.historyCursor = last ? { playedAt: last.played_at, id: last.id } : null;
        return;
      } catch (e) {
        if (__DEV__) console.warn('[history] SQLite unavailable, using AsyncStorage', e);
        this.historyDb = null;
      }
    }

    const legacy = await readJson<HistoryEntry[]>(STORAGE_KEYS.history, []);
    this.history = Array.isArray(legacy) ? legacy.slice(0, FALLBACK_MAX_HISTORY) : [];
    this.historyTotal = this.history.length;
    this.historyHasMore = false;
    this.historyCursor = null;
  }

  /**
   * One-time import of the pre-SQLite AsyncStorage log. All-or-nothing, and it
   * leaves the old key untouched as a backup. A failed read throws, so it is
   * retried on the next launch instead of being recorded as "nothing to import".
   */
  private async migrateLegacyHistory(db: SQLite.SQLiteDatabase): Promise<void> {
    const done = await db.getFirstAsync<{ value: string }>(
      'SELECT value FROM meta WHERE key = ?',
      MIGRATED_FLAG
    );
    if (done) return;

    const legacy = await readJsonStrict<HistoryEntry[]>(STORAGE_KEYS.history);
    const entries = Array.isArray(legacy)
      ? legacy.filter(
          (e) => e && typeof e.id === 'string' && typeof e.playedAt === 'number' && e.track
        )
      : [];

    await db.execAsync('BEGIN');
    try {
      for (const e of entries) {
        await db.runAsync(
          'INSERT OR IGNORE INTO listens (id, played_at, track_json) VALUES (?, ?, ?)',
          e.id,
          e.playedAt,
          JSON.stringify(e.track)
        );
      }
      await db.runAsync('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', MIGRATED_FLAG, '1');
      await db.execAsync('COMMIT');
    } catch (err) {
      await db.execAsync('ROLLBACK').catch(() => undefined);
      throw err;
    }
  }

  // ---- settings ---------------------------------------------------------

  getSettings(): AppSettings {
    return { ...this.settings };
  }

  getProfile(): UserProfile {
    return { ...this.settings.profile };
  }

  /** True once Get Started has been completed. */
  hasProfile(): boolean {
    return this.settings.profile.completed;
  }

  saveProfile(patch: Partial<UserProfile>): UserProfile {
    this.settings = {
      ...this.settings,
      profile: { ...this.settings.profile, ...patch },
    };
    void writeJson(STORAGE_KEYS.settings, this.settings);
    return this.getProfile();
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    this.settings = { ...this.settings, ...patch };
    void writeJson(STORAGE_KEYS.settings, this.settings);
    return this.getSettings();
  }
}

/**
 * Resolved stream URLs are host-bound and expire; persisting them would mean
 * restoring a library full of dead links.
 */
function stripStream(track: Track): Track {
  if (!track.audioUrl) return track;
  const { audioUrl, ...rest } = track;
  return rest;
}

export const LibraryService = new LibraryServiceImpl();
