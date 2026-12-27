// Small in-memory limiter (one server process). Slows down password guessing and mass sign-ups.
module.exports = function rateLimit({ windowMs, max }) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [k, h] of hits) if (h.reset <= now) hits.delete(k);
  }, windowMs).unref();
  return (req, res, next) => {
    const now = Date.now();
    let h = hits.get(req.ip);
    if (!h || h.reset <= now) { h = { n: 0, reset: now + windowMs }; hits.set(req.ip, h); }
    h.n += 1;
    if (h.n <= max) return next();
    res.setHeader('Retry-After', Math.ceil((h.reset - now) / 1000));
    return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' });
  };
};
