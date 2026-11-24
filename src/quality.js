// Automated data-quality checks on a provider's application.
// The score helps the admin decide; the final approval still needs a passed physical inspection.

const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const PIN_RE = /^[1-9][0-9]{5}$/;
const PHONE_RE = /^(\+91[\s-]?)?[6-9][0-9]{9}$/;

function assessProvider(p, user) {
  const checks = [];
  const add = (label, weight, pass, hint) => checks.push({ label, weight, pass: !!pass, hint: pass ? null : hint });

  const gstin = (p.gstin || '').toUpperCase().trim();
  const pan = (p.pan || '').toUpperCase().trim();
  add('GSTIN present and well-formed', 20, GSTIN_RE.test(gstin), 'Provide a valid 15-character GSTIN');
  add('PAN present and well-formed', 10, PAN_RE.test(pan), 'Provide a valid 10-character PAN');
  add('PAN matches GSTIN', 10, gstin && pan && gstin.slice(2, 12) === pan, 'Characters 3-12 of GSTIN should equal the PAN');
  add('Valid Indian mobile number', 10, PHONE_RE.test((user.phone || '').replace(/\s/g, '')), 'Provide a 10-digit mobile number');
  add('Full address with city, state and PIN', 15,
    (p.address || '').trim().length >= 8 && p.city && p.state && PIN_RE.test(p.pincode || ''),
    'Complete the address, city, state and a 6-digit PIN code');
  add('At least one transport mode', 5, (p.modes || '').split(',').filter(Boolean).length > 0, 'Pick rail, road, ship or air');
  add('Fleet / capacity details described', 15, (p.fleet_details || '').trim().length >= 20, 'Describe vehicles, containers or capacity (20+ characters)');
  add('Operating licence / registration number', 10, (p.licence_no || '').trim().length >= 4, 'Add your MTO, CHA, IATA or permit number');
  add('Years in operation stated', 5, Number(p.years_in_operation) >= 0 && p.years_in_operation !== null && p.years_in_operation !== '', 'State years in operation');

  const total = checks.reduce((s, c) => s + c.weight, 0);
  const got = checks.reduce((s, c) => s + (c.pass ? c.weight : 0), 0);
  return { score: Math.round((got / total) * 100), checks };
}

// Minimum data-quality score an application needs before an admin may approve it.
const MIN_APPROVAL_SCORE = Number(process.env.MIN_APPROVAL_SCORE || 70);

module.exports = { assessProvider, MIN_APPROVAL_SCORE };
