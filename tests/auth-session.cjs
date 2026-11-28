// Regression coverage for auth persistence and API authorization. The app is
// TypeScript/React Native, so these tests transpile the two modules and supply
// small VM mocks instead of booting Expo.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const USER = { id: 17, roles: ['ev360_customer'], name: 'Test User' };

function loadTs(relativePath, mocks, options = {}) {
  const filename = path.join(root, relativePath);
  const js = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      ...(options.jsx ? { jsx: ts.JsxEmit.React } : {}),
    },
  }).outputText;
  const module = { exports: {} };
  const sandbox = {
    module, exports: module.exports, Promise, JSON, Error, console,
    ...(options.globals || {}),
    require(id) {
      if (Object.hasOwn(mocks, id)) return mocks[id];
      throw new Error(`Unexpected import ${id} from ${relativePath}`);
    },
  };
  vm.runInNewContext(js, sandbox, { filename });
  return module.exports;
}

function makeStore(secureStore, apiClient = { get: async () => ({ data: { user: USER } }) }) {
  let state;
  const set = (patch) => { state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }; };
  const get = () => state;
  const zustand = { create: (initializer) => {
    state = initializer(set, get, {});
    return Object.assign(() => state, { getState: get, setState: set });
  } };
  const storageKeys = {
    AUTH_SESSION: 'ev360_auth_session',
    AUTH_TOKEN: 'ev360_auth_token',
    USER_DATA: 'ev360_user_data',
  };
  const exported = loadTs('src/store/authStore.ts', {
    zustand, 'expo-secure-store': secureStore,
    '../types': {}, '../constants/api': { STORAGE_KEYS: storageKeys },
    './apiClient': { default: apiClient },
  });
  return { store: exported.useAuthStore, storageKeys };
}

function secureStore(seed = {}) {
  const data = new Map(Object.entries(seed));
  const calls = [];
  return {
    data, calls,
    async getItemAsync(key) { calls.push(['get', key]); return data.get(key) ?? null; },
    async setItemAsync(key, value) { calls.push(['set', key, value]); data.set(key, value); },
    async deleteItemAsync(key) { calls.push(['delete', key]); data.delete(key); },
  };
}

function axiosHeaders(initial = {}) {
  const values = { ...initial };
  const headers = {
    values,
    has(name) { return Object.keys(values).some((key) => key.toLowerCase() === name.toLowerCase()); },
    get(name) { return values[Object.keys(values).find((key) => key.toLowerCase() === name.toLowerCase())]; },
    set(name, value) { values[name] = value; },
  };
  Object.defineProperty(headers, 'Authorization', {
    get() { return headers.get('Authorization'); },
    set(value) { headers.set('Authorization', value); },
  });
  if (headers.has('Authorization')) headers.Authorization = headers.get('Authorization');
  return headers;
}

async function run(name, fn) {
  try { await fn(); console.log(`ok - ${name}`); }
  catch (error) { console.error(`not ok - ${name}\n${error.stack}`); process.exitCode = 1; }
}

