import { NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { getCurrentUser } from '@/lib/auth';
import { BUSINESS_CONFIG } from '@/lib/business-config';
import { getStudentCategory } from '@/lib/student-category';
import { divisionOf } from '@/lib/division';
import { CartItem, PaymentMethod } from '@/types';
import { evaluateAllergyConflict, getSystemSetting } from '@/lib/allergy';
import { ALLERGEN_FEATURE_ENABLED } from '@/lib/allergen-feature';
import { db } from '@/lib/firebase-admin';
import { checkRateLimit, getClientIp } from '@/lib/rate-limiter';
import {
  createCashfreeOrder,
  getAppBaseUrl,
  getCashfreeMode,
  getCashfreeOrder,
  getVerifiedCashfreePayment,
  isCashfreeConfigured,
  isMockPaymentAllowed,
  paymentDetailsFromCashfree,
  PaymentConfigError,
} from '@/lib/cashfree';
import { normalizeIndianMobile } from '@/lib/phone';
import { savePendingParentOrder, fulfillParentOrder, generateParentOrderId } from '@/lib/order-fulfillment';
import { isAutoRefundReason, listOwnPaymentIssues, refundPaymentException } from '@/lib/payment-exceptions';
import { itemServedAt, serviceStatusFor } from '@/lib/service-dates';
import { validateCartAvailability } from '@/lib/availability';
import { mainOrExtraPrice } from '@/lib/brunch-prices';
import { getBrunchPrices } from '@/lib/brunch-prices-server';
import { MAX_NOTES_LENGTH, tooLong } from '@/lib/input-limits';

/** An error whose message is written for the parent and safe to show. */
class CheckoutError extends Error {}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// Rush-hour headroom: several Firestore round-trips plus a Cashfree call per request.
export const maxDuration = 60;

function currentCashfreeMode(): string | null {
  try {
    return getCashfreeMode();
  } catch {
    return null;
  }
}

/**
 * Response for a repeated checkout submission, or null if nothing exists yet for this order ID.
 * Records belonging to a different parent are never returned.
 */
/**
 * A repeated submission of an unpaid checkout. Before handing back the same payment session:
 * - if Cashfree says it was already paid, confirm the order instead of charging again;
 * - if the gateway cannot be reached, refuse rather than start a second payment;
 * - if the session expired, tell the client to start a fresh checkout (CHECKOUT_EXPIRED);
 * - if a meal is no longer available, refuse with the reason.
 * Returns null when the existing session can be reused.
 */
async function revalidatePendingCheckout(orderId: string, pendingData: any): Promise<NextResponse | null> {
  if (pendingData.status === 'PAYMENT_EXCEPTION') {
    return NextResponse.json(
      { error: 'Your payment for this order is being reviewed. Please check your orders before paying again.', code: 'PAYMENT_EXCEPTION', orderId },
      { status: 409 }
    );
  }

  if (pendingData.paymentSessionId && isCashfreeConfigured()) {
    let verified;
    try {
      verified = await getVerifiedCashfreePayment(orderId);
    } catch {
      return NextResponse.json(
        { error: 'We could not confirm your previous payment attempt. Please wait a moment and try again.', code: 'PAYMENT_CHECK_FAILED' },
        { status: 503 }
      );
    }
    if (verified.paid) {
      // Paid, but Cashfree's payment details (and so the payment time) could not be read. Never
      // judge the cutoff against "now": ask the parent to wait; verify or the webhook will confirm it.
      if (!verified.payment) {
        return NextResponse.json(
          { error: 'We could not confirm your previous payment attempt. Please wait a moment and try again.', code: 'PAYMENT_CHECK_FAILED' },
          { status: 503 }
        );
      }
      const result = await fulfillParentOrder(orderId, paymentDetailsFromCashfree(verified));
      if (!result.success && isAutoRefundReason(result.reason) && result.exceptionRecorded) {
        await refundPaymentException(orderId).catch((err) => console.error('[Checkout Retry] Refund request failed:', err?.message));
      }
      // No new payment session: the client goes to the confirmation page for this order.
      return NextResponse.json({ success: true, orderId, isDuplicateSubmission: true, alreadyPaid: true, totalAmount: pendingData.totalAmount });
    }
    if (verified.orderStatus !== 'ACTIVE') {
      return NextResponse.json(
        { error: 'Your previous payment attempt has expired. Please try again to start a new payment.', code: 'CHECKOUT_EXPIRED' },
        { status: 409 }
      );
    }
  }

  const availability = await validateCartAvailability(pendingData.cartItems || []);
  if (!availability.valid) {
    return NextResponse.json(
      { error: availability.errorMessage, unavailableItem: availability.firstUnavailableItem },
      { status: 409 }
    );
  }
  return null;
}

async function existingCheckoutResponse(orderId: string, parentId: string, revalidate = false): Promise<NextResponse | null> {
  const existingOrder = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      items: {
        include: {
          student: true,
          meal: true,
        },
      },
      payments: true,
    },
  });

  if (existingOrder) {
    if (existingOrder.parentId !== parentId) {
      return NextResponse.json({ error: 'This checkout request could not be processed. Please retry.' }, { status: 409 });
    }
    return NextResponse.json({
      success: true,
      orderId: existingOrder.id,
      totalAmount: existingOrder.totalAmount,
      order: existingOrder,
      isDuplicateSubmission: true,
    });
  }

  // Pending checkout session: return it to prevent duplicate Cashfree payment sessions
  const pendingSnap = await db.collection('pending_orders').doc(orderId).get();
  if (pendingSnap.exists) {
    const pendingData = pendingSnap.data() as any;
    if (pendingData?.parentId !== parentId) {
      return NextResponse.json({ error: 'This checkout request could not be processed. Please retry.' }, { status: 409 });
    }
    if (revalidate) {
      const outcome = await revalidatePendingCheckout(orderId, pendingData);
      if (outcome) return outcome;
    }
    return NextResponse.json({
      success: true,
      orderId,
      paymentSessionId: pendingData?.paymentSessionId || null,
      cfOrderId: pendingData?.cashfreeOrderId || null,
      isCashfree: Boolean(pendingData?.paymentSessionId),
      cashfreeMode: currentCashfreeMode(),
      totalAmount: pendingData?.totalAmount,
      isDuplicateSubmission: true,
    });
  }

  return null;
}

