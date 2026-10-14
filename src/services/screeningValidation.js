// Names record screening participants, not three independent approval rounds.
const validateScreeningReview = (decision, review) => {
  const names = ['rpduHead', 'rdecDirector', 'associateDirector'];
  if (!review || names.some((key) => typeof review[key] !== 'string' || !review[key].trim() || review[key].trim().length > 200)) {
    return { error: 'Record the names of the RPDU Head, RDEC Director, and Associate Director who conducted screening.' };
  }
  if (decision === 'PASS' && (review.deanEndorsed !== true || review.rcEndorsed !== true)) {
    return { error: 'Verify both the College Dean and Research Coordinator endorsements before passing the proposal.' };
  }
  return { value: { ...Object.fromEntries(names.map((key) => [key, review[key].trim()])), deanEndorsed: review.deanEndorsed === true, rcEndorsed: review.rcEndorsed === true } };
};
module.exports = { validateScreeningReview };
