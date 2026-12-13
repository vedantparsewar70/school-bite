import './helpers/isolate-env';
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeFirestore } from './helpers/fake-firestore';
import { jsonRequest, signedInAs, useFakeFirestore } from './helpers/session';
import { normalizePrivateKey, setFirestoreForTesting } from '../lib/firebase-admin';
import { hashPassword, TOKEN_COOKIE_NAME } from '../lib/auth';
import { POST as login } from '../app/api/auth/login/route';
import { GET as me } from '../app/api/auth/me/route';
import { GET as stats } from '../app/api/admin/stats/route';
import { GET as teacherMenu } from '../app/api/teacher/menu/route';

const env = process.env as Record<string, string | undefined>;
let fs: FakeFirestore;
let ipCounter = 0;

beforeEach(() => {
  fs = useFakeFirestore();
});

afterEach(() => {
  setFirestoreForTesting(null);
  delete env.STAFF_EMAIL;
  delete env.STAFF_PASS;
  delete env.ADMIN_EMAIL;
  delete env.ADMIN_PASS;
});

function loginReq(body: Record<string, unknown>) {
  return new Request('https://school-bite-dev.vercel.app/api/auth/login', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': `10.90.0.${++ipCounter}`,
    },
    body: JSON.stringify(body),
  });
}

test('normalizePrivateKey handles quoted, single-escaped, and double-escaped PEM keys', () => {
  const expected = '-----BEGIN PRIVATE KEY-----\nABC\nDEF\n-----END PRIVATE KEY-----\n';
  assert.equal(normalizePrivateKey('"-----BEGIN PRIVATE KEY-----\\nABC\\nDEF\\n-----END PRIVATE KEY-----\\n"'), expected);
  assert.equal(normalizePrivateKey('-----BEGIN PRIVATE KEY-----\\\\nABC\\\\nDEF\\\\n-----END PRIVATE KEY-----\\\\n'), expected);
  assert.equal(normalizePrivateKey('-----BEGIN PRIVATE KEY-----\r\nABC\r\nDEF\r\n-----END PRIVATE KEY-----'), expected);
  assert.throws(() => normalizePrivateKey('not-a-pem-key'), /missing BEGIN\/END PRIVATE KEY markers/);
});

test('staff login requires both STAFF_EMAIL and STAFF_PASS, and works once both are configured', async () => {
  env.STAFF_PASS = 'staff-secret-pass-2026';

  // Missing STAFF_EMAIL -> 401
  const missingEmailRes = await login(
    loginReq({ email: 'staff@school.com', password: 'staff-secret-pass-2026', requestedRole: 'staff' })
  );
  assert.equal(missingEmailRes.status, 401);
  assert.equal((await missingEmailRes.json()).error, 'Invalid email or password');

  // Both STAFF_EMAIL and STAFF_PASS set -> 200, creates STAFF user, sets session cookie
  env.STAFF_EMAIL = '  Staff@School.com ';
  const okRes = await login(
    loginReq({ email: 'staff@school.com', password: 'staff-secret-pass-2026', requestedRole: 'staff' })
  );
  assert.equal(okRes.status, 200);
  const body = await okRes.json();
  assert.equal(body.user.role, 'STAFF');
  assert.equal(body.user.email, 'staff@school.com');
  assert.equal(body.redirectUrl, '/staff/orders');

  const cookieMatch = (okRes.headers.get('set-cookie') || '').match(new RegExp(`${TOKEN_COOKIE_NAME}=([^;]+)`));
  assert.ok(cookieMatch, 'sets session cookie');
  const meRes = await me(
    new Request('https://school-bite-dev.vercel.app/api/auth/me', {
      headers: { authorization: `Bearer ${cookieMatch[1]}` },
    })
  );
  assert.equal(meRes.status, 200);
  const meBody = await meRes.json();
  assert.equal(meBody.user.role, 'STAFF');
  assert.equal(meBody.user.id, 'usr_canteen_staff_01');
});