/** Identifies a cart by its children, meals, dates and quantities. */
function cartSignature(items: Array<{ studentId?: string; mealId?: string; date?: string; quantity?: number; kind?: string }>): string {
  // Extra lines are marked so an extra never matches a main dish; main-only carts sign as before.
  return items
    .map((i) => `${i.studentId}|${i.mealId}|${i.date}|${Number(i.quantity) || 1}${i.kind === 'EXTRA' ? '|EXTRA' : ''}`)
    .sort()
    .join(';');
}

/**
 * Another unpaid checkout of this parent for exactly the same cart (a second tab or device, or a
 * Pay click while a UPI payment is still pending). Its own payment window is returned instead of
 * opening a second Cashfree order, so the same meals can never be paid for twice. Expired windows
 * are ignored, so a parent whose payment failed can still start a new one.
 */
async function openCheckoutForSameCart(
  parentId: string,
  orderId: string,
  items: Array<{ studentId?: string; mealId?: string; date?: string; quantity?: number }>
): Promise<NextResponse | null> {
  const signature = cartSignature(items);
  const pending = await db.collection('pending_orders').where('parentId', '==', parentId).get();
  for (const doc of pending.docs) {
    const data = doc.data();
    if (doc.id === orderId || !data.paymentSessionId || cartSignature(data.cartItems || []) !== signature) continue;
    // A payment already settled as an exception (sold out, late, refunded) is not an open checkout:
    // it must not stop the parent from buying the same cart again.
    if (data.status === 'PAYMENT_EXCEPTION') continue;
    const response = await existingCheckoutResponse(doc.id, parentId, true);
    if (!response) continue;
    if (response.status === 409) {
      const body = await response.clone().json().catch(() => ({}));
      if (body.code === 'CHECKOUT_EXPIRED') continue;
    }
    return response;
  }
  return null;
}

const GATEWAY_LOCK_TTL_MS = 30000;
const GATEWAY_LOCK_WAIT_MS = 8000;

/**
 * One payment window is opened at a time per parent (e.g. two tabs pressing Pay together). The
 * second request waits until the first has saved its pending checkout, so it can reuse that
 * payment instead of opening a second Cashfree order. Returns a token to release, or null.
 */
