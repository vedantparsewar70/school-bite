import { NextResponse } from 'next/server';
import { db } from '@/lib/firebase-admin';
import { getCurrentUser } from '@/lib/auth';
import { divisionOf } from '@/lib/division';
import { getTodayString } from '@/lib/utils';
import { savedLinePrices } from '@/lib/serve-filter';
import {
  formatReportPeriodLabel,
  inReportDateRange,
  parseReportDateParams,
  reportCsvFilename,
} from '@/lib/reports-filter';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Fetches unique docs by ID in chunks of 100 using db.getAll (no N+1 reads). */
async function getDocsById(collection: string, rawIds: Iterable<string>): Promise<Map<string, any>> {
  const ids = Array.from(new Set(Array.from(rawIds).filter(Boolean)));
  const map = new Map<string, any>();
  if (ids.length === 0) return map;
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += 100) chunks.push(ids.slice(i, i + 100));
  const results = await Promise.all(
    chunks.map((chunk) => db.getAll(...chunk.map((id) => db.collection(collection).doc(id))))
  );
  for (const snaps of results) {
    for (const snap of snaps) {
      if (snap.exists) map.set(snap.id, { id: snap.id, ...(snap.data() as any) });
    }
  }
  return map;
}

/** Queries a collection by inclusive YYYY-MM-DD meal date (single-field index, no composite index needed). */
async function queryByMealDateRange(collection: string, from: string | null, to: string | null): Promise<any[]> {
  let query: FirebaseFirestore.Query = db.collection(collection);
  if (from && to && from === to) {
    query = query.where('date', '==', from);
  } else {
    if (from) query = query.where('date', '>=', from);
    if (to) query = query.where('date', '<=', to);
  }
  const snap = await query.get();
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
}

function teacherOrderSavedTotal(order: any): number {
  const items = Array.isArray(order?.items) ? order.items : [];
  if (items.length === 0) {
    const raw = Number(order?.refundAmount ?? order?.totalAmount ?? 0);
    return Number.isFinite(raw) ? raw : 0;
  }
  let sum = 0;
  for (const it of items) {
    const qty = Number(it.quantity || 1);
    sum += savedLinePrices(it, qty, true).totalPrice ?? 0;
  }
  return sum;
}

function emptyTodayStats(date: string) {
  return {
    date,
    totalRevenue: 0,
    brunchRevenue: 0,
    extrasRevenue: 0,
    teacherRevenue: 0,
    refundedAmount: 0,
    studentMealsCount: 0,
    extrasCount: 0,
    teacherMealsCount: 0,
    ordersCount: 0,
    studentOrdersCount: 0,
    teacherOrdersCount: 0,
  };
}

function computeTodayStats(
  date: string,
  items: any[],
  ordersMap: Map<string, any>,
  teacherOrders: any[]
) {
  const stats = emptyTodayStats(date);
  const studentOrders = new Set<string>();
  const paidTeacherOrders = new Set<string>();

  for (const it of items) {
    if (it.date !== date) continue;
    const order = ordersMap.get(String(it.orderId));
    if (!order) continue;
    const qty = Number(it.quantity || 1);
    const lineTotal = savedLinePrices(it, qty).totalPrice ?? 0;

    if (order.paymentStatus === 'REFUNDED') {
      stats.refundedAmount += lineTotal;
      continue;
    }
    if (order.paymentStatus !== 'PAID' || order.orderStatus === 'CANCELLED') continue;

    studentOrders.add(String(it.orderId));
    stats.totalRevenue += lineTotal;
    if (it.kind === 'EXTRA') {
      stats.extrasRevenue += lineTotal;
      stats.extrasCount += qty;
    } else {
      stats.brunchRevenue += lineTotal;
      stats.studentMealsCount += qty;
    }
  }

  for (const o of teacherOrders) {
    if (o.date !== date) continue;
    if (o.paymentStatus === 'REFUNDED') {
      stats.refundedAmount += teacherOrderSavedTotal(o);
      continue;
    }
    if (o.paymentStatus !== 'PAID' || o.orderStatus === 'CANCELLED') continue;

    paidTeacherOrders.add(String(o.id));
    for (const it of Array.isArray(o.items) ? o.items : []) {
      const qty = Number(it.quantity || 1);
      const lineTotal = savedLinePrices(it, qty, true).totalPrice ?? 0;
      stats.teacherRevenue += lineTotal;
      stats.totalRevenue += lineTotal;
      stats.teacherMealsCount += qty;
    }
  }

  stats.studentOrdersCount = studentOrders.size;
  stats.teacherOrdersCount = paidTeacherOrders.size;
  stats.ordersCount = stats.studentOrdersCount + stats.teacherOrdersCount;
  return stats;
}

