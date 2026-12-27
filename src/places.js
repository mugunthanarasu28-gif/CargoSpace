// Same place, different names: a search for "Madras" should find a trip from "Chennai Port".
const GROUPS = [
  ['chennai', 'madras'], ['mumbai', 'bombay', 'jnpt', 'nhava sheva', 'navi mumbai'], ['kolkata', 'calcutta'], ['bengaluru', 'bangalore'],
  ['kochi', 'cochin', 'ernakulam'], ['thiruvananthapuram', 'trivandrum'], ['tiruchirappalli', 'trichy', 'tiruchi'], ['tiruppur', 'tirupur'],
  ['thoothukudi', 'tuticorin'], ['coimbatore', 'kovai'], ['kozhikode', 'calicut'], ['visakhapatnam', 'vizag'], ['puducherry', 'pondicherry'],
  ['mysuru', 'mysore'], ['mangaluru', 'mangalore'], ['vadodara', 'baroda'], ['varanasi', 'banaras', 'benares'], ['gurugram', 'gurgaon'],
  ['thanjavur', 'tanjore'], ['delhi', 'new delhi'], ['prayagraj', 'allahabad'], ['pune', 'poona'], ['hubballi', 'hubli'], ['belagavi', 'belgaum'],
];
const norm = (s) => ` ${String(s || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;

// True when what someone typed ("madras", "tirup") matches the start of a word in a place, under any of its names.
exports.placeMatches = (place, query) => {
  const q = norm(query).trimEnd();
  if (!q.trim()) return true;
  const p = norm(place);
  if (p.includes(q)) return true;
  return GROUPS.some((g) => g.some((n) => norm(n).startsWith(q)) && g.some((n) => p.includes(norm(n))));
};
