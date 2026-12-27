// Basic filter that stops clearly abusive words being posted. Reports and blocking cover the rest.
const WORDS = [
  'fuck', 'fucker', 'fucking', 'motherfucker', 'cunt', 'bitch', 'bastard', 'asshole', 'whore', 'slut', 'nigger', 'faggot',
  'madarchod', 'behenchod', 'bhenchod', 'chutiya', 'bhosdike', 'gandu', 'thevidiya', 'punda', 'koothi',
];
const RE = new RegExp(`(?<![\\p{L}\\p{N}])(${WORDS.join('|')})(?![\\p{L}\\p{N}])`, 'iu');
exports.isAbusive = (text) => RE.test(String(text || ''));
