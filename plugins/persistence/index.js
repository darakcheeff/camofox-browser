/**
 * Persistence plugin for camofox-browser.
 *
 * Saves and restores per-user browser storage state (cookies + localStorage
 * + IndexedDB) across session restarts using Playwright's storageState API.
 *
 * Configuration (camofox.config.json):
 *   {
 *     "plugins": {
 *       "persistence": {
 *         "enabled": true,
 *         "profileDir": "/data/profiles",
 *         "indexedDB": true
 *       }
 *     }
 *   }
 *
 * The profile directory can also be set via environment variable:
 *   CAMOFOX_PROFILE_DIR=/data/profiles
 *
 * Each userId gets a deterministic SHA256-hashed subdirectory under profileDir.
 * Storage state is checkpointed on cookie import, session close, and shutdown.
 * On session creation, saved state is restored into the new Playwright context
 * via the session:creating hook (mutates contextOptions.storageState).
 *
 * indexedDB (default: false): opt in to capturing all serializable IndexedDB
 * records in storageState(). This can preserve IndexedDB-backed logins, but
 * may make snapshots significantly larger and checkpoints slower.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  getUserPersistencePaths,
  loadPersistedStorageState,
  persistStorageState,
} from '../../lib/persistence.js';
import { importBootstrapCookies } from '../../lib/cookies.js';

async function removeIfExists(p) {
  try {
    await fs.unlink(p);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

export async function register(app, ctx, pluginConfig = {}) {
  const { events, config, log } = ctx;

  // Resolve profileDir: env var > plugin config > global config default (~/.camofox/profiles)
  const profileDir = process.env.CAMOFOX_PROFILE_DIR || pluginConfig.profileDir || config.profileDir;
  if (!profileDir) {
    log('warn', 'persistence plugin: no profileDir configured, plugin disabled');
    return;
  }

  // IndexedDB capture is opt-in because it may persist large amounts of
  // application data and make checkpoints significantly slower.
  const indexedDB = pluginConfig.indexedDB === true;
  ctx.persistenceStorageStateOptions = indexedDB ? { indexedDB: true } : undefined;

  const logger = {
    warn: (msg, fields = {}) => log('warn', msg, fields),
  };

  log('info', 'persistence plugin enabled', { profileDir, indexedDB });

  // Track active sessions and serialize checkpoints per user. Resetting users
  // skip new checkpoints until their live context and saved state are gone.
  const activeSessions = new Map(); // userId -> context
  const checkpointPromises = new Map(); // userId -> latest queued checkpoint
  const resettingUsers = new Set();

  /**
   * Checkpoint storage state to disk for a userId.
   */
  async function checkpoint(userId, context, reason, storageState) {
    if ((!context && !storageState) || resettingUsers.has(userId)) return;

    const previous = checkpointPromises.get(userId) || Promise.resolve();
    const current = previous.catch(() => {}).then(async () => {
      if (resettingUsers.has(userId)) return;
      const result = await persistStorageState({
        profileDir,
        userId,
        context,
        storageState,
        logger,
        indexedDB,
      });
      if (result.persisted) {
        log('info', 'storage state persisted', { userId, reason, path: result.storageStatePath });
      }
      return result;
    });
    checkpointPromises.set(userId, current);
    try {
      return await current;
    } finally {
      if (checkpointPromises.get(userId) === current) checkpointPromises.delete(userId);
    }
  }

  // --- Lifecycle hooks ---

  // Before session context is created: inject storageState if we have one saved
  events.on('session:creating', async ({ userId, contextOptions }) => {
    if (resettingUsers.has(userId)) return;
    const storageStatePath = await loadPersistedStorageState(profileDir, userId, logger);
    if (storageStatePath) {
      contextOptions.storageState = storageStatePath;
      log('info', 'restoring persisted storage state', { userId, storageStatePath });
    }
  });

  // After session is created: import bootstrap cookies if no persisted state,
  // and track the context for later checkpointing
  events.on('session:created', async ({ userId, context }) => {
    activeSessions.set(userId, context);

    // If no persisted state was restored, try bootstrap cookies
    const existingState = await loadPersistedStorageState(profileDir, userId, logger);
    if (!existingState) {
      const result = await importBootstrapCookies({
        cookiesDir: config.cookiesDir,
        context,
        logger,
      });
      if (result.imported > 0) {
        log('info', 'bootstrap cookies imported', { userId, count: result.imported, source: result.source });
        await checkpoint(userId, context, 'bootstrap_cookies');
      }
    }
  });

  // On cookie import: checkpoint
  events.on('session:cookies:import', async ({ userId }) => {
    const context = activeSessions.get(userId);
    if (context) {
      await checkpoint(userId, context, 'cookie_import');
    }
  });

  // When another plugin exports storage state, persist that exact snapshot so
  // the browser is serialized only once and the exported/checkpointed data match.
  events.on('session:storage:export', async ({ userId, storageState }) => {
    if (storageState) {
      await checkpoint(userId, undefined, 'storage_export', storageState);
    }
  });

  // On session destroying (pre-close): checkpoint while context is still alive
  events.on('session:destroying', async ({ userId, reason }) => {
    const context = activeSessions.get(userId);
    if (context) {
      if (reason !== 'storage_reset') {
        await checkpoint(userId, context, reason).catch(() => {});
      }
      activeSessions.delete(userId);
    }
  });

  // On session destroyed (post-close): cleanup tracking if not already done
  events.on('session:destroyed', async ({ userId }) => {
    activeSessions.delete(userId);
  });

  // On shutdown: checkpoint all remaining sessions
  events.on('server:shutdown', async () => {
    for (const [userId, context] of activeSessions) {
      await checkpoint(userId, context, 'shutdown').catch(() => {});
    }
    activeSessions.clear();
  });

  async function readJsonSafe(filePath) {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  async function listProfilesData() {
    const profileMap = new Map(); // userId -> profile summary
    const rootDir = path.resolve(profileDir);

    // 1. Scan persisted profiles on disk
    let entries = [];
    try {
      entries = await fs.readdir(rootDir, { withFileTypes: true });
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const hash = entry.name;
      const userDir = path.join(rootDir, hash);
      const metaPath = path.join(userDir, 'meta.json');
      const storageStatePath = path.join(userDir, 'storage-state.json');

      const [meta, state, stat] = await Promise.all([
        readJsonSafe(metaPath),
        readJsonSafe(storageStatePath),
        fs.stat(storageStatePath).catch(() => fs.stat(userDir).catch(() => null)),
      ]);

      if (!meta && !state) continue;

      const userId = meta?.userId ? String(meta.userId) : hash;
      const cookies = Array.isArray(state?.cookies) ? state.cookies : [];
      const origins = Array.isArray(state?.origins) ? state.origins : [];
      const domains = [...new Set(cookies.map((c) => c?.domain).filter(Boolean))];
      const updatedAt = meta?.updatedAt || (stat?.mtime ? stat.mtime.toISOString() : null);

      profileMap.set(userId, {
        userId,
        hash,
        active: false,
        tabsCount: 0,
        persisted: Boolean(state),
        cookiesCount: cookies.length,
        originsCount: origins.length,
        domains,
        updatedAt,
        sizeBytes: stat?.size || 0,
      });
    }

    // 2. Merge live active sessions from memory
    const liveSessions = ctx.sessions instanceof Map ? ctx.sessions : null;
    for (const [userId, context] of activeSessions) {
      const uid = String(userId);
      const { userDir } = getUserPersistencePaths(profileDir, uid);
      const hash = path.basename(userDir);
      let tabsCount = 0;
      try {
        const sess = liveSessions?.get(uid);
        if (sess?.tabGroups) {
          for (const group of sess.tabGroups.values()) {
            tabsCount += group.size || 0;
          }
        } else if (typeof context?.pages === 'function') {
          tabsCount = context.pages().length;
        }
      } catch {
        tabsCount = 0;
      }

      const existing = profileMap.get(uid);
      if (existing) {
        existing.active = true;
        existing.tabsCount = tabsCount;
      } else {
        profileMap.set(uid, {
          userId: uid,
          hash,
          active: true,
          tabsCount,
          persisted: false,
          cookiesCount: 0,
          originsCount: 0,
          domains: [],
          updatedAt: new Date().toISOString(),
          sizeBytes: 0,
        });
      }
    }

    const profiles = [...profileMap.values()].sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });

    return profiles;
  }

  async function handleListProfiles(req, res) {
    try {
      let profiles = await listProfilesData();

      if (req.query.active === 'true' || req.query.active === '1') {
        profiles = profiles.filter((p) => p.active);
      } else if (req.query.active === 'false' || req.query.active === '0') {
        profiles = profiles.filter((p) => !p.active);
      }

      if (req.query.domain) {
        const needle = String(req.query.domain).toLowerCase();
        profiles = profiles.filter((p) =>
          p.domains.some((d) => String(d).toLowerCase().includes(needle))
        );
      }

      if (req.query.q) {
        const needle = String(req.query.q).toLowerCase();
        profiles = profiles.filter(
          (p) =>
            p.userId.toLowerCase().includes(needle) ||
            p.domains.some((d) => String(d).toLowerCase().includes(needle))
        );
      }

      const activeCount = profiles.filter((p) => p.active).length;
      const persistedCount = profiles.filter((p) => p.persisted).length;

      res.json({
        ok: true,
        count: profiles.length,
        activeCount,
        persistedCount,
        profileDir: path.resolve(profileDir),
        profiles,
      });
    } catch (err) {
      log('error', 'list profiles failed', { reqId: req.reqId, error: err.message });
      res.status(500).json({ error: ctx.safeError(err) });
    }
  }

  async function resolveStorageState(userId) {
    const context = activeSessions.get(userId) || ctx.sessions?.get(userId)?.context;
    const { metaPath, storageStatePath } = getUserPersistencePaths(profileDir, userId);

    if (context) {
      const state = await context.storageState(ctx.persistenceStorageStateOptions);
      await checkpoint(userId, undefined, 'storage_export', state);
      const meta = await readJsonSafe(metaPath);
      return { state, active: true, persisted: true, updatedAt: meta?.updatedAt || new Date().toISOString() };
    }

    const persistedPath = await loadPersistedStorageState(profileDir, userId, logger);
    if (persistedPath) {
      const [state, meta] = await Promise.all([
        readJsonSafe(persistedPath),
        readJsonSafe(metaPath),
      ]);
      if (state) {
        return { state, active: false, persisted: true, updatedAt: meta?.updatedAt || null };
      }
    }

    return null;
  }

  async function handleGetStorageState(req, res) {
    const userId = ctx.normalizeUserId(req.params.userId);
    try {
      const resolved = await resolveStorageState(userId);
      if (!resolved) {
        return res.status(404).json({ error: `No active or persisted profile for userId="${userId}"` });
      }
      log('info', 'storage_state exported', {
        reqId: req.reqId,
        userId,
        active: resolved.active,
        cookies: resolved.state.cookies?.length || 0,
        origins: resolved.state.origins?.length || 0,
      });
      res.json(resolved.state);
    } catch (err) {
      log('error', 'storage_state export failed', { reqId: req.reqId, userId, error: err.message });
      res.status(500).json({ error: ctx.safeError(err) });
    }
  }

  async function handleGetProfile(req, res) {
    const userId = ctx.normalizeUserId(req.params.userId);
    try {
      const resolved = await resolveStorageState(userId);
      if (!resolved) {
        return res.status(404).json({ error: `No active or persisted profile for userId="${userId}"` });
      }
      const cookies = Array.isArray(resolved.state.cookies) ? resolved.state.cookies : [];
      const origins = Array.isArray(resolved.state.origins) ? resolved.state.origins : [];
      const domains = [...new Set(cookies.map((c) => c?.domain).filter(Boolean))];
      res.json({
        ok: true,
        userId,
        active: resolved.active,
        persisted: resolved.persisted,
        updatedAt: resolved.updatedAt,
        cookiesCount: cookies.length,
        originsCount: origins.length,
        domains,
        cookies,
        origins,
      });
    } catch (err) {
      log('error', 'get profile failed', { reqId: req.reqId, userId, error: err.message });
      res.status(500).json({ error: ctx.safeError(err) });
    }
  }

  async function handleDeleteProfile(req, res) {
    const userId = ctx.normalizeUserId(req.params.userId);
    if (resettingUsers.has(userId)) {
      return res.status(409).json({ error: 'storage state reset already in progress' });
    }

    resettingUsers.add(userId);
    try {
      const clearedLive = await ctx.destroySession(userId, { reason: 'storage_reset' });
      await checkpointPromises.get(userId)?.catch(() => {});

      const { userDir, storageStatePath, metaPath } = getUserPersistencePaths(profileDir, userId);
      const removedPersisted = await removeIfExists(storageStatePath);
      await removeIfExists(metaPath);
      await fs.rm(userDir, { recursive: true, force: true }).catch(() => {});

      log('info', 'session storage state reset', {
        reqId: req.reqId,
        userId,
        clearedLive,
        removedPersisted,
      });
      res.json({ ok: true, userId, clearedLive, removedPersisted });
    } catch (err) {
      log('error', 'storage state reset failed', { reqId: req.reqId, userId, error: err.message });
      res.status(500).json({ error: ctx.safeError(err) });
    } finally {
      resettingUsers.delete(userId);
    }
  }

  app.get('/profiles', ctx.auth(), handleListProfiles);
  app.get('/sessions', ctx.auth(), handleListProfiles);
  app.get('/profiles/:userId', ctx.auth(), handleGetProfile);
  app.get('/sessions/:userId/storage_state', ctx.auth(), handleGetStorageState);
  app.delete('/profiles/:userId', ctx.auth(), handleDeleteProfile);
  app.delete('/sessions/:userId/storage_state', ctx.auth(), handleDeleteProfile);

  log('info', 'persistence plugin: registered GET/DELETE /profiles, /sessions, /sessions/:userId/storage_state');
}
