import { create } from 'zustand';
import * as SecureStore from 'expo-secure-store';
import { User, UserRole } from '../types';
import { STORAGE_KEYS } from '../constants/api';

interface AuthState {
  token: string | null;
  user: User | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  setAuth: (token: string, user: User) => Promise<void>;
  clearAuth: () => Promise<void>;
  updateUser: (user: User) => void;
  loadAndValidateAuth: (isInitial?: boolean) => Promise<void>;
  hasRole: (role: UserRole) => boolean;
  isTechnician: () => boolean;
  isCustomer: () => boolean;
}

// Serialize writes so an older login/profile save cannot overwrite a later logout.
let storageQueue: Promise<void> = Promise.resolve();
let sessionRevision = 0;
function writeStorage(work: () => Promise<void>): Promise<void> {
  const pending = storageQueue.then(work);
  storageQueue = pending.catch(() => {});
  return pending;
}
function isUser(value: unknown): value is User {
  const user = value as User | null;
  return !!user && typeof user.id === 'number' && user.id > 0 && Array.isArray(user.roles);
}
function saveSession(token: string, user: User): Promise<void> {
  return SecureStore.setItemAsync(STORAGE_KEYS.AUTH_SESSION, JSON.stringify({ token, user }));
}

export const useAuthStore = create<AuthState>((set, get) => ({
  token: null,
  user: null,
  isLoading: true,
  isAuthenticated: false,

  setAuth: async (token, user) => {
    if (!token || !isUser(user)) throw new Error('Invalid login response. Please try again.');
    const revision = ++sessionRevision;
    try {
      // One secure record avoids a saved token being separated from its profile.
      await writeStorage(() => saveSession(token, user));
    } catch (error) {
      // Surface only the native error code, never the token or session payload.
      const rawCode = (error as { code?: unknown })?.code;
      const code = typeof rawCode === 'string' && /^[A-Z0-9_]{1,80}$/.test(rawCode)
        ? rawCode : 'SECURE_STORAGE_UNAVAILABLE';
      console.warn('[Auth] Secure session write failed:', code);
      throw new Error(`Unable to save your login securely (${code}). Please try again.`);
    }
    if (revision === sessionRevision) {
      set({ token, user, isAuthenticated: true, isLoading: false });
    }
  },

  clearAuth: async () => {
    ++sessionRevision;
    set({ token: null, user: null, isAuthenticated: false, isLoading: false });
    await writeStorage(async () => {
      // A signed-out marker takes precedence over any legacy records still on disk.
      try {
        await SecureStore.setItemAsync(STORAGE_KEYS.AUTH_SESSION, 'null');
      } catch {
        await SecureStore.deleteItemAsync(STORAGE_KEYS.AUTH_SESSION).catch(() => {});
      }
      await Promise.all([
        SecureStore.deleteItemAsync(STORAGE_KEYS.AUTH_TOKEN).catch(() => {}),
        SecureStore.deleteItemAsync(STORAGE_KEYS.USER_DATA).catch(() => {}),
      ]);
    });
  },

  updateUser: (user) => {
    const token = get().token;
    if (!token || !isUser(user)) return;
    ++sessionRevision;
    set({ user });
    writeStorage(() => saveSession(token, user)).catch(() => {
      console.warn('[Auth] Could not persist the updated profile.');
    });
  },

  loadAndValidateAuth: async (isInitial = false) => {
    const revision = sessionRevision;
    let { token, user: cachedUser } = get();
    if (isInitial && !get().isAuthenticated) set({ isLoading: true });

    // Foreground checks use the active session. A permission dialog must never
    // replace in-memory authentication with a transient SecureStore read failure.
    if (!token && isInitial) {
      await storageQueue;
      if (revision !== sessionRevision) return;
      try {
        const record = await SecureStore.getItemAsync(STORAGE_KEYS.AUTH_SESSION);
        if (record !== null) {
          const session = JSON.parse(record);
          token = typeof session?.token === 'string' ? session.token : null;
          cachedUser = isUser(session?.user) ? session.user : null;
        } else {
          // Upgrade existing installations without forcing users to log in again.
          token = await SecureStore.getItemAsync(STORAGE_KEYS.AUTH_TOKEN);
          const profile = await SecureStore.getItemAsync(STORAGE_KEYS.USER_DATA);
          try {
            const user = profile ? JSON.parse(profile) : null;
            cachedUser = isUser(user) ? user : null;
          } catch { cachedUser = null; }
        }
      } catch {
        // Keep persisted credentials intact so a later startup can retry.
        if (revision === sessionRevision) set({ isLoading: false });
        return;
      }
    }
    if (revision !== sessionRevision) return;
    if (!token) {
      if (isInitial) set({ isLoading: false });
      return;
    }
    if (cachedUser) {
      set({ token, user: cachedUser, isAuthenticated: true, isLoading: false });
    }

    try {
      const { default: apiClient } = await import('./apiClient');
      const response = await apiClient.get('/auth/profile', {
        headers: { Authorization: `Bearer ${token}` },
        timeout: 8000,
      });
      if (revision !== sessionRevision) return;
      const user = response.data?.user;
      if (!isUser(user)) return;
      set({ token, user, isAuthenticated: true, isLoading: false });
      const sessionToken = token;
      await writeStorage(async () => {
        if (revision === sessionRevision) await saveSession(sessionToken, user);
      }).catch(() => { console.warn('[Auth] Could not refresh the saved session.'); });
    } catch (error) {
      const status = (error as { status?: number })?.status;
      console.warn('[Auth] Session validation deferred:', status ?? 'network');
      // Validation is advisory. A single 401 (including a WordPress cookie/nonce
      // conflict) must not destroy credentials. Protected API calls still enforce
      // server authorization and surface expired/revoked-token errors to callers.
    } finally {
      if (revision === sessionRevision) set({ isLoading: false });
    }
  },

  hasRole: (role: UserRole) => {
    const user = get().user;
    return user?.roles?.includes(role) ?? false;
  },

  isTechnician: () => {
    const user = get().user;
    return (
      user?.roles?.includes('ev360_technician') === true ||
      user?.roles?.includes('administrator') === true
    );
  },

  isCustomer: () => {
    const user = get().user;
    return user?.roles?.includes('ev360_customer') === true;
  },
}));