test('admin stats rejects unauthenticated/non-admin callers with 403 and handles Firestore Timestamps or malformed IDs without 500', async () => {
  const unauth = await stats(jsonRequest('/api/admin/stats', 'GET'));
  assert.equal(unauth.status, 403);

  const staffHeaders = await signedInAs(fs, 'STAFF');
  const asStaff = await stats(jsonRequest('/api/admin/stats', 'GET', undefined, staffHeaders));
  assert.equal(asStaff.status, 403);

  const adminHeaders = await signedInAs(fs, 'ADMIN');
  // Seed orders with a serialized Firestore Timestamp, an invalid createdAt, and a slash-containing studentId
  fs.seed('orders', 'ORD-TS', {
    id: 'ORD-TS',
    parentId: 'par_missing',
    totalAmount: 100,
    paymentStatus: 'PAID',
    orderStatus: 'CONFIRMED',
    createdAt: { _seconds: Math.floor(Date.parse('2026-11-15T06:00:00.000Z') / 1000), _nanoseconds: 0 },
  });
  fs.seed('orders', 'ORD-BADDATE', {
    id: 'ORD-BADDATE',
    parentId: 'par_missing',
    totalAmount: 50,
    paymentStatus: 'PAID',
    orderStatus: 'CONFIRMED',
    createdAt: 'not-a-valid-date',
  });
  fs.seed('orderItems', 'oit_bad', {
    id: 'oit_bad',
    orderId: 'ORD-TS',
    studentId: 'bad/id',
    mealId: '',
    date: '2026-11-15',
    quantity: 1,
  });

  const asAdmin = await stats(jsonRequest('/api/admin/stats', 'GET', undefined, adminHeaders));
  assert.equal(asAdmin.status, 200);
  const data = await asAdmin.json();
  assert.equal(data.stats.totalOrders, 2);
  assert.equal(data.stats.totalOrderValue, 150);
  assert.equal(data.recentOrders.length, 2);
  assert.equal(data.recentOrders[0].createdAt, '2026-11-15T06:00:00.000Z');
  assert.equal(data.recentOrders[1].createdAt, '1970-01-01T00:00:00.000Z');
});

test('changing STAFF_PASS works for the configured staff account without locking out other existing staff accounts', async () => {
  fs.seed('users', 'usr_canteen_staff_01', {
    id: 'usr_canteen_staff_01',
    email: 'staff@school.com',
    name: 'Canteen Staff',
    role: 'STAFF',
    passwordHash: await hashPassword('old-staff-pass'),
  });
  fs.seed('users', 'usr_staff_2', {
    id: 'usr_staff_2',
    email: 'counter2@school.com',
    name: 'Counter 2',
    role: 'STAFF',
    passwordHash: await hashPassword('counter2-secret-pass'),
  });

  env.STAFF_EMAIL = 'staff@school.com';
  env.STAFF_PASS = 'new-staff-pass-2026';

  // Existing secondary staff account still signs in with its own Firestore password
  const otherStaffRes = await login(
    loginReq({ email: 'counter2@school.com', password: 'counter2-secret-pass', requestedRole: 'staff' })
  );
  assert.equal(otherStaffRes.status, 200);
  assert.equal((await otherStaffRes.json()).user.id, 'usr_staff_2');

  // Configured staff account signs in with the new STAFF_PASS and syncs passwordHash in Firestore
  const envStaffRes = await login(
    loginReq({ email: 'staff@school.com', password: 'new-staff-pass-2026', requestedRole: 'staff' })
  );
  assert.equal(envStaffRes.status, 200);
  assert.equal((await envStaffRes.json()).user.id, 'usr_canteen_staff_01');
});

test('admin, parent, and teacher authentication flows remain unaffected', async () => {
  env.ADMIN_EMAIL = 'admin@school.com';
  env.ADMIN_PASS = 'admin-secret-pass-2026';
  fs.seed('users', 'usr_parent_1', {
    id: 'usr_parent_1',
    email: 'parent@example.com',
    name: 'Parent User',
    role: 'PARENT',
    passwordHash: await hashPassword('parent-secret-pass-2026'),
  });
  fs.seed('parents', 'par_1', { id: 'par_1', userId: 'usr_parent_1', walletBalance: 0 });

  const adminRes = await login(
    loginReq({ email: 'admin@school.com', password: 'admin-secret-pass-2026', requestedRole: 'admin' })
  );
  assert.equal(adminRes.status, 200);
  assert.equal((await adminRes.json()).redirectUrl, '/admin/dashboard');

  const parentRes = await login(
    loginReq({ email: 'parent@example.com', password: 'parent-secret-pass-2026' })
  );
  assert.equal(parentRes.status, 200);
  assert.equal((await parentRes.json()).redirectUrl, '/parent/children');

  const parentAsStaff = await login(
    loginReq({ email: 'parent@example.com', password: 'parent-secret-pass-2026', requestedRole: 'staff' })
  );
  assert.equal(parentAsStaff.status, 403);

  // Teacher menu remains accessible without login
  fs.seed('systemSettings', 'TEACHER_MENU_SEEDED', { key: 'TEACHER_MENU_SEEDED', value: 'true' });
  const teacherRes = await teacherMenu();
  assert.equal(teacherRes.status, 200);
});
