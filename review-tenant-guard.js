/**
 * Review records must never reference a Location owned by another Business.
 * Kept dependency-free so route and publishing tests can exercise the invariant.
 */
export function isReviewLocationInBusiness(review, location) {
  return Boolean(
    review?.businessId &&
    location?.businessId &&
    String(review.businessId) === String(location.businessId)
  );
}
