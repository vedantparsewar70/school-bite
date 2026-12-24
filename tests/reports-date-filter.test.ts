import './helpers/isolate-env';
import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FakeFirestore } from './helpers/fake-firestore';
import { jsonRequest, signedInAs, useFakeFirestore } from './helpers/session';
import { setFirestoreForTesting } from '../lib/firebase-admin';
import { GET as reports } from '../app/api/admin/reports/route';
import {
  detectReportPreset,
  formatReportPeriodLabel,
  presetDateRange,
  reportCsvFilename,
  isValidIsoDate,
} from '../lib/reports-filter';

const DAY_MON = '2026-12-21';
const DAY_WED = '2026-12-23';
const DAY_THU = '2026-12-24'; // "today" in IST for our tests

let fs: FakeFirestore;
let admin: Record<string, string>;
let staff: Record<string, string>;
let parent: Record<string, string>;

const setClockUtc = (isoUtc: string) => {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: new Date(isoUtc) });
};

function seedBase() {
  fs.seed('users', 'u_p1', { id: 'u_p1', name: 'Priya Parent', phone: '9876543210', email: 'priya@example.com', role: 'PARENT' });
  fs.seed('parents', 'par_1', { id: 'par_1', userId: 'u_p1' });
  fs.seed('students', 'stu_1', { id: 'stu_1', parentId: 'par_1', name: 'Riya', grade: 'Primary', division: 'A', studentCategory: 'Primary', isActive: true });
  fs.seed('students', 'stu_2', { id: 'stu_2', parentId: 'par_1', name: 'Arjun', grade: 'Secondary', division: 'B', studentCategory: 'Secondary', isActive: true });

  fs.seed('meals', 'meal_uttappa', { id: 'meal_uttappa', name: 'Onion Uttappa', price: 999, category: 'LUNCH', isVegetarian: true });
  fs.seed('meals', 'meal_paneer', { id: 'meal_paneer', name: 'Paneer Mutter', price: 999, category: 'LUNCH', isVegetarian: true });
  fs.seed('meals', 'meal_banana', { id: 'meal_banana', name: 'Banana', price: 999, category: 'SNACK', isVegetarian: true });

  // Mon 21 Dec: paid student brunch (snapshot ₹75 x 2 = ₹150) — meal price is now ₹999!
  fs.seed('orders', 'ORD-MON', { id: 'ORD-MON', parentId: 'par_1', totalAmount: 150, paymentStatus: 'PAID', orderStatus: 'CONFIRMED' });
  fs.seed('orderItems', 'oit_mon_1', {
    id: 'oit_mon_1', orderId: 'ORD-MON', studentId: 'stu_1', studentCategory: 'Primary',
    mealId: 'meal_uttappa', mealName: 'Onion Uttappa', date: DAY_MON, quantity: 2, unitPrice: 75, totalPrice: 150,
  });

  // Wed 23 Dec: paid student brunch (₹90) + extra Banana x2 (₹20) + paid teacher order (₹120 x 2 = ₹240)
  fs.seed('orders', 'ORD-WED', { id: 'ORD-WED', parentId: 'par_1', totalAmount: 110, paymentStatus: 'PAID', orderStatus: 'CONFIRMED' });
  fs.seed('orderItems', 'oit_wed_main', {
    id: 'oit_wed_main', orderId: 'ORD-WED', studentId: 'stu_2', studentCategory: 'Secondary',
    mealId: 'meal_paneer', mealName: 'Paneer Mutter', date: DAY_WED, quantity: 1, unitPrice: 90, totalPrice: 90,
  });
  fs.seed('orderItems', 'oit_wed_extra', {
    id: 'oit_wed_extra', orderId: 'ORD-WED', studentId: 'stu_2', studentCategory: 'Secondary',
    kind: 'EXTRA', mealId: 'meal_banana', mealName: 'Banana', date: DAY_WED, quantity: 2, unitPrice: 10, totalPrice: 20,
  });
  fs.seed('teacher_orders', 'TCH-WED', {
    id: 'TCH-WED', teacherName: 'Asha Rao', teacherPhone: '9000000001', date: DAY_WED,
    paymentStatus: 'PAID', orderStatus: 'GIVEN', totalAmount: 240,
    items: [{ mealId: 'tm_1', mealName: 'Veg Thali', quantity: 2, unitPrice: 120, totalPrice: 240 }],
  });

  // Wed 23 Dec: REFUNDED student order (₹75) + CANCELLED/PAID student order (₹90) + UNPAID order (₹75)
  fs.seed('orders', 'ORD-WED-REF', { id: 'ORD-WED-REF', parentId: 'par_1', totalAmount: 75, paymentStatus: 'REFUNDED', orderStatus: 'CANCELLED' });
  fs.seed('orderItems', 'oit_wed_ref', {
    id: 'oit_wed_ref', orderId: 'ORD-WED-REF', studentId: 'stu_1', studentCategory: 'Primary',
    mealId: 'meal_uttappa', mealName: 'Onion Uttappa', date: DAY_WED, quantity: 1, unitPrice: 75, totalPrice: 75,
  });
  fs.seed('orders', 'ORD-WED-CXL', { id: 'ORD-WED-CXL', parentId: 'par_1', totalAmount: 90, paymentStatus: 'PAID', orderStatus: 'CANCELLED' });
  fs.seed('orderItems', 'oit_wed_cxl', {
    id: 'oit_wed_cxl', orderId: 'ORD-WED-CXL', studentId: 'stu_2', studentCategory: 'Secondary',
    mealId: 'meal_paneer', mealName: 'Paneer Mutter', date: DAY_WED, quantity: 1, unitPrice: 90, totalPrice: 90,
  });
  fs.seed('orders', 'ORD-WED-PEN', { id: 'ORD-WED-PEN', parentId: 'par_1', totalAmount: 75, paymentStatus: 'PENDING', orderStatus: 'PENDING' });
  fs.seed('orderItems', 'oit_wed_pen', {
    id: 'oit_wed_pen', orderId: 'ORD-WED-PEN', studentId: 'stu_1', studentCategory: 'Primary',
    mealId: 'meal_uttappa', mealName: 'Onion Uttappa', date: DAY_WED, quantity: 1, unitPrice: 75, totalPrice: 75,
  });

  // Wed 23 Dec: REFUNDED teacher order (₹120)
  fs.seed('teacher_orders', 'TCH-WED-REF', {
    id: 'TCH-WED-REF', teacherName: 'Mr Iyer', teacherPhone: '9000000002', date: DAY_WED,
    paymentStatus: 'REFUNDED', orderStatus: 'CANCELLED', totalAmount: 120, refundAmount: 120,
    items: [{ mealId: 'tm_1', mealName: 'Veg Thali', quantity: 1, unitPrice: 120, totalPrice: 120 }],
  });

  // Thu 24 Dec (IST today): paid student brunch (₹75) + paid teacher order (₹120)
  fs.seed('orders', 'ORD-THU', { id: 'ORD-THU', parentId: 'par_1', totalAmount: 75, paymentStatus: 'PAID', orderStatus: 'CONFIRMED' });
  fs.seed('orderItems', 'oit_thu_1', {
    id: 'oit_thu_1', orderId: 'ORD-THU', studentId: 'stu_1', studentCategory: 'Primary',
    mealId: 'meal_uttappa', mealName: 'Onion Uttappa', date: DAY_THU, quantity: 1, unitPrice: 75, totalPrice: 75,
  });
  fs.seed('teacher_orders', 'TCH-THU', {
    id: 'TCH-THU', teacherName: 'Meena Nair', teacherPhone: '9000000003', date: DAY_THU,
    paymentStatus: 'PAID', orderStatus: 'CONFIRMED', totalAmount: 120,
    items: [{ mealId: 'tm_1', mealName: 'Veg Thali', quantity: 1, unitPrice: 120, totalPrice: 120 }],
  });
}

