import { initializeApp } from 'firebase/app';
import { getAuth } from 'firebase/auth';
import {
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  terminate,
  clearIndexedDbPersistence,
} from 'firebase/firestore';

const firebaseConfig = {
  apiKey:            process.env.REACT_APP_FIREBASE_API_KEY,
  authDomain:        process.env.REACT_APP_FIREBASE_AUTH_DOMAIN,
  projectId:         process.env.REACT_APP_FIREBASE_PROJECT_ID,
  storageBucket:     process.env.REACT_APP_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.REACT_APP_FIREBASE_MESSAGING_SENDER_ID,
  appId:             process.env.REACT_APP_FIREBASE_APP_ID,
};

const app  = initializeApp(firebaseConfig);
export const auth = getAuth(app);

// Modern offline persistence (replaces the deprecated enableIndexedDbPersistence).
// `persistentMultipleTabManager` lets multiple Settle tabs share the IndexedDB
// cache instead of the second tab throwing `failed-precondition`. Settings here
// are baked in at SDK init — `initializeFirestore` must be called before any
// other Firestore API touches the default DB instance.
const createDb = () => initializeFirestore(app, {
  localCache: persistentLocalCache({
    tabManager: persistentMultipleTabManager(),
  }),
});

// A live binding: clearFirestoreCache() replaces it. Importers must use `db` at
// call time and never stash it in their own module scope.
// eslint-disable-next-line import/no-mutable-exports
export let db = createDb();

// Wipe the on-device Firestore cache (the user's and partner's documents) so
// nothing readable is left in IndexedDB for the next person on this device.
// Call after sign-out. The SDK only allows this on a shut-down instance, hence
// the swap for a fresh one. Best-effort: it can't clear while another Settle
// tab is still using the cache. Never throws.
let clearing = Promise.resolve();
export function clearFirestoreCache() {
  clearing = (async () => {
    const old = db;
    try {
      await terminate(old);
      await clearIndexedDbPersistence(old);
    } catch (e) {
      console.warn('[Firestore] Could not clear local cache:', e.message);
    } finally {
      try { db = createDb(); }
      catch (e) { console.warn('[Firestore] Could not restart:', e.message); }
    }
  })();
  return clearing;
}

// Resolves once no wipe is in progress. The first read after sign-in waits on
// this: reading from the shut-down instance would fail and make an existing
// account look brand new.
export const firestoreReady = () => clearing;

export default app;
