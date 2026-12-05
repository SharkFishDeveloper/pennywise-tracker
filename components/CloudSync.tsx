"use client";

import { useEffect } from "react";
import { fetchAuthState } from "@/lib/auth-client";
import {
  AUTH_EVENT,
  SYNC_FORCE_EVENT,
  SYNC_STATUS_EVENT,
  applySnapshot,
  clearLocalData,
  decodePayload,
  encodePayload,
  hashSnapshot,
  hasData,
  isSnapshot,
  readSnapshot,
  registerChangeHooks,
  supportsCompression,
} from "@/lib/cloud-sync";

const PUSH_DELAY = 10_000;
const MAX_WAIT = 120_000;
const PULL_COOLDOWN = 120_000;
const ACCOUNT_KEY = "pennywise.cloud.account";

type Status = "idle" | "pending" | "saving" | "saved" | "error";

const state = {
  email: null as string | null,
  dirty: false,
  firstDirtyAt: 0,
  timer: null as ReturnType<typeof setTimeout> | null,
  maxTimer: null as ReturnType<typeof setTimeout> | null,
  lastPullAt: 0,
  lastHash: null as string | null,
  pushing: false,
  pulling: false,
};

function setStatus(status: Status, detail?: string) {
  window.dispatchEvent(
    new CustomEvent(SYNC_STATUS_EVENT, { detail: { status, detail } }),
  );
}

// Server-assigned version of the last snapshot this client has seen. Using the
// server's value (never the local clock) keeps pull/push comparisons correct
// across devices whose clocks disagree.
function versionKey(email: string) {
  return `pennywise.cloud.version.${email}`;
}

function hasVersion(email: string) {
  return window.localStorage.getItem(versionKey(email)) !== null;
}

function readVersion(email: string) {
  const raw = window.localStorage.getItem(versionKey(email));
  if (raw !== null) {
    const value = Number(raw);
    return Number.isFinite(value) ? value : 0;
  }
  // Existing users have a timestamp from the old protocol; seed from it so the
  // first sync after upgrading does not look like a brand new account.
  const legacy = Number(window.localStorage.getItem(`pennywise.cloud.time.${email}`));
  return Number.isFinite(legacy) ? legacy : 0;
}

function writeVersion(email: string, value: number) {
  window.localStorage.setItem(versionKey(email), String(value));
}

function readHash(email: string) {
  return window.localStorage.getItem(`pennywise.cloud.hash.${email}`);
}

function writeHash(email: string, value: string) {
  window.localStorage.setItem(`pennywise.cloud.hash.${email}`, value);
}

function clearTimers() {
  if (state.timer) clearTimeout(state.timer);
  if (state.maxTimer) clearTimeout(state.maxTimer);
  state.timer = null;
  state.maxTimer = null;
}

let activePush: Promise<void> | null = null;

function push() {
  if (activePush) return activePush;
  activePush = runPush().finally(() => {
    activePush = null;
  });
  return activePush;
}

export async function flushCloudSave() {
  if (activePush) await activePush.catch(() => {});
  if (state.email && state.dirty) await push();
}

async function runPush() {
  const email = state.email;
  if (!email || state.pushing || !state.dirty) return;

  clearTimers();
  state.dirty = false;
  state.firstDirtyAt = 0;
  state.pushing = true;
  setStatus("saving");

  try {
    const payload = await readSnapshot();
    const hash = await hashSnapshot(payload);
    if (hash === state.lastHash) {
      setStatus("saved", "Already up to date");
      return;
    }
    // Tell the server which version this change is based on so it can reject
    // the write instead of silently overwriting a newer cloud snapshot.
    const baseVersion = readVersion(email);
    // Before the first successful sync under the versioned protocol there is no
    // reliable base (the cloud may still hold an old-clock timestamp), so keep
    // the local snapshot instead of adopting the remote one. Without this the
    // first push conflicts and a budget-less remote snapshot wipes local data.
    const firstSync = !hasVersion(email);
    const body = JSON.stringify({
      ...(await encodePayload(payload)),
      baseVersion,
      ...(firstSync ? { force: true } : {}),
    });
    const response = await fetch("/api/sync", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        ...(supportsCompression() ? { "X-Sync-Gzip": "1" } : {}),
      },
      body,
      keepalive: body.length < 60_000,
    });
    if (!response.ok) throw new Error("Cloud save failed");
    const result = (await response.json()) as {
      ok?: boolean;
      payload?: unknown;
      compressed?: string;
      updatedAt?: number;
    };

    if (result.ok === false) {
      const remote = await decodePayload(result);
      if (!isSnapshot(remote)) throw new Error("Invalid cloud snapshot");
      await applySnapshot(remote);
      writeVersion(email, Number(result.updatedAt) || baseVersion);
      state.lastHash = await hashSnapshot(remote);
      writeHash(email, state.lastHash);
      setStatus("saved", "Updated from cloud");
    } else {
      writeVersion(email, Number(result.updatedAt) || baseVersion);
      state.lastHash = hash;
      writeHash(email, hash);
      setStatus("saved");
    }
  } catch {
    state.dirty = true;
    setStatus("error", "Cloud save failed");
  } finally {
    state.pushing = false;
    if (state.dirty && state.email) {
      state.timer = setTimeout(() => void push(), PUSH_DELAY);
    }
  }
}