beforeEach(async () => {
  fs = useFakeFirestore();
  // 20:00 UTC on Dec 23 = 01:30 IST on Dec 24 (proves IST date is used, not UTC!)
  setClockUtc('2026-12-23T20:00:00Z');
  admin = await signedInAs(fs, 'ADMIN');
  staff = await signedInAs(fs, 'STAFF');
  parent = await signedInAs(fs, 'PARENT');
  seedBase();
});

afterEach(() => {
  mock.timers.reset();
  setFirestoreForTesting(null);
});

const getReports = async (query = '', headers = admin) => {
  const res = await reports(jsonRequest(`/api/admin/reports${query}`, 'GET', undefined, headers));
  return { status: res.status, body: await res.json() };
};

test('Today card uses IST date (not UTC) and stays fixed regardless of selected filter', async () => {
  const { status, body } = await getReports(`?from=${DAY_MON}&to=${DAY_MON}`);
  assert.equal(status, 200);
  // 2026-12-23T20:00Z is 2026-12-24 01:30 IST.
  assert.equal(body.today.date, DAY_THU);
  assert.equal(body.today.brunchRevenue, 75);
  assert.equal(body.today.teacherRevenue, 120);
  assert.equal(body.today.totalRevenue, 195);
  assert.equal(body.today.studentMealsCount, 1);
  assert.equal(body.today.teacherMealsCount, 1);
  assert.equal(body.today.ordersCount, 2);

  // Filtered summary is still Monday only.
  assert.equal(body.summary.totalRevenue, 150);
  assert.equal(body.summary.brunchRevenue, 150);
  assert.equal(body.summary.teacherRevenue, 0);
  assert.equal(body.summary.totalMealsSold, 2);
  assert.equal(body.summary.totalOrders, 1);
  assert.equal(body.exportRows.length, 1);
  assert.equal(body.exportRows[0].date, DAY_MON);
});

