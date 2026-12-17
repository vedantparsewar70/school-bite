/**
 * Allergen information is switched OFF across the site (school decision, December 2026): dishes
 * carry no allergen details, the import no longer asks for them, and parents, staff and admin see
 * no allergen text, allergy alerts or allergy-based order checks.
 *
 * Nothing is deleted: allergen fields already stored on dishes, children and past order lines stay
 * in the database. Setting this back to true restores every screen and check as it was.
 *
 * Safe for client components: no server imports.
 */
export const ALLERGEN_FEATURE_ENABLED = false;

/** Shown once on the parent menu page while allergen information is off. */
export const ALLERGEN_NOT_PROVIDED_NOTE =
  'Allergen information is not provided. Parents of children with allergies, please contact the school.';