function schedulePush() {
  if (!state.dirty) state.firstDirtyAt = Date.now();
  state.dirty = true;
  if (!state.email) {
    setStatus("pending");
    return;
  }
  setStatus("pending");

  if (state.timer) clearTimeout(state.timer);
  state.timer = setTimeout(() => void push(), PUSH_DELAY);

  if (!state.maxTimer) {
    const wait = Math.max(0, MAX_WAIT - (Date.now() - state.firstDirtyAt));
    state.maxTimer = setTimeout(() => void push(), wait);
  }
}

async function pull(force = false) {
  const email = state.email;
  if (!email || state.pushing || state.pulling) return;
  // Local edits are waiting to be pushed; a read now would just be discarded.
  if (state.dirty) return;
  if (!force && Date.now() - state.lastPullAt < PULL_COOLDOWN) return;
  state.lastPullAt = Date.now();

  state.pulling = true;
  try {
    const localSnapshot = await readSnapshot();
    const localHasData = hasData(localSnapshot);
    const version = readVersion(email);
    // When there is nothing local to protect, ask for the full snapshot so an
    // empty/evicted database can be rebuilt from the cloud.
    const since = localHasData ? version : 0;
    const response = await fetch(`/api/sync${since ? `?since=${since}` : ""}`, {
      cache: "no-store",
      headers: supportsCompression() ? { "X-Sync-Gzip": "1" } : {},
    });
    if (!response.ok) throw new Error("Cloud load failed");
    const result = (await response.json()) as {
      unchanged?: boolean;
      payload?: unknown;
      compressed?: string;
      updatedAt?: number;
    };

    if (result.unchanged) {
      writeVersion(email, Number(result.updatedAt) || version);
      return;
    }

    const remoteAt = Number(result.updatedAt) || 0;
    const remote = await decodePayload(result);

    if (state.dirty) return;

    if (remoteAt > 0 && isSnapshot(remote)) {
      if (hasData(remote)) {
        await applySnapshot(remote);
        writeVersion(email, remoteAt);
        state.lastHash = await hashSnapshot(remote);
        writeHash(email, state.lastHash);
        setStatus("saved", "Restored from cloud");
      } else if (localHasData) {
        state.dirty = true;
        state.lastHash = null;
        await push();
      }
    } else if (remoteAt === 0 && localHasData) {
      // No cloud snapshot yet: seed it from the local database.
      state.dirty = true;
      state.lastHash = null;
      await push();
    }
  } catch {
    setStatus("error", "Cloud load failed");
  } finally {
    state.pulling = false;
  }
}

async function setup(email: string | null) {
  const keepDirty = state.dirty;
  if (state.email && state.email !== email) {
    if (activePush) await activePush.catch(() => {});
    if (state.dirty && state.email) await push();
  }
  clearTimers();
  const previous = window.localStorage.getItem(ACCOUNT_KEY);
  // Only wipe local data when a *different* account signs in. Signing out (or
  // an expired session) must never delete local data, otherwise a lost or
  // delayed cloud copy leaves the user with nothing after signing back in.
  const accountChanged = Boolean(previous && email && previous !== email);
  if (accountChanged) {
    await clearLocalData();
  }
  if (email) {
    window.localStorage.setItem(ACCOUNT_KEY, email);
  }
  state.email = email;
  state.lastPullAt = 0;
  state.pushing = false;
  state.pulling = false;
  state.firstDirtyAt = 0;

  if (!email) {
    state.dirty = false;
    state.lastHash = null;
    setStatus("idle");
    return;
  }

  // Detect unsaved local changes by comparing the database to the hash of the
  // last snapshot we synced. This survives reloads without relying on a clock.
  const localSnapshot = await readSnapshot();
  const localHasData = hasData(localSnapshot);
  const syncedHash = readHash(email);
  state.lastHash = syncedHash;

  let dirty: boolean;
  if (accountChanged) {
    dirty = false;
  } else if (localHasData) {
    dirty = (await hashSnapshot(localSnapshot)) !== syncedHash;
  } else {
    dirty = keepDirty;
  }

  state.dirty = dirty;
  state.firstDirtyAt = dirty ? Date.now() : 0;

  if (dirty) await push();
  else await pull(true);
}

const CloudSync = () => {
  useEffect(() => {
    let mounted = true;
    registerChangeHooks(schedulePush);

    const onAuth = (event: Event) => {
      const email = (event as CustomEvent<{ email?: string | null }>).detail?.email ?? null;
      void setup(email);
    };
    const onVisibility = () => {
      if (!state.email) return;
      if (document.visibilityState === "hidden") {
        if (state.dirty) void push();
      } else {
        void pull();
      }
    };
    const onPageHide = () => {
      if (state.dirty) void push();
    };
    const onForcePush = () => {
      if (!state.email) return;
      state.dirty = true;
      void push();
    };

    window.addEventListener(AUTH_EVENT, onAuth);
    window.addEventListener(SYNC_FORCE_EVENT, onForcePush);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);

    void fetchAuthState()
      .then((data) => {
        if (mounted) void setup(data.email);
      })
      .catch(() => setStatus("error", "Cloud unavailable"));

    return () => {
      mounted = false;
      window.removeEventListener(AUTH_EVENT, onAuth);
      window.removeEventListener(SYNC_FORCE_EVENT, onForcePush);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      clearTimers();
    };
  }, []);

  return null;
};

export default CloudSync;