test('single date filter excludes refunded, cancelled and unpaid orders, separates teacher revenue, and uses snapshot prices', async () => {
  const { status, body } = await getReports(`?from=${DAY_WED}&to=${DAY_WED}`);
  assert.equal(status, 200);
  assert.equal(body.filter.label, 'Wed, 23 Dec 2026');
  assert.equal(body.filter.csvFilename, `school-canteen-sales-report-${DAY_WED}.csv`);

  assert.equal(body.summary.brunchRevenue, 90, 'uses snapshot ₹90, not menu ₹999');
  assert.equal(body.summary.extrasRevenue, 20, 'uses snapshot ₹10 × 2, not menu ₹999');
  assert.equal(body.summary.teacherRevenue, 240, 'teacher revenue separate');
  assert.equal(body.summary.totalRevenue, 90 + 20 + 240);
  assert.equal(body.summary.studentRefundedAmount, 75);
  assert.equal(body.summary.teacherRefundedAmount, 120);
  assert.equal(body.summary.refundedAmount, 195, 'refunded shown separately, excluded from total');
  assert.equal(body.summary.totalMealsSold, 1, 'main brunch only');
  assert.equal(body.summary.totalExtrasSold, 2);
  assert.equal(body.summary.totalTeacherMealsSold, 2);
  assert.equal(body.summary.totalOrders, 2, '1 paid student + 1 paid teacher');
  assert.equal(body.summary.uniqueStudents, 1);

  assert.deepEqual(body.mostOrderedMeals.map((m: any) => [m.mealName, m.count, m.revenue]), [['Paneer Mutter', 1, 90]]);
  assert.deepEqual(body.mostOrderedExtras.map((e: any) => [e.mealName, e.count, e.revenue]), [['Banana', 2, 20]]);
  assert.deepEqual(body.ordersByClass, [{ name: 'Class Secondary', count: 1 }]);
  assert.equal(body.revenueByDate.length, 1);
  assert.equal(body.revenueByDate[0].revenue, 350);

  // CSV export rows match only the chosen day and exclude refunded/cancelled/unpaid.
  assert.deepEqual(body.exportRows.map((r: any) => r.orderId).sort(), ['ORD-WED', 'ORD-WED']);
  assert.deepEqual(body.teacherExportRows.map((r: any) => r.orderId), ['TCH-WED']);
});

test('custom date range returns accurate totals across multiple meal dates and filters CSV rows', async () => {
  const { status, body } = await getReports(`?from=${DAY_MON}&to=${DAY_WED}`);
  assert.equal(status, 200);
  assert.equal(body.filter.label, '21 Dec – 23 Dec 2026');
  assert.equal(body.filter.csvFilename, `school-canteen-sales-report-${DAY_MON}-to-${DAY_WED}.csv`);

  assert.equal(body.summary.brunchRevenue, 150 + 90);
  assert.equal(body.summary.extrasRevenue, 20);
  assert.equal(body.summary.teacherRevenue, 240);
  assert.equal(body.summary.totalRevenue, 500);
  assert.equal(body.summary.refundedAmount, 195);
  assert.equal(body.summary.totalMealsSold, 3);
  assert.equal(body.summary.uniqueStudents, 2);
  assert.deepEqual(body.revenueByDate.map((d: any) => [d.date, d.revenue]), [
    [DAY_MON, 150],
    [DAY_WED, 350],
  ]);
  // Thursday (today) is NOT in export rows when filtered to Mon–Wed.
  assert.ok(body.exportRows.every((r: any) => r.date >= DAY_MON && r.date <= DAY_WED));
  assert.ok(body.teacherExportRows.every((r: any) => r.date >= DAY_MON && r.date <= DAY_WED));
  // Today's card still reflects Thu 24 Dec.
  assert.equal(body.today.totalRevenue, 195);
});

