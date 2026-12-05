export type AuthState = {
  email: string | null;
  configured: boolean;
};

let cached: AuthState | null = null;
let pending: Promise<AuthState> | null = null;

export function setAuthState(state: AuthState | null) {
  cached = state;
}

export function fetchAuthState(refresh = false) {
  if (!refresh && cached) return Promise.resolve(cached);
  if (!refresh && pending) return pending;

  const request = (async (): Promise<AuthState> => {
    try {
      const response = await fetch("/api/auth/me", { cache: "no-store" });
      if (!response.ok) throw new Error(`Auth check failed (${response.status})`);
      const state = (await response.json()) as AuthState;
      cached = state;
      return state;
    } catch {
      // A transient network/database failure must not sign the user out, so
      // keep the last known state (falling back to local-only mode if unknown).
      const state = cached ?? { email: null, configured: false };
      cached = state;
      return state;
    }
  })();

  pending = request;
  void request.finally(() => {
    if (pending === request) pending = null;
  });
  return request;
}
