import './helpers/isolate-env';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { setFirestoreForTesting } from '../lib/firebase-admin';
import { jsonRequest } from './helpers/session';
import { GET as menuGet } from '../app/api/menu/route';

/**
 * /api/menu when the database is unreachable: a clean error response, and no read the route started
 * early (the class prices) is left to fail later as an unhandled promise rejection.
 */

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A Firestore stand-in where every read fails. The class-price read fails last, after the route has already answered. */
function unreachableFirestore(): any {
  const failAfter = (ms: number) => () => wait(ms).then(() => Promise.reject(new Error('14 UNAVAILABLE: database unreachable')));
  const chain = (getDelay: number): any =>
    new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === 'then') return undefined;
        if (prop === 'get') return failAfter(getDelay);
        if (prop === 'doc') return (id?: string) => chain(id === 'BRUNCH_PRICES' ? 80 : getDelay);
        return () => chain(getDelay);
      },
      apply: () => chain(getDelay),
    });
  return {
    collection: (name: string) => chain(name === 'systemSettings' ? 5 : 1),
    getAll: failAfter(1),
    batch: () => ({ set() {}, update() {}, delete() {}, commit: failAfter(1) }),
    runTransaction: failAfter(1),
  };
}

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
  setFirestoreForTesting(null);
});

test('database unreachable: /api/menu answers with a clean error and leaves no unhandled promise rejection', async () => {
  process.on('unhandledRejection', onUnhandled);
  setFirestoreForTesting(unreachableFirestore());

  const res = await menuGet(jsonRequest('/api/menu?date=2026-12-18&category=Primary', 'GET'));
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: 'Failed to fetch menu items' }, 'no database details are sent to the browser');

  await wait(200); // the class-price read fails at ~80 ms, after the response
  assert.deepEqual(unhandled.map((e) => String((e as Error)?.message || e)), []);
});
