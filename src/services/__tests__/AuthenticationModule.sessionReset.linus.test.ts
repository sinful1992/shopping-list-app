/**
 * Task 241 (ada #17540): sign-out wipes the local lists and items, so the
 * caches built on them (which trips were backfilled, predicted prices) must be
 * reset too, after the wipe and before Firebase sign-out completes.
 */
jest.mock('@env', () => ({ GOOGLE_WEB_CLIENT_ID: 'test-client-id' }), { virtual: true });

const mockCalls: string[] = [];
let mockClearFails = false;

jest.mock('@react-native-google-signin/google-signin', () => ({
  GoogleSignin: {
    configure: jest.fn(),
    revokeAccess: jest.fn(() => Promise.reject(new Error('not a google user'))),
    signOut: jest.fn(() => Promise.resolve()),
  },
  isSuccessResponse: jest.fn(),
  isCancelledResponse: jest.fn(),
  isErrorWithCode: jest.fn(() => false),
  statusCodes: {},
}));
jest.mock('../SecureStorage', () => ({
  __esModule: true,
  default: {
    setItem: jest.fn(() => Promise.resolve()),
    getItem: jest.fn(() => Promise.resolve(null)),
    removeItem: jest.fn((k: string) => { mockCalls.push(`secure.remove ${k}`); return Promise.resolve(); }),
  },
}));
jest.mock('../LocalStorageManager', () => ({
  __esModule: true,
  default: {
    clearAllData: jest.fn(() => {
      mockCalls.push('clearAllData');
      return mockClearFails ? Promise.reject(new Error('db locked')) : Promise.resolve();
    }),
  },
}));
jest.mock('../NotificationManager', () => ({
  __esModule: true,
  default: { clearToken: jest.fn(() => { mockCalls.push('clearToken'); return Promise.resolve(); }) },
}));
jest.mock('../FirebaseSyncListener', () => ({
  __esModule: true,
  default: { stopAllListeners: jest.fn(() => { mockCalls.push('stopAllListeners'); }) },
}));
jest.mock('../SyncEngine', () => ({
  __esModule: true,
  default: { resetForSignOut: jest.fn(() => { mockCalls.push('resetForSignOut'); }) },
}));
jest.mock('../ImageStorageManager', () => ({
  __esModule: true,
  default: { clearUploadQueue: jest.fn(() => { mockCalls.push('clearUploadQueue'); return Promise.resolve(); }) },
}));
jest.mock('../CrashReporting', () => ({
  __esModule: true,
  default: { recordError: jest.fn(), log: jest.fn() },
}));
jest.mock('@react-native-firebase/database', () => ({
  getAuth: jest.fn(() => ({ currentUser: { uid: 'alice' } })),
  signOut: jest.fn(() => { mockCalls.push('firebaseSignOut'); return Promise.resolve(); }),
  onAuthStateChanged: jest.fn(),
  getDatabase: jest.fn(() => ({})),
  getStorage: jest.fn(() => ({})),
  GoogleAuthProvider: { credential: jest.fn() },
  EmailAuthProvider: { credential: jest.fn() },
}));
jest.mock('../sessionReset', () => ({
  runLocalSessionResets: jest.fn(() => { mockCalls.push('sessionResets'); return Promise.resolve(); }),
}));

import AuthenticationModule from '../AuthenticationModule';

beforeEach(() => {
  mockCalls.length = 0;
  mockClearFails = false;
});

describe('AuthenticationModule.signOut resets session caches (task 241)', () => {
  it('runs the session resets after the local wipe, before Firebase sign-out', async () => {
    await AuthenticationModule.signOut();
    const order = mockCalls.filter(c => !c.startsWith('secure.'));
    expect(order).toEqual(['clearToken', 'stopAllListeners', 'resetForSignOut', 'clearAllData', 'clearUploadQueue', 'sessionResets', 'firebaseSignOut']);
  });

  it('does not run them when the wipe failed (the data is still there)', async () => {
    mockClearFails = true;
    await expect(AuthenticationModule.signOut()).rejects.toThrow();
    expect(mockCalls).not.toContain('sessionResets');
  });
});