(async () => {
  await run('setAuth persists the secure session before exposing authenticated state', async () => {
    const secure = secureStore();
    const { store, storageKeys } = makeStore(secure);
    const pending = store.getState().setAuth('access-token', USER);
    assert.equal(store.getState().isAuthenticated, false, 'auth must wait for persistence');
    await pending;
    assert.deepEqual(JSON.parse(secure.data.get(storageKeys.AUTH_SESSION)), { token: 'access-token', user: USER });
    assert.equal(store.getState().isAuthenticated, true);
    const sessionWrite = secure.calls.findIndex(([op, key]) => op === 'set' && key === storageKeys.AUTH_SESSION);
    assert.ok(sessionWrite >= 0, 'session was written');
  });

  await run('failed secure persistence does not create a memory-only login', async () => {
    const secure = secureStore();
    secure.setItemAsync = async () => { throw new Error('secure storage unavailable'); };
    const { store } = makeStore(secure);
    await assert.rejects(store.getState().setAuth('access-token', USER));
    assert.equal(store.getState().isAuthenticated, false);
    assert.equal(store.getState().token, null);
  });

  await run('foreground validation uses memory and keeps cached auth after 401', async () => {
    const secure = secureStore();
    const api = { get: async () => { const error = new Error('unauthorized'); error.status = 401; throw error; } };
    const { store } = makeStore(secure, api);
    store.setState({ token: 'live-token', user: USER, isAuthenticated: true, isLoading: false });
    await store.getState().loadAndValidateAuth(false);
    assert.equal(store.getState().token, 'live-token');
    assert.equal(store.getState().user.id, USER.id);
    assert.equal(store.getState().isAuthenticated, true);
    assert.equal(secure.calls.some(([op]) => op === 'get'), false, 'foreground should not reread storage');
  });

  await run('API interceptor prefers in-memory token and preserves explicit Authorization', async () => {
    const secure = secureStore({ ev360_auth_token: 'stale-token' });
    let requestHandler;
    const axios = { create: () => ({
      interceptors: { request: { use: (fn) => { requestHandler = fn; } }, response: { use: () => {} } },
    }) };
    const authState = { token: 'current-token' };
    const zustandStore = { useAuthStore: { getState: () => authState } };
    loadTs('src/api/client.ts', {
      axios: { __esModule: true, default: axios }, 'expo-secure-store': secure,
      '../constants/api': { API_BASE_URL: 'https://test.invalid', API_TIMEOUT: 1000, STORAGE_KEYS: { AUTH_SESSION: 'ev360_auth_session', AUTH_TOKEN: 'ev360_auth_token' } },
      '../store/authStore': zustandStore,
    });
    assert.ok(requestHandler, 'request interceptor registered');
    const config = { headers: axiosHeaders() };
    await requestHandler(config);
    assert.equal(config.headers.get('Authorization'), 'Bearer current-token');
    const explicit = { headers: axiosHeaders({ Authorization: 'Bearer caller-token' }) };
    await requestHandler(explicit);
    assert.equal(explicit.headers.get('Authorization'), 'Bearer caller-token');
    assert.equal(secure.calls.length, 0, 'API interceptor must not read SecureStore');
  });

  await run('cold start restores the single session and preserves it after a 401', async () => {
    const secure = secureStore({ ev360_auth_session: JSON.stringify({ token: 'saved-token', user: USER }) });
    const api = { get: async () => { throw Object.assign(new Error('unauthorized'), { status: 401 }); } };
    const { store } = makeStore(secure, api);
    await store.getState().loadAndValidateAuth(true);
    assert.equal(store.getState().token, 'saved-token');
    assert.equal(store.getState().user.id, USER.id);
    assert.equal(store.getState().isAuthenticated, true);
    assert.equal(secure.calls.some(([op]) => op === 'delete'), false);
  });

  await run('offline startup keeps the cached session authenticated', async () => {
    const secure = secureStore({ ev360_auth_session: JSON.stringify({ token: 'saved-token', user: USER }) });
    const { store } = makeStore(secure, { get: async () => { throw new Error('offline'); } });
    await store.getState().loadAndValidateAuth(true);
    assert.equal(store.getState().isAuthenticated, true);
    assert.equal(store.getState().token, 'saved-token');
    assert.equal(store.getState().user.id, USER.id);
    assert.equal(JSON.parse(secure.data.get('ev360_auth_session')).token, 'saved-token');
  });

  await run('cold start migrates legacy token and user into the single session record', async () => {
    const secure = secureStore({ ev360_auth_token: 'legacy-token', ev360_user_data: JSON.stringify(USER) });
    const { store } = makeStore(secure);
    await store.getState().loadAndValidateAuth(true);
    assert.equal(store.getState().token, 'legacy-token');
    assert.equal(store.getState().isAuthenticated, true);
    // The profile API mock succeeds and refreshes the migrated secure session.
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(JSON.parse(secure.data.get('ev360_auth_session')), { token: 'legacy-token', user: USER });
  });

  await run('legacy token without a cached user can recover the profile', async () => {
    const secure = secureStore({ ev360_auth_token: 'token-only' });
    let profileCalls = 0;
    const api = { get: async () => { profileCalls++; return { data: { user: USER } }; } };
    const { store } = makeStore(secure, api);
    await store.getState().loadAndValidateAuth(true);
    assert.equal(profileCalls, 1);
    assert.equal(store.getState().token, 'token-only');
    assert.equal(store.getState().user.id, USER.id);
    assert.equal(store.getState().isAuthenticated, true);
  });

  await run('signed-out marker prevents leftover legacy credentials from restoring auth', async () => {
    const secure = secureStore({ ev360_auth_token: 'old-token', ev360_user_data: JSON.stringify(USER) });
    const { store } = makeStore(secure);
    await store.getState().clearAuth();
    assert.equal(secure.data.get('ev360_auth_session'), 'null');
    // Simulate old records surviving a partial native-storage cleanup.
    secure.data.set('ev360_auth_token', 'old-token');
    secure.data.set('ev360_user_data', JSON.stringify(USER));
    const restarted = makeStore(secure);
    await restarted.store.getState().loadAndValidateAuth(true);
    assert.equal(restarted.store.getState().isAuthenticated, false);
    assert.equal(restarted.store.getState().token, null);
  });

  await run('late profile validation cannot overwrite logout or a newer session', async () => {
    let resolveProfile;
    const api = { get: () => new Promise((resolve) => { resolveProfile = resolve; }) };
    const secure = secureStore({ ev360_auth_session: JSON.stringify({ token: 'old-token', user: USER }) });
    const { store } = makeStore(secure, api);
    const validation = store.getState().loadAndValidateAuth(true);
    await new Promise((resolve) => setImmediate(resolve));
    await store.getState().clearAuth();
    resolveProfile({ data: { user: { ...USER, name: 'Late response' } } });
    await validation;
    assert.equal(store.getState().isAuthenticated, false);
    assert.equal(store.getState().token, null);

    const second = makeStore(secure, api);
    await second.store.getState().setAuth('new-token', { ...USER, name: 'New login' });
    const nextValidation = second.store.getState().loadAndValidateAuth(false);
    await new Promise((resolve) => setImmediate(resolve));
    await second.store.getState().setAuth('newer-token', { ...USER, name: 'Newest login' });
    resolveProfile({ data: { user: { ...USER, name: 'Stale response' } } });
    await nextValidation;
    assert.equal(second.store.getState().token, 'newer-token');
    assert.equal(second.store.getState().user.name, 'Newest login');

    const third = makeStore(secure, api);
    await third.store.getState().setAuth('profile-token', USER);
    const profileValidation = third.store.getState().loadAndValidateAuth(false);
    await new Promise((resolve) => setImmediate(resolve));
    third.store.getState().updateUser({ ...USER, name: 'Edited profile' });
    resolveProfile({ data: { user: { ...USER, name: 'Stale profile response' } } });
    await profileValidation;
    assert.equal(third.store.getState().user.name, 'Edited profile');
  });

  await run('RootNavigator revalidates only after a long authenticated background', async () => {
    let now = 100000;
    const effects = [];
    let appStateListener;
    const calls = [];
    const authState = {
      isLoading: false,
      isAuthenticated: true,
      loadAndValidateAuth: async (initial) => { calls.push(initial); },
      isTechnician: () => false,
    };
    const React = {
      __esModule: true,
      default: { createElement: (...args) => ({ args }) },
      useEffect: (effect) => effects.push(effect),
      useRef: (current) => ({ current }),
      useCallback: (fn) => fn,
    };
    const stack = { Navigator: 'Navigator', Screen: 'Screen' };
    const reactNative = {
      ActivityIndicator: 'ActivityIndicator', View: 'View',
      StyleSheet: { create: (value) => value },
      AppState: {
        currentState: 'active',
        addEventListener: (event, listener) => { appStateListener = listener; return { remove() {} }; },
      },
    };
    const navigation = {
      NavigationContainer: 'NavigationContainer',
      useNavigationContainerRef: () => ({ isReady: () => false, navigate() {} }),
    };
    const fakeDate = class extends Date { static now() { return now; } };
    const rootNavigator = loadTs('src/navigation/RootNavigator.tsx', {
      react: React,
      '@react-navigation/native': navigation,
      '@react-navigation/native-stack': { createNativeStackNavigator: () => stack },
      'react-native': reactNative,
      '../store/authStore': { useAuthStore: Object.assign(() => authState, { getState: () => authState }) },
      '../types': {},
      './AuthNavigator': 'AuthNavigator',
      './CustomerNavigator': 'CustomerNavigator',
      './TechnicianNavigator': 'TechnicianNavigator',
      '../utils/pushNotifications': { usePushNotifications() {} },
      '../theme': { COLORS: { primary: '#fff', bgDark: '#000' } },
    }, { jsx: true, globals: { Date: fakeDate } });

    rootNavigator.default();
    for (const effect of effects) effect();
    assert.deepEqual(calls, [true], 'mount should perform startup validation');
    assert.equal(typeof appStateListener, 'function');

    appStateListener('background');
    now += 2000;
    appStateListener('active');
    assert.deepEqual(calls, [true], 'brief system dialog must not revalidate');

    appStateListener('inactive');
    now += 2000;
    appStateListener('active');
    assert.deepEqual(calls, [true], 'inactive transition must not count as long background');

    appStateListener('background');
    now += 30001;
    appStateListener('active');
    assert.deepEqual(calls, [true, false], 'long background should silently revalidate');
  });
})();
