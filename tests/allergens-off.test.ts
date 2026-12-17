import './helpers/isolate-env';
import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FakeFirestore } from './helpers/fake-firestore';
import { useFakeFirestore } from './helpers/session';
import { setFirestoreForTesting } from '../lib/firebase-admin';
import { buildXlsx } from './helpers/xlsx-builder';
import { readFirstSheet } from '../lib/xlsx-reader';
import { applyMonthlyMenu, dishKey, parseMonthlyMenu } from '../lib/monthly-menu';
import { ALLERGEN_FEATURE_ENABLED, ALLERGEN_NOT_PROVIDED_NOTE } from '../lib/allergen-feature';

/** Allergen information is switched off site-wide (lib/allergen-feature.ts); stored data is kept. */

let fs: FakeFirestore;
beforeEach(() => {
  fs = useFakeFirestore();
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-17T20:00:00+05:30') });
});
afterEach(() => {
  mock.timers.reset();
  setFirestoreForTesting(null);
});

const D = (day: number) => 46356 + day; // Excel serial for 2026-12-<day>
const sheet = () =>
  parseMonthlyMenu(readFirstSheet(buildXlsx('Dec-26', [
    ['December 2026 Brunch Menu'],
    ['Day', 'Date', 'Pre-primary', 'Primary', 'Secondary'],
    ['Friday', D(18), 'Paneer Mutter + Dal Lasuni + Rice + Chapati', 'Paneer Mutter + Dal Lasuni + Rice + Chapati', 'Paneer Mutter + Dal Lasuni + Rice + Chapati'],
    ['Saturday', D(19), 'Holiday', 'Holiday', 'Holiday'],
  ])));

test('the switch is off and the parent note has the agreed wording', () => {
  assert.equal(ALLERGEN_FEATURE_ENABLED, false);
  assert.equal(ALLERGEN_NOT_PROVIDED_NOTE, 'Allergen information is not provided. Parents of children with allergies, please contact the school.');
});

test('the import publishes a new dish with only a veg decision and saves no allergens', async () => {
  const key = dishKey('Paneer Mutter + Dal Lasuni + Rice + Chapati');
  const preview = await applyMonthlyMenu(sheet(), { dishes: { [key]: { isVegetarian: true } }, actorId: 'usr_admin', dryRun: true }, fs.asFirestore());
  assert.deepEqual(preview.dishes.map((d) => d.problems), [[]], 'no allergen decision needed');
  assert.equal(preview.ok, true);

  const done = await applyMonthlyMenu(sheet(), { dishes: { [key]: { isVegetarian: true, allergens: 'Milk', noAllergens: true } }, actorId: 'usr_admin' }, fs.asFirestore());
  assert.equal(done.written, true);
  const meal = fs.list('meals').find((m) => m.name === 'Paneer Mutter + Dal Lasuni + Rice + Chapati')!;
  assert.equal(meal.isVegetarian, true);
  assert.equal(meal.allergens, null, 'never recorded as "no allergens" or with typed allergens');
  assert.equal(fs.list('mealAllergens').length, 0);
  assert.equal(fs.list('menus').filter((m) => m.date === '2026-12-18' && m.isActive).length, 3);
  assert.equal(fs.list('menus').filter((m) => m.date === '2026-12-19' && m.isHoliday).length, 3);

  const still = await applyMonthlyMenu(sheet(), { dishes: {}, actorId: 'usr_admin', dryRun: true }, fs.asFirestore());
  assert.equal(still.counts.unchanged, 6, 'publishing again changes nothing');
});

test('the import keeps the allergens already stored on an existing dish (nothing deleted)', async () => {
  fs.seed('meals', 'meal_old', { id: 'meal_old', name: 'Paneer Mutter + Dal Lasuni + Rice + Chapati', price: null, isVegetarian: true, allergens: 'Milk' });
  await applyMonthlyMenu(sheet(), { dishes: {}, actorId: 'usr_admin' }, fs.asFirestore());
  assert.equal(fs.getDoc('meals', 'meal_old')?.allergens, 'Milk');
});

test('no screen shows allergen text or warnings while the switch is off; the parent menu shows the note', () => {
  const read = (p: string) => readFileSync(p, 'utf-8');
  const menu = read('app/parent/menu/page.tsx');
  assert.match(menu, /\{!ALLERGEN_FEATURE_ENABLED && \(\s*<p[^>]*data-testid="allergen-note">\s*\{ALLERGEN_NOT_PROVIDED_NOTE\}/);
  assert.match(menu, /\{ALLERGEN_FEATURE_ENABLED && menuItem\.meal\.allergens && \(/, '"Contains allergens" hidden');
  assert.match(menu, /\{ALLERGEN_FEATURE_ENABLED && menuItem\.allergyEvaluation\?\.hasConflict && \(/, 'brunch allergy alert hidden');
  assert.match(menu, /\{ALLERGEN_FEATURE_ENABLED && extra\.allergyEvaluation\?\.hasConflict && \(/, 'extra allergy alert hidden');
  assert.match(menu, /if \(ALLERGEN_FEATURE_ENABLED && allergy\?\.hasConflict\)/, 'no add-to-cart allergy prompt');
  assert.match(menu, /if \(ALLERGEN_FEATURE_ENABLED && extra\.allergyEvaluation\?\.hasConflict\)/);

  const imp = read('app/staff/menu-import/page.tsx');
  assert.match(imp, /\{ALLERGEN_FEATURE_ENABLED && \(\s*<label[^>]*>\s*Allergens \(comma separated\)/, 'allergen field hidden');
  assert.match(imp, /\{ALLERGEN_FEATURE_ENABLED && \(\s*<label[^>]*>\s*<input\s+type="checkbox"[\s\S]*?checked=\{v\.noAllergens\}/, '"contains none" box hidden');

  assert.match(read('app/staff/orders/page.tsx'), /\{ALLERGEN_FEATURE_ENABLED && r\.hasAllergyAlert && \(/, 'Serve allergy badge hidden');

  const users = read('app/admin/users/page.tsx');
  assert.match(users, /\{ALLERGEN_FEATURE_ENABLED && <th className="py-3\.5 px-4">Allergies<\/th>\}/);
  assert.match(users, /\{ALLERGEN_FEATURE_ENABLED && <th className="py-3\.5 px-4">Allergy Alert<\/th>\}/);
  assert.match(users, /\{ALLERGEN_FEATURE_ENABLED && \(\s*<>\s*<div[^>]*>\s*<div>\s*<span[^>]*>Allergies Recorded/);
  assert.match(users, /\{ALLERGEN_FEATURE_ENABLED && \(\s*<>\s*\{\/\* Allergy State Filter \*\/\}/);
  assert.match(users, /\{ALLERGEN_FEATURE_ENABLED && \(\s*<div>\s*<span[^>]*>Allergies<\/span>/, 'student details: allergies hidden');

  assert.match(read('app/terms-and-conditions/page.tsx'), /Allergen information is not provided\. Parents of children with allergies, please contact the school\./);
});