export async function GET(req: Request) {
  try {
    const user = await getCurrentUser(req);
    if (!user || user.role !== 'ADMIN') {
      return NextResponse.json({ error: 'Unauthorized: Admin access required' }, { status: 403 });
    }

    const { searchParams } = new URL(req.url);
    const parsed = parseReportDateParams(searchParams);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const { from, to } = parsed;
    const today = getTodayString();
    const todayInsideFilter = inReportDateRange(today, from, to);

    // Fetch filtered period + (only if outside the range) today's meal date in parallel.
    const [rawItems, rawTeacherOrders, extraTodayItems, extraTodayTeacherOrders] = await Promise.all([
      queryByMealDateRange('orderItems', from, to),
      queryByMealDateRange('teacher_orders', from, to),
      todayInsideFilter ? Promise.resolve(null) : queryByMealDateRange('orderItems', today, today),
      todayInsideFilter ? Promise.resolve(null) : queryByMealDateRange('teacher_orders', today, today),
    ]);

    const todayItemsSource = extraTodayItems ?? rawItems;
    const todayTeacherSource = extraTodayTeacherOrders ?? rawTeacherOrders;

    // Collect all referenced order IDs (filtered + today) in one batch read.
    const allOrderIds = new Set<string>();
    for (const it of rawItems) if (it.orderId) allOrderIds.add(String(it.orderId));
    if (extraTodayItems) {
      for (const it of extraTodayItems) if (it.orderId) allOrderIds.add(String(it.orderId));
    }

    const ordersMap = await getDocsById('orders', allOrderIds);

    // Separate paid/active student lines from refunded lines (both strictly by meal date).
    const paidItems: any[] = [];
    let studentRefundedAmount = 0;

    for (const it of rawItems) {
      if (!inReportDateRange(it.date, from, to)) continue;
      const order = ordersMap.get(String(it.orderId));
      if (!order) continue;
      const qty = Number(it.quantity || 1);
      const lineTotal = savedLinePrices(it, qty).totalPrice ?? 0;

      if (order.paymentStatus === 'REFUNDED') {
        studentRefundedAmount += lineTotal;
        continue;
      }
      if (order.paymentStatus !== 'PAID' || order.orderStatus === 'CANCELLED') continue;
      paidItems.push({ ...it, _qty: qty, _lineTotal: lineTotal, _order: order });
    }

    // Batch-fetch meals, students, parents and users only for the paid filtered rows.
    const mealIds = paidItems.map((it) => String(it.mealId || ''));
    const studentIds = paidItems.map((it) => String(it.studentId || ''));
    const parentIds = paidItems.map((it) => String(it._order?.parentId || ''));
    const [mealsMap, studentsMap, parentsMap] = await Promise.all([
      getDocsById('meals', mealIds),
      getDocsById('students', studentIds),
      getDocsById('parents', parentIds),
    ]);
    const userIds = Array.from(parentsMap.values()).map((p: any) => String(p?.userId || ''));
    const usersMap = await getDocsById('users', userIds);

    // 1. Revenue and sales by meal date
    const dateMap = new Map<
      string,
      {
        date: string;
        revenue: number;
        brunchRevenue: number;
        extrasRevenue: number;
        teacherRevenue: number;
        mealsCount: number;
        teacherMealsCount: number;
        ordersSet: Set<string>;
      }
    >();
    const getDateEntry = (date: string) => {
      let entry = dateMap.get(date);
      if (!entry) {
        entry = {
          date,
          revenue: 0,
          brunchRevenue: 0,
          extrasRevenue: 0,
          teacherRevenue: 0,
          mealsCount: 0,
          teacherMealsCount: 0,
          ordersSet: new Set<string>(),
        };
        dateMap.set(date, entry);
      }
      return entry;
    };

    // 2. Most ordered meals
    const mealMap = new Map<string, { mealId: string; mealName: string; count: number; revenue: number; category: string }>();
    // 3. Extras sold
    const extraMap = new Map<string, { mealId: string; mealName: string; count: number; revenue: number }>();
    // 4. Orders by class & division
    const classMap = new Map<string, number>();
    const divisionMap = new Map<string, number>();

    let brunchRevenue = 0;
    let extrasRevenue = 0;
    let totalMealsSold = 0;
    let totalExtrasSold = 0;
    const studentOrdersSet = new Set<string>();
    const uniqueStudentsSet = new Set<string>();

    for (const it of paidItems) {
      const meal = mealsMap.get(String(it.mealId));
      const student = studentsMap.get(String(it.studentId));
      const qty = it._qty as number;
      const lineTotal = it._lineTotal as number;

      studentOrdersSet.add(String(it.orderId));
      uniqueStudentsSet.add(String(it.studentId));

      const dEntry = getDateEntry(it.date);
      dEntry.revenue += lineTotal;
      dEntry.ordersSet.add(`S:${it.orderId}`);

      if (it.kind === 'EXTRA') {
        totalExtrasSold += qty;
        extrasRevenue += lineTotal;
        dEntry.extrasRevenue += lineTotal;
        const e = extraMap.get(it.mealId) || {
          mealId: it.mealId,
          mealName: it.mealName || meal?.name || 'Extra',
          count: 0,
          revenue: 0,
        };
        e.count += qty;
        e.revenue += lineTotal;
        extraMap.set(it.mealId, e);
        continue;
      }

      totalMealsSold += qty;
      brunchRevenue += lineTotal;
      dEntry.brunchRevenue += lineTotal;
      dEntry.mealsCount += qty;

      if (!mealMap.has(it.mealId)) {
        mealMap.set(it.mealId, {
          mealId: it.mealId,
          mealName: it.mealName || meal?.name || 'Meal',
          count: 0,
          revenue: 0,
          category: meal.category,
        });
      }
      const mEntry = mealMap.get(it.mealId)!;
      mEntry.count += qty;
      mEntry.revenue += lineTotal;

      const cls = `Class ${student?.grade}`;
      classMap.set(cls, (classMap.get(cls) || 0) + qty);

      const div = `Division ${student?.division}`;
      divisionMap.set(div, (divisionMap.get(div) || 0) + qty);
    }

    // Teacher orders (separate revenue bucket, excluded when cancelled or refunded).
    let teacherRevenue = 0;
    let totalTeacherMealsSold = 0;
    let teacherRefundedAmount = 0;
    const paidTeacherOrdersSet = new Set<string>();
    const teacherExportRows: Array<{
      orderId: string;
      date: string;
      teacherName: string;
      teacherPhone: string;
      mealName: string;
      quantity: number;
      unitPrice: number;
      totalPrice: number;
      orderStatus: string;
    }> = [];

    for (const o of rawTeacherOrders) {
      if (!inReportDateRange(o.date, from, to)) continue;
      if (o.paymentStatus === 'REFUNDED') {
        teacherRefundedAmount += teacherOrderSavedTotal(o);
        continue;
      }
      if (o.paymentStatus !== 'PAID' || o.orderStatus === 'CANCELLED') continue;

      paidTeacherOrdersSet.add(String(o.id));
      const dEntry = getDateEntry(o.date);
      dEntry.ordersSet.add(`T:${o.id}`);

      for (const it of Array.isArray(o.items) ? o.items : []) {
        const qty = Number(it.quantity || 1);
        const { unitPrice, totalPrice } = savedLinePrices(it, qty, true);
        const lineTotal = totalPrice ?? 0;
        teacherRevenue += lineTotal;
        totalTeacherMealsSold += qty;
        dEntry.revenue += lineTotal;
        dEntry.teacherRevenue += lineTotal;
        dEntry.teacherMealsCount += qty;
        teacherExportRows.push({
          orderId: String(o.id),
          date: String(o.date),
          teacherName: String(o.teacherName || 'Teacher'),
          teacherPhone: String(o.teacherPhone || ''),
          mealName: String(it.mealName || 'Meal'),
          quantity: qty,
          unitPrice: unitPrice ?? 0,
          totalPrice: lineTotal,
          orderStatus: String(o.orderStatus || ''),
        });
      }
    }

    const totalRevenue = brunchRevenue + extrasRevenue + teacherRevenue;
    const refundedAmount = studentRefundedAmount + teacherRefundedAmount;

    const revenueByDate = Array.from(dateMap.values())
      .map((entry) => ({
        date: entry.date,
        revenue: entry.revenue,
        brunchRevenue: entry.brunchRevenue,
        extrasRevenue: entry.extrasRevenue,
        teacherRevenue: entry.teacherRevenue,
        mealsCount: entry.mealsCount,
        teacherMealsCount: entry.teacherMealsCount,
        ordersCount: entry.ordersSet.size,
      }))
      .sort((a, b) => a.date.localeCompare(b.date));

    const mostOrderedMeals = Array.from(mealMap.values()).sort((a, b) => b.count - a.count);
    const mostOrderedExtras = Array.from(extraMap.values()).sort((a, b) => b.count - a.count);

    const ordersByClass = Array.from(classMap.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count);

    const ordersByDivision = Array.from(divisionMap.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count);

    // CSV rows for the chosen period only (student order lines).
    const exportRows = paidItems
      .slice()
      .sort((a, b) => String(a.date).localeCompare(String(b.date)))
      .map((it) => {
        const meal = mealsMap.get(String(it.mealId));
        const student = studentsMap.get(String(it.studentId));
        const parent = parentsMap.get(String(it._order?.parentId));
        const parentUser = parent?.userId ? usersMap.get(String(parent.userId)) : null;
        const { unitPrice, totalPrice } = savedLinePrices(it, it._qty);
        return {
          orderId: it.orderId,
          date: it.date,
          parentName: parentUser?.name || '',
          parentPhone: parentUser?.phone || '',
          studentName: student?.name || '',
          studentClass: it.studentCategory || student?.studentCategory || student?.grade || '',
          division: divisionOf(student?.division) || '',
          mealName: it.mealName || meal?.name || 'Meal',
          itemType: it.kind === 'EXTRA' ? 'Extra' : 'Brunch',
          quantity: it._qty,
          unitPrice: unitPrice ?? 0,
          totalPrice: totalPrice ?? 0,
          orderStatus: it._order.orderStatus,
        };
      });

    teacherExportRows.sort((a, b) => a.date.localeCompare(b.date));

    const todayStats = computeTodayStats(today, todayItemsSource, ordersMap, todayTeacherSource);

    return NextResponse.json({
      filter: {
        from,
        to,
        label: formatReportPeriodLabel(from, to),
        csvFilename: reportCsvFilename(from, to),
      },
      today: todayStats,
      mostOrderedExtras,
      summary: {
        totalRevenue,
        studentRevenue: brunchRevenue + extrasRevenue,
        brunchRevenue,
        extrasRevenue,
        teacherRevenue,
        refundedAmount,
        studentRefundedAmount,
        teacherRefundedAmount,
        totalMealsSold,
        totalExtrasSold,
        totalTeacherMealsSold,
        totalOrders: studentOrdersSet.size + paidTeacherOrdersSet.size,
        studentOrders: studentOrdersSet.size,
        teacherOrders: paidTeacherOrdersSet.size,
        uniqueStudents: uniqueStudentsSet.size,
      },
      revenueByDate,
      mostOrderedMeals,
      ordersByClass,
      ordersByDivision,
      exportRows,
      teacherExportRows,
    });
  } catch (error) {
    console.error('Error fetching admin reports:', error);
    return NextResponse.json({ error: 'Failed to fetch reports' }, { status: 500 });
  }
}