async function acquireParentGatewayLock(parentId: string): Promise<string | null> {
  const ref = db.collection('idempotency_locks').doc(`gateway_${parentId}`);
  const token = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const deadline = Date.now() + GATEWAY_LOCK_WAIT_MS;
  for (;;) {
    const acquired = await db.runTransaction(async (t) => {
      const snap = await t.get(ref);
      const age = snap.exists ? Date.now() - Number(snap.data()?.createdAtMs || 0) : Infinity;
      if (snap.exists && age <= GATEWAY_LOCK_TTL_MS) return false;
      t.set(ref, { id: ref.id, parentId, lockToken: token, createdAtMs: Date.now(), createdAt: new Date().toISOString() });
      return true;
    });
    if (acquired) return token;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function releaseParentGatewayLock(parentId: string, token: string): Promise<void> {
  const ref = db.collection('idempotency_locks').doc(`gateway_${parentId}`);
  try {
    await db.runTransaction(async (t) => {
      const snap = await t.get(ref);
      if (snap.exists && snap.data()?.lockToken === token) t.delete(ref);
    });
  } catch (err: any) {
    console.error('Failed to release parent payment lock:', err?.message);
  }
}

export async function GET(req: Request) {
  try {
    const user = await getCurrentUser(req);
    if (!user || user.role !== 'PARENT' || !user.parentId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const limitParam = searchParams.get('limit');
    const take = limitParam ? Math.min(Math.max(parseInt(limitParam, 10) || 50, 1), 100) : 50;

    // Paid orders plus cancelled ones with their refund state; never unpaid checkout attempts.
    const VISIBLE_PAYMENT_STATUSES = ['PAID', 'REFUND_PENDING', 'REFUNDED', 'REFUND_FAILED'];
    const include = {
      items: {
        include: {
          student: true,
          meal: true,
        },
      },
      payments: true,
    };
    const singleId = searchParams.get('id');
    let orders: any[];
    if (singleId) {
      const one = await prisma.order.findUnique({ where: { id: singleId }, include });
      orders = one && one.parentId === user.parentId && VISIBLE_PAYMENT_STATUSES.includes(one.paymentStatus) ? [one] : [];
    } else {
      orders = await prisma.order.findMany({
        where: {
          parentId: user.parentId,
          paymentStatus: { in: VISIBLE_PAYMENT_STATUSES },
        },
        take,
        include,
        orderBy: { createdAt: 'desc' },
      });
    }

    const formattedOrders = orders.map((order) => ({
      id: order.id,
      parentId: order.parentId,
      totalAmount: order.totalAmount,
      paymentStatus: order.paymentStatus,
      orderStatus: order.orderStatus,
      notes: order.notes,
      createdAt: order.createdAt instanceof Date ? order.createdAt.toISOString() : new Date(order.createdAt).toISOString(),
      items: (order.items || []).map((item: any) => ({
        id: item.id,
        studentId: item.studentId,
        studentName: item.student?.name || 'Student',
        studentGrade: item.student?.grade || '',
        studentCategory: item.studentCategory || item.student?.studentCategory || '',
        studentDivision: divisionOf(item.student?.division) || '',
        mealId: item.mealId,
        mealName: item.mealName || item.meal?.name || 'Meal',
        isExtra: item.kind === 'EXTRA',
        mealCategory: item.meal?.category || 'General',
        mealImage: item.meal?.imageUrl || null,
        isVegetarian: Boolean(item.meal?.isVegetarian),
        date: item.date,
        serviceStatus: itemServedAt(order, item.date, item.id)
          ? 'COLLECTED'
          : serviceStatusFor(order, item.date) === 'COLLECTED'
            ? 'CONFIRMED'
            : serviceStatusFor(order, item.date),
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        totalPrice: item.totalPrice,
        hasAllergyAlert: Boolean(item.hasAllergyAlert),
        conflictAllergens: item.conflictAllergens || null,
      })),
      payments: (order.payments || []).map((p: any) => ({
        id: p.id,
        orderId: p.orderId,
        amount: p.amount,
        paymentMethod: p.paymentMethod,
        status: p.status,
        transactionRef: p.transactionRef,
        upiId: p.upiId,
        cardLastFour: p.cardLastFour,
        bankName: p.bankName,
        createdAt: p.createdAt instanceof Date ? p.createdAt.toISOString() : new Date(p.createdAt).toISOString(),
      })),
    }));

    // Payments received that did not (yet) become an order: under review, refunded, etc.
    const paymentIssues = singleId ? [] : await listOwnPaymentIssues(user.parentId);

    return NextResponse.json({ orders: formattedOrders, paymentIssues });
  } catch (error) {
    console.error('Error fetching parent orders:', error);
    return NextResponse.json({ error: 'Failed to fetch orders' }, { status: 500 });
  }
}

export async function POST(req: Request) {
  let lockAcquired = false;
  let requestKey: string | undefined = undefined;
  let lockToken: string | undefined = undefined;
  let gatewayLock: { parentId: string; token: string } | null = null;
  try {
    const user = await getCurrentUser(req);
    if (!user || user.role !== 'PARENT' || !user.parentId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const parentId = user.parentId;

    // The payment gateway needs the payer's own mobile number; never substitute another one.
    const customerPhone = normalizeIndianMobile(user.phone);
    if (!customerPhone) {
      return NextResponse.json(
        {
          error: 'Please add a valid 10-digit mobile number to your profile before paying. It is required by the payment gateway.',
          code: 'PHONE_REQUIRED',
        },
        { status: 400 }
      );
    }

    // Rate Limiting: 30 checkout submissions per minute per parent
    const clientIp = getClientIp(req);
    const rateLimit = checkRateLimit(`order_${parentId}_${clientIp}`, {
      windowMs: 60000,
      maxRequests: 30,
    });
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: 'Too many order requests. Please wait a moment before trying again.' },
        {
          status: 429,
          headers: { 'Retry-After': String(Math.ceil(rateLimit.resetMs / 1000)) },
        }
      );
    }

    const body = await req.json();
    const {
      cartItems,
      paymentMethod = 'UPI',
      upiId,
      cardLastFour,
      bankName,
      notes,
      idempotencyKey,
    }: {
      cartItems: CartItem[];
      paymentMethod: PaymentMethod;
      upiId?: string;
      cardLastFour?: string;
      bankName?: string;
      notes?: string;
      idempotencyKey?: string;
    } = body;

    if (notes != null && (typeof notes !== 'string' || tooLong(notes, MAX_NOTES_LENGTH))) {
      return NextResponse.json({ error: `Order notes must be at most ${MAX_NOTES_LENGTH} characters.` }, { status: 400 });
    }

    // Order IDs are always generated on the server; the idempotency key only makes retries deterministic.
    const hasIdempotencyKey = typeof idempotencyKey === 'string' && idempotencyKey.length > 0;
    const orderId = generateParentOrderId(parentId, hasIdempotencyKey ? idempotencyKey : null);

    // Check for duplicate submission of the same checkout
    if (hasIdempotencyKey) {
      const duplicate = await existingCheckoutResponse(orderId, parentId, true);
      if (duplicate) return duplicate;
    }

    // Atomic Concurrency Lock: Prevent simultaneous parallel checkouts from creating duplicate sessions
    if (hasIdempotencyKey) {
      requestKey = orderId;
      const lockRef = db.collection('idempotency_locks').doc(orderId);
      lockToken = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const nowMs = Date.now();
      const LOCK_TTL_MS = 30000;

      try {
        await lockRef.create({
          id: orderId,
          parentId,
          createdAt: new Date().toISOString(),
          createdAtMs: nowMs,
          status: 'PROCESSING',
          lockToken,
        });
        lockAcquired = true;
      } catch (lockErr: any) {
        // Code 6 is ALREADY_EXISTS: A concurrent request is already in-flight for this exact key
        if (lockErr.code === 6 || lockErr.message?.includes('ALREADY_EXISTS') || lockErr.message?.includes('already exists')) {
          // Check if existing lock is stale (e.g. prior crashed request)
          const existingLockSnap = await lockRef.get();
          if (existingLockSnap.exists) {
            const data = existingLockSnap.data() as any;
            const lockAge = nowMs - (data?.createdAtMs || new Date(data?.createdAt || 0).getTime() || 0);
            if (lockAge > LOCK_TTL_MS) {
              await db.runTransaction(async (t) => {
                const freshSnap = await t.get(lockRef);
                if (freshSnap.exists) {
                  const freshData = freshSnap.data() as any;
                  const freshAge = Date.now() - (freshData?.createdAtMs || new Date(freshData?.createdAt || 0).getTime() || 0);
                  if (freshAge > LOCK_TTL_MS) {
                    t.set(lockRef, {
                      id: orderId,
                      parentId,
                      createdAt: new Date().toISOString(),
                      createdAtMs: Date.now(),
                      status: 'PROCESSING',
                      lockToken,
                    });
                    lockAcquired = true;
                  }
                }
              });
            }
          }

          if (!lockAcquired) {
            for (let attempt = 0; attempt < 15; attempt++) {
              await new Promise((resolve) => setTimeout(resolve, 200));

              // Check if the concurrent request completed the order or saved the pending checkout
              const ready = await existingCheckoutResponse(orderId, parentId);
              if (ready) return ready;

              // Check if lock was released by earlier request (e.g. error or validation failure)
              const checkLock = await lockRef.get();
              if (!checkLock.exists) {
                try {
                  await lockRef.create({
                    id: orderId,
                    parentId,
                    createdAt: new Date().toISOString(),
                    createdAtMs: Date.now(),
                    status: 'PROCESSING',
                    lockToken,
                  });
                  lockAcquired = true;
                  break;
                } catch {
                  // Another concurrent request acquired it, keep waiting
                }
              }
            }

            if (!lockAcquired) {
              return NextResponse.json(
                { error: 'An order checkout is already in progress for this request. Please wait a moment.' },
                { status: 409 }
              );
            }
          }
        } else {
          throw lockErr;
        }
      }
    }

    if (!cartItems || !Array.isArray(cartItems) || cartItems.length === 0) {
      return NextResponse.json({ error: 'Cart is empty' }, { status: 400 });
    }

    // Check parent record
    const parentRecord = await prisma.parent.findUnique({
      where: { id: parentId },
    });
    if (!parentRecord) {
      return NextResponse.json({ error: 'Parent record not found' }, { status: 404 });
    }

    // Verify all students belong to this parent and load their allergies in 1 parallel query
    const parentStudents = await prisma.student.findMany({
      where: { parentId, isActive: true },
      include: {
        studentAllergies: { include: { allergy: true } },
      },
    });
    const parentStudentsMap = new Map(parentStudents.map((s: any) => [s.id, s]));

    for (const item of cartItems) {
      if (!parentStudentsMap.has(item.studentId)) {
        return NextResponse.json(
          { error: `Unauthorized child selection for student ${item.studentName}` },
          { status: 403 }
        );
      }
    }

    // Batch-fetch all meals from authoritative database to verify prices and allergens
    const mealIds = Array.from(new Set(cartItems.map((it) => it.mealId)));
    const meals = await prisma.meal.findMany({
      where: { id: { in: mealIds } },
      include: {
        mealAllergens: { include: { allergen: true } },
      },
    });
    const mealsMap = new Map(meals.map((m: any) => [m.id, m]));

    // Authoritative Server-side Menu Availability Validation (Single Source of Truth)
    // The student category always comes from the student record, never from the client.
    const cartItemsWithCategory = cartItems.map((it) => {
      const student = parentStudentsMap.get(it.studentId);
      // Same rule as the menu the parent was shown (/api/menu), so checkout never disagrees with it.
      const studentCategory = getStudentCategory(student?.grade, student?.studentCategory);
      const { kind, menuExtraId, ...rest } = it as typeof it & { kind?: unknown; menuExtraId?: unknown };
      void menuExtraId;
      return {
        ...rest,
        studentCategory,
        ...(kind === 'EXTRA' ? { kind: 'EXTRA' as const } : {}),
      };
    });
    const availabilityResult = await validateCartAvailability(cartItemsWithCategory);
    if (!availabilityResult.valid && availabilityResult.firstUnavailableItem) {
      const unavail = availabilityResult.firstUnavailableItem;
      return NextResponse.json(
        {
          error: availabilityResult.errorMessage || `Meal "${unavail.mealName}" is not available for ${unavail.date}.`,
          unavailableItem: {
            // Which child's line: siblings can have the same dish on the same day.
            studentId: cartItemsWithCategory[availabilityResult.items.indexOf(unavail)]?.studentId || null,
            mealId: unavail.mealId,
            mealName: unavail.mealName,
            date: unavail.date,
            reason: unavail.reason,
          },
        },
        { status: 400 }
      );
    }

    // One brunch per child per day across all orders (and the extras limit): refused before paying.
    {
      const { cartConflict, paidLinesForChildren } = await import('@/lib/child-orders');
      const earlier = await paidLinesForChildren(
        (t) => t.get(),
        db,
        cartItemsWithCategory.map((it) => String(it.studentId || '')),
        cartItemsWithCategory.map((it) => String(it.date || ''))
      );
      const conflict = cartConflict(cartItemsWithCategory as any[], earlier);
      if (conflict) {
        return NextResponse.json({ error: conflict.message, code: 'ALREADY_ORDERED' }, { status: 400 });
      }
    }

    // Authoritative Server-side Price & Allergy Evaluation.
    // Main brunch: the price of the child's class (from the student record). Extra: the dish's own price.
    const brunchPrices = await getBrunchPrices();
    let totalAmount = 0;
    const evaluatedCartItems = cartItemsWithCategory.map((item, index) => {
      const meal = mealsMap.get(item.mealId);
      if (!meal) {
        throw new CheckoutError(`${item.mealName || 'A dish'} in your cart is no longer on the menu. Please remove it and try again.`);
      }

      const serverUnitPrice = mainOrExtraPrice(item, meal, brunchPrices);
      if (serverUnitPrice === null) {
        throw new CheckoutError(`${meal.name || 'A dish'} in your cart has no price yet. Please remove it and try again.`);
      }
      const itemQuantity = Math.max(1, parseInt(String(item.quantity), 10) || 1);
      totalAmount += serverUnitPrice * itemQuantity;

      // Extract student allergies
      const student = parentStudentsMap.get(item.studentId);
      const studentAllergiesList: string[] = [];
      if (student?.studentAllergies) {
        student.studentAllergies.forEach((sa: any) => {
          if (sa.allergy?.name) studentAllergiesList.push(sa.allergy.name);
          if (sa.customNote) studentAllergiesList.push(sa.customNote);
        });
      }
      if (student?.allergies) {
        student.allergies.split(/[,;]/).forEach((p: string) => {
          const t = p.trim();
          if (t && !studentAllergiesList.includes(t)) studentAllergiesList.push(t);
        });
      }

      // Extract meal allergens
      const mealAllergensList = (meal.mealAllergens || []).map((ma: any) => ma.allergen?.name).filter(Boolean);
      if (meal.allergens && mealAllergensList.length === 0) {
        meal.allergens.split(/[,;]/).forEach((p: string) => {
          const t = p.trim();
          if (t && !mealAllergensList.includes(t)) mealAllergensList.push(t);
        });
      }

      const allergyResult = ALLERGEN_FEATURE_ENABLED
        ? evaluateAllergyConflict(studentAllergiesList, mealAllergensList, student?.name, meal.name)
        : { hasConflict: false, matchingAllergens: [] as string[] };

      return {
        ...item,
        quantity: itemQuantity,
        menuId: availabilityResult.items[index]?.menuId || null,
        ...((item as { kind?: string }).kind === 'EXTRA' ? { menuExtraId: availabilityResult.items[index]?.menuExtraId || null } : {}),
        mealPrice: serverUnitPrice,
        mealName: meal.name,
        mealCategory: meal.category,
        isVegetarian: meal.isVegetarian,
        hasAllergyAlert: allergyResult.hasConflict,
        conflictAllergens: allergyResult.matchingAllergens.join(', ') || null,
      };
    });
    totalAmount = Math.round(totalAmount * 100) / 100;

    // Check school allergy policy
    const allowAllergySetting = ALLERGEN_FEATURE_ENABLED ? await getSystemSetting('ALLOW_ALLERGY_ORDERS', 'true') : 'true';
    if (allowAllergySetting !== 'true') {
      const conflictingItem = evaluatedCartItems.find((it) => it.hasAllergyAlert);
      if (conflictingItem) {
        return NextResponse.json(
          {
            error: `Meal "${conflictingItem.mealName}" contains allergen (${conflictingItem.conflictAllergens}) conflicting with ${conflictingItem.studentName}'s profile. Ordering meals with allergy warnings is currently restricted by school policy.`,
          },
          { status: 400 }
        );
      }
    }

    // Validate payment credentials
    if (paymentMethod === 'UPI' && upiId && !upiId.includes('@')) {
      return NextResponse.json(
        { error: 'Please enter a valid UPI ID format (e.g. mobile@upi or username@okbank)' },
        { status: 400 }
      );
    }

    const validMethods: PaymentMethod[] = ['UPI', 'CARD', 'NET_BANKING'];
    if (!validMethods.includes(paymentMethod)) {
      return NextResponse.json(
        { error: 'Invalid payment method. Please pay securely using UPI, Card, or Net Banking.' },
        { status: 400 }
      );
    }

    // DEF-03: Production Payment Gateway Enforcement
    // Without Cashfree, checkout fails closed. Mock auto-fulfillment is only allowed when
    // explicitly enabled in an isolated non-production test environment.
    const isCashfreeEnabled = isCashfreeConfigured();
    if (!isCashfreeEnabled && !isMockPaymentAllowed()) {
      console.error('[Payment Gateway Error]: Cashfree credentials are not configured.');
      return NextResponse.json(
        { error: 'Online payment gateway is temporarily unavailable. Please try again later or contact school canteen.' },
        { status: 503 }
      );
    }

    // Return and webhook URLs come from trusted configuration, never from request Host headers
    let originUrl = '';
    let cashfreeMode: string | null = null;
    if (isCashfreeEnabled) {
      try {
        cashfreeMode = getCashfreeMode();
        originUrl = getAppBaseUrl();
      } catch (configErr) {
        if (configErr instanceof PaymentConfigError) {
          console.error('[Payment Config Error]:', configErr.message);
          return NextResponse.json(
            { error: 'Online payment gateway is temporarily unavailable. Please try again later or contact school canteen.' },
            { status: 503 }
          );
        }
        throw configErr;
      }
    }

    const now = new Date().toISOString();
    let cfSession: any = null;

    const hasLockOwnership = async (): Promise<boolean> => {
      if (!requestKey || !lockToken) return true;
      try {
        const currentLockSnap = await db.collection('idempotency_locks').doc(requestKey).get();
        return currentLockSnap.exists && currentLockSnap.data()?.lockToken === lockToken;
      } catch {
        return false;
      }
    };

    const lockLostResponse = async (): Promise<NextResponse> => {
      const existing = await existingCheckoutResponse(orderId, parentId);
      return existing || NextResponse.json(
        { error: 'Checkout session lock expired and was reclaimed by a concurrent request. Please retry.' },
        { status: 409 }
      );
    };

    if (isCashfreeEnabled) {
      const gatewayToken = await acquireParentGatewayLock(parentRecord.id);
      if (!gatewayToken) {
        return NextResponse.json(
          { error: 'Another payment is being opened for your account. Please wait a moment and try again.', code: 'CHECKOUT_IN_PROGRESS' },
          { status: 409 }
        );
      }
      gatewayLock = { parentId: parentRecord.id, token: gatewayToken };
      const sameCart = await openCheckoutForSameCart(parentRecord.id, orderId, evaluatedCartItems);
      if (sameCart) return sameCart;
    }

    // Pre-gateway Lock Ownership Check: abort if another request reclaimed our expired lock
    if (!(await hasLockOwnership())) {
      return lockLostResponse();
    }

    if (isCashfreeEnabled) {
      try {
        cfSession = await createCashfreeOrder({
          orderId,
          orderAmount: totalAmount,
          customer: {
            customerId: parentRecord.id,
            customerName: user.name || 'Parent',
            customerEmail: user.email || 'parent@schoolbite.in',
            customerPhone,
          },
          returnUrl: `${originUrl}/parent/confirmation/${orderId}?order_id={order_id}`,
          notifyUrl: `${originUrl}/api/webhooks/cashfree`,
          orderNote: `SchoolBite Order - ${evaluatedCartItems.length} meals`,
        });
      } catch (cfErr: any) {
        console.error('Failed to create Cashfree payment session:', cfErr);
        if (cfErr.message?.includes('already present') || cfErr.message?.includes('already exists')) {
          try {
            const existingCf = await getCashfreeOrder(orderId);
            // Only reuse an existing gateway order if it is for exactly this amount.
            if (existingCf && Math.abs(Number(existingCf.order_amount) - totalAmount) < 0.01) {
              cfSession = {
                cfOrderId: String(existingCf.cf_order_id || ''),
                orderId: existingCf.order_id,
                orderStatus: existingCf.order_status,
                paymentSessionId: existingCf.payment_session_id,
                orderAmount: Number(existingCf.order_amount),
                orderCurrency: existingCf.order_currency || 'INR',
              };
            }
          } catch (getErr) {
            console.error('Failed to retrieve existing Cashfree session:', getErr);
          }
        }

        if (!cfSession) {
          return NextResponse.json(
            { error: 'Payment gateway error: failed to initialize payment session. Please try again.' },
            { status: 502 }
          );
        }
      }
    }

    // Pre-write Lock Ownership Check: abort before writing if another request reclaimed our expired lock
    if (!(await hasLockOwnership())) {
      return lockLostResponse();
    }

    // Save as pending checkout intent. Strictly DO NOT create any record in 'orders',
    // 'orderItems', or 'payments', and DO NOT decrement portions until payment is verified as PAID!
    await savePendingParentOrder({
      id: orderId,
      parentId: parentRecord.id,
      totalAmount,
      paymentMethod,
      upiId: upiId || null,
      cardLastFour: cardLastFour || null,
      bankName: bankName || null,
      notes: notes || null,
      cartItems: evaluatedCartItems,
      cashfreeOrderId: cfSession?.cfOrderId || null,
      paymentSessionId: cfSession?.paymentSessionId || null,
      createdAt: now,
    });

    if (isCashfreeEnabled) {
      return NextResponse.json({
        success: true,
        orderId,
        paymentSessionId: cfSession?.paymentSessionId || null,
        cfOrderId: cfSession?.cfOrderId || null,
        isCashfree: true,
        cashfreeMode,
        totalAmount,
      });
    }

    // Explicitly isolated development/test mock fallback ONLY (isMockPaymentAllowed() checked above)
    console.warn(`[DEV TEST MODE]: Cashfree disabled. Auto-fulfilling order ${orderId} in local dev mode.`);
    const transactionRef = `MOCK-${Date.now().toString().slice(-8)}`;
    const fulfillRes = await fulfillParentOrder(orderId, {
      amount: totalAmount,
      currency: 'INR',
      transactionRef,
      paymentMethod,
      upiId: upiId || null,
      cardLastFour: cardLastFour || null,
      bankName: bankName || null,
    });

    if (!fulfillRes.success) {
      if (isAutoRefundReason(fulfillRes.reason) && fulfillRes.exceptionRecorded) {
        await refundPaymentException(orderId);
      }
      return NextResponse.json({ error: fulfillRes.message || 'Order could not be confirmed' }, { status: 409 });
    }

    return NextResponse.json({
      success: true,
      orderId: fulfillRes.orderId,
      paymentSessionId: null,
      cfOrderId: null,
      isCashfree: false,
      transactionRef,
      totalAmount,
    });
  } catch (error: any) {
    console.error('Error placing order:', error);
    // Only messages written for parents are shown; anything else (database, gateway, bugs) gets a
    // friendly generic message, and the details stay in the server log.
    if (error instanceof CheckoutError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: 'Your order could not be read. Please refresh the page and try again.' }, { status: 400 });
    }
    return NextResponse.json(
      { error: 'We could not place your order just now. Please try again in a moment.' },
      { status: 500 }
    );
  } finally {
    if (gatewayLock) {
      await releaseParentGatewayLock(gatewayLock.parentId, gatewayLock.token);
    }
    if (lockAcquired && requestKey && lockToken) {
      try {
        const lockRef = db.collection('idempotency_locks').doc(requestKey);
        await db.runTransaction(async (t) => {
          const snap = await t.get(lockRef);
          if (snap.exists && snap.data()?.lockToken === lockToken) {
            t.delete(lockRef);
          }
        });
      } catch (releaseErr) {
        console.error('Failed to release idempotency lock safely:', releaseErr);
      }
    }
  }
}

/**
 * Parents cannot cancel orders themselves (including retrying a refund). Only an admin can
 * cancel and refund an order, from Admin > Orders.
 */
export async function PATCH(req: Request) {
  const user = await getCurrentUser(req);
  if (!user || user.role !== 'PARENT' || !user.parentId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return NextResponse.json(
    {
      error: `Orders cannot be cancelled online. To cancel, please contact the canteen at ${BUSINESS_CONFIG.cancellationContactPhone}.`,
    },
    { status: 403 }
  );
}