test('all-time default includes every paid meal date and separates teacher revenue', async () => {
  const { status, body } = await getReports('');
  assert.equal(status, 200);
  assert.equal(body.filter.label, 'All time');
  assert.equal(body.filter.csvFilename, 'school-canteen-sales-report-all-time.csv');
  assert.equal(body.summary.brunchRevenue, 150 + 90 + 75);
  assert.equal(body.summary.extrasRevenue, 20);
  assert.equal(body.summary.teacherRevenue, 240 + 120);
  assert.equal(body.summary.totalRevenue, 695);
  assert.equal(body.summary.refundedAmount, 195);
});

test('staff, parents and signed-out users get 403; invalid date params get 400', async () => {
  assert.equal((await getReports('', staff)).status, 403);
  assert.equal((await getReports(`?from=${DAY_WED}&to=${DAY_WED}`, staff)).status, 403);
  assert.equal((await getReports('', parent)).status, 403);
  assert.equal((await getReports('', {})).status, 403);

  assert.equal((await getReports('?from=2026-02-31&to=2026-02-31')).status, 400);
  assert.equal((await getReports('?from=not-a-date')).status, 400);
  assert.equal((await getReports(`?from=${DAY_THU}&to=${DAY_MON}`)).status, 400);
});

test('date filter helper functions handle presets, labels, filenames and validation', () => {
  assert.equal(isValidIsoDate('2026-12-24'), true);
  assert.equal(isValidIsoDate('2026-02-31'), false);
  assert.equal(isValidIsoDate('24-12-2026'), false);

  assert.deepEqual(presetDateRange('all', DAY_THU), { from: null, to: null });
  assert.deepEqual(presetDateRange('today', DAY_THU), { from: DAY_THU, to: DAY_THU });
  assert.deepEqual(presetDateRange('yesterday', DAY_THU), { from: DAY_WED, to: DAY_WED });
  assert.deepEqual(presetDateRange('week', DAY_THU), { from: '2026-12-21', to: '2026-12-27' });
  assert.deepEqual(presetDateRange('month', DAY_THU), { from: '2026-12-01', to: '2026-12-31' });

  assert.equal(detectReportPreset(DAY_THU, DAY_THU, DAY_THU), 'today');
  assert.equal(detectReportPreset(DAY_WED, DAY_WED, DAY_THU), 'yesterday');
  assert.equal(detectReportPreset('2026-12-21', '2026-12-27', DAY_THU), 'week');
  assert.equal(detectReportPreset('2026-12-01', '2026-12-31', DAY_THU), 'month');
  assert.equal(detectReportPreset('2026-12-18', '2026-12-18', DAY_THU), 'single');
  assert.equal(detectReportPreset('2026-12-01', '2026-12-24', DAY_THU), 'custom');

  assert.equal(formatReportPeriodLabel(null, null), 'All time');
  assert.equal(formatReportPeriodLabel('2026-12-23', '2026-12-23'), 'Wed, 23 Dec 2026');
  assert.equal(formatReportPeriodLabel('2026-12-01', '2026-12-24'), '1 Dec – 24 Dec 2026');
  assert.equal(formatReportPeriodLabel('2025-12-28', '2026-01-03'), '28 Dec 2025 – 3 Jan 2026');
  assert.equal(reportCsvFilename('2026-12-23', '2026-12-23'), 'school-canteen-sales-report-2026-12-23.csv');
});

test('reports page uses 16px date inputs, wraps filter buttons, and shows required labels', () => {
  const src = readFileSync('app/admin/reports/page.tsx', 'utf-8');
  assert.match(src, /Today&apos;s revenue/);
  assert.match(src, /by meal date/i);
  for (const label of ['All time', 'Today', 'Yesterday', 'This week', 'This month', 'Pick a date', 'Custom range']) {
    assert.ok(src.includes(label), `missing filter button: ${label}`);
  }
  const dateInputs = src.match(/<input[\s\S]*?type="date"[\s\S]*?\/>/g) || [];
  assert.equal(dateInputs.length, 3, 'single date + custom from/to');
  for (const input of dateInputs) {
    assert.match(input, /\btext-base\b/, 'date inputs must be 16px (text-base)');
  }
  assert.match(src, /Brunch revenue/);
  assert.match(src, /Extras revenue/);
  assert.match(src, /Teacher orders revenue/);
  assert.match(src, /Refunded amount/);
});
