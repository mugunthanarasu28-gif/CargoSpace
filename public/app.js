/* CargoSpace front end: a small hash-routed single page app with no build step. */
(() => {
  const $app = document.getElementById('app');
  const state = { user: null, provider: null, socket: null, unread: 0, containers: new Map(), activeConvo: null };

  // ---------- utilities ----------
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const inr = (n) => '₹' + Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  const fmtDate = (d) => (d ? new Date(d.length === 10 ? d + 'T00:00:00' : d.replace(' ', 'T') + 'Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
  const fmtTime = (d) => new Date(d.replace(' ', 'T') + 'Z').toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
  const label = (s) => String(s || '').replace(/_/g, ' ');
  const today = () => new Date().toISOString().slice(0, 10);

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      method: opts.method || (opts.body ? 'POST' : 'GET'),
      headers: opts.body ? { 'Content-Type': 'application/json' } : {},
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      credentials: 'same-origin',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  function toast(msg, ms = 3200) {
    const t = document.createElement('div');
    t.className = 'toast'; t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), ms);
  }

  function formData(form) {
    const out = {};
    new FormData(form).forEach((v, k) => {
      if (k in out) out[k] = [].concat(out[k], v); else out[k] = v;
    });
    return out;
  }

  function bindForm(form, handler) {
    const err = form.querySelector('.error');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = form.querySelector('button[type=submit]');
      if (err) err.textContent = '';
      if (btn) btn.disabled = true;
      try { await handler(formData(form), form); } catch (ex) { if (err) err.textContent = ex.message; else toast(ex.message); } finally { if (btn) btn.disabled = false; }
    });
  }

  function modal(html) {
    const bg = document.createElement('div');
    bg.className = 'modal-bg';
    bg.innerHTML = `<div class="modal" role="dialog" aria-modal="true">${html}</div>`;
    bg.addEventListener('click', (e) => { if (e.target === bg || e.target.closest('[data-close]')) bg.remove(); });
    document.body.appendChild(bg);
    return bg;
  }

  const callLink = (phone) => (phone ? `<a class="tel" href="tel:${esc(String(phone).replace(/[^\d+]/g, ''))}">${esc(phone)}</a>` : '<span class="muted">No phone given</span>');

  const go = (hash) => { location.hash = hash; };
  const isMarketUser = () => state.user && (state.user.role !== 'provider' || state.user.provider_status === 'approved');

  // ---------- session & realtime ----------
  async function loadMe() {
    const me = await api('/api/me');
    state.user = me.user; state.provider = me.provider || null;
    if (state.user && !state.socket) connectSocket();
    if (!state.user && state.socket) { state.socket.disconnect(); state.socket = null; }
    if (state.user) refreshUnread();
    renderNav();
  }

  function connectSocket() {
    const s = io({ withCredentials: true });
    state.socket = s;
    const setLive = (on) => document.querySelectorAll('.live').forEach((el) => el.classList.toggle('off', !on));
    s.on('connect', () => setLive(true));
    s.on('disconnect', () => setLive(false));
    s.on('container:update', onContainerUpdate);
    s.on('chat:message', onChatMessage);
    s.on('chat:typing', (d) => {
      if (state.activeConvo === d.conversationId) {
        const el = document.getElementById('typing');
        if (el) { el.textContent = 'typing…'; clearTimeout(el._t); el._t = setTimeout(() => { el.textContent = ''; }, 2000); }
      }
    });
    s.on('booking:new', () => { toast('New booking received'); if (route().name === 'provider') render(); });
    s.on('booking:cancelled', (d) => { toast(`A booking on ${d.code} was cancelled`); if (['bookings', 'provider'].includes(route().name)) render(); });
    s.on('provider:status', async () => { await loadMe(); toast('Your application status changed'); render(); });
    s.on('admin:applications', () => { if (route().name === 'admin') render(); });
  }

  async function refreshUnread() {
    try {
      const { conversations } = await api('/api/conversations');
      state.unread = conversations.reduce((s, c) => s + c.unread, 0);
      renderNav();
    } catch { /* ignore */ }
  }

  // ---------- nav ----------
  function renderNav() {
    const nav = document.getElementById('nav');
    const who = document.getElementById('who');
    const u = state.user;
    const r = route().name;
    const link = (h, name, text) => `<a href="#/${h}" class="${r === name ? 'active' : ''}">${text}</a>`;
    let links = '';
    if (!u) links = link('login', 'login', 'Log in') + link('register', 'register', 'Register');
    else {
      if (isMarketUser()) links += link('market', 'market', 'Find space');
      if (u.role === 'trader') links += link('bookings', 'bookings', 'My bookings');
      if (u.role === 'provider') links += link('provider', 'provider', state.user.provider_status === 'approved' ? 'My containers' : 'My application');
      if (u.role === 'admin') links += link('admin', 'admin', 'Provider approvals');
      if (u.role !== 'admin' && isMarketUser()) links += link('chat', 'chat', `Messages${state.unread ? `<span class="badge-dot">${state.unread}</span>` : ''}`);
    }
    nav.innerHTML = links;
    who.innerHTML = u ? `<span>${esc(u.name)} · ${esc(u.role)}</span><button class="ghost" id="logout" style="color:#cfd8e6">Log out</button>` : '';
    const lo = document.getElementById('logout');
    if (lo) lo.onclick = async () => { await api('/api/auth/logout', { method: 'POST' }); await loadMe(); go('#/'); };
  }

  // ---------- router ----------
  function route() {
    const [name = '', ...rest] = location.hash.replace(/^#\/?/, '').split('?')[0].split('/');
    return { name, args: rest };
  }

  const views = { '': home, login, register, apply, market, bookings, provider, admin, chat };

  async function render() {
    const r = route();
    renderNav();
    if (!state.user && !['', 'login', 'register', 'apply'].includes(r.name)) return go('#/login');
    if (state.user && ['', 'login', 'register', 'apply'].includes(r.name)) return go(defaultRoute());
    if (r.name === 'market' && !isMarketUser()) return go('#/provider');
    if (r.name !== 'chat') state.activeConvo = null;
    const view = views[r.name] || home;
    try { await view(...r.args); } catch (e) { $app.innerHTML = `<div class="card"><p class="error">${esc(e.message)}</p></div>`; }
  }

  function defaultRoute() {
    const u = state.user;
    if (u.role === 'admin') return '#/admin';
    if (u.role === 'provider') return u.provider_status === 'approved' ? '#/market' : '#/provider';
    return '#/market';
  }

  // ---------- public views ----------
  function home() {
    $app.innerHTML = `
      <section class="hero stack">
        <h1>Ship small consignments in spare container space</h1>
        <p>Exporters and importers find partially filled containers, trucks, wagons and air ULDs from verified local logistics providers, reserve the space they need and call the driver or provider directly.</p>
        <div class="row"><a class="btn" style="background:var(--accent);border-color:var(--accent);color:var(--ink)" href="#/register">I'm a trader</a><a class="btn secondary" href="#/apply">I'm a logistics provider</a><a href="#/login" style="color:#fff">Log in</a></div>
      </section>
      <div class="choices" style="margin-top:20px">
        <div class="card"><h3>Live availability</h3><p class="muted">See free space container by container, updated the moment someone books.</p></div>
        <div class="card"><h3>Verified providers</h3><p class="muted">Rail, road, sea and air providers are approved only after an inspection and a data quality review.</p></div>
        <div class="card"><h3>Contact directly</h3><p class="muted">See the driver and cargo details, then call or message to agree pickup and price. No online payment.</p></div>
      </div>`;
  }

  function login() {
    $app.innerHTML = `
      <div class="card" style="max-width:420px;margin:20px auto">
        <h1>Log in</h1>
        <form id="f" class="stack">
          <label>Email<input name="email" type="email" required autocomplete="email"></label>
          <label>Password<input name="password" type="password" required autocomplete="current-password"></label>
          <p class="error"></p>
          <button type="submit">Log in</button>
          <p class="small muted">New here? <a href="#/register">Register as a trader</a> or <a href="#/apply">apply as a logistics provider</a>.</p>
        </form>
      </div>`;
    bindForm(document.getElementById('f'), async (d) => { await api('/api/auth/login', { body: d }); await loadMe(); go(defaultRoute()); });
  }

  function register() {
    $app.innerHTML = `
      <div class="card" style="max-width:640px;margin:20px auto">
        <h1>Register as a trader</h1>
        <p class="muted">For exporters and importers. Registration is instant, with no checks.</p>
        <form id="f" class="stack">
          <div class="fields">
            <label>Your name<input name="name" required></label>
            <label>Company<input name="company"></label>
            <label>Email<input name="email" type="email" required></label>
            <label>Mobile<input name="phone" inputmode="tel"></label>
            <label>I am an<select name="trader_type"><option value="exporter">Exporter</option><option value="importer">Importer</option><option value="both">Both</option></select></label>
            <label>Password<input name="password" type="password" minlength="6" required></label>
          </div>
          <p class="error"></p>
          <button type="submit">Create account</button>
          <p class="small muted">Run a logistics business? <a href="#/apply">Apply as a provider</a>.</p>
        </form>
      </div>`;
    bindForm(document.getElementById('f'), async (d) => { await api('/api/auth/register-trader', { body: d }); await loadMe(); go('#/market'); toast('Welcome! Your account is ready.'); });
  }

  function providerFormFields(p = {}, u = {}, withAccount = true) {
    const modes = (p.modes || '').split(',');
    const v = (k) => esc(p[k] ?? '');
    return `
      ${withAccount ? `
      <h3>Account</h3>
      <div class="fields">
        <label>Contact person<input name="name" required></label>
        <label>Email<input name="email" type="email" required></label>
        <label>Password<input name="password" type="password" minlength="6" required></label>
        <label>Trading name<input name="company"></label>
      </div>` : ''}
      <h3>Business details</h3>
      <div class="fields">
        <label>Registered legal name<input name="legal_name" value="${v('legal_name')}" required></label>
        <label>Mobile<input name="phone" inputmode="tel" value="${esc(u.phone ?? '')}" placeholder="10-digit mobile"></label>
        <label>GSTIN<input name="gstin" value="${v('gstin')}" maxlength="15" placeholder="22AAAAA0000A1Z5" style="text-transform:uppercase"></label>
        <label>PAN<input name="pan" value="${v('pan')}" maxlength="10" placeholder="AAAAA0000A" style="text-transform:uppercase"></label>
        <label>Licence / registration no.<input name="licence_no" value="${v('licence_no')}" placeholder="MTO, CHA, IATA or permit no."></label>
        <label>Years in operation<input name="years_in_operation" type="number" min="0" value="${v('years_in_operation')}"></label>
        <label class="full">Transport modes
          <span class="checks">${['rail', 'road', 'ship', 'air'].map((m) => `<label><input type="checkbox" name="modes" value="${m}" ${modes.includes(m) ? 'checked' : ''}> ${m === 'ship' ? 'Sea' : m[0].toUpperCase() + m.slice(1)}</label>`).join('')}</span>
        </label>
        <label class="full">Address<input name="address" value="${v('address')}"></label>
        <label>City<input name="city" value="${v('city')}"></label>
        <label>State<input name="state" value="${v('state')}"></label>
        <label>PIN code<input name="pincode" value="${v('pincode')}" maxlength="6" inputmode="numeric"></label>
        <label>Website<input name="website" value="${v('website')}"></label>
        <label class="full">Fleet and capacity details<textarea name="fleet_details" rows="3" placeholder="e.g. 8 x 32ft trucks, NVOCC with 30 TEU/month on Chennai–Gulf">${v('fleet_details')}</textarea></label>
      </div>`;
  }

  function apply() {
    $app.innerHTML = `
      <div class="card" style="max-width:820px;margin:20px auto">
        <h1>Apply as a logistics provider</h1>
        <p class="muted">Rail, road, sea and air operators can list spare space once approved. We score the completeness and accuracy of your details, then inspect your yard, fleet or office. Approval follows a passed inspection.</p>
        <form id="f" class="stack">
          ${providerFormFields()}
          <p class="error"></p>
          <button type="submit">Submit application</button>
        </form>
      </div>`;
    bindForm(document.getElementById('f'), async (d) => {
      const r = await api('/api/auth/apply-provider', { body: d });
      await loadMe(); go('#/provider');
      toast(`Application submitted. Data quality score: ${r.quality.score}/100`);
    });
  }

  // ---------- marketplace ----------
  function containerCard(c) {
    const usedPct = Math.min(100, ((c.capacity_cbm - c.available_cbm) / c.capacity_cbm) * 100);
    const canBook = state.user.role === 'trader' && c.available_cbm > 0;
    return `
      <article class="card container-card" data-cid="${c.id}">
        <div class="row spread"><span class="pill ${esc(c.mode)}">${c.mode === 'ship' ? 'sea' : esc(c.mode)}</span><span class="small muted">${esc(c.container_type)} · ${esc(c.code)}</span></div>
        <h3 class="route">${esc(c.origin)}<span class="arrow">→</span>${esc(c.destination)}</h3>
        <div class="small muted">Departs ${fmtDate(c.departure_date)}${c.arrival_date ? ` · arrives ${fmtDate(c.arrival_date)}` : ''}</div>
        <div class="meter" title="${c.fill_pct}% filled"><div class="used" style="width:${usedPct}%"></div><div class="free" style="width:${100 - usedPct}%"></div></div>
        <div class="small muted">${c.fill_pct}% filled</div>
        <div class="stats">
          <div><b>${c.available_cbm}</b><span>CBM free</span></div>
          <div><b>${Number(c.available_kg).toLocaleString('en-IN')}</b><span>kg free</span></div>
          <div><b>${inr(c.price_per_cbm)}</b><span>per CBM</span></div>
        </div>
        <div class="small">By <b>${esc(c.provider_company || c.provider_name)}</b></div>
        ${c.cargo_details ? `<div class="small"><b>Cargo:</b> ${esc(c.cargo_details)}</div>` : ''}
        ${c.contact_name ? `<div class="contact"><span class="small muted">Driver / contact</span><div class="row spread"><b>${esc(c.contact_name)}</b>${callLink(c.contact_phone)}</div></div>` : ''}
        ${c.notes ? `<div class="small muted">${esc(c.notes)}</div>` : ''}
        <div class="row" style="margin-top:10px">
          ${canBook ? `<button data-book="${c.id}">Book space</button>` : ''}
          ${state.user.role === 'trader' ? `<button class="secondary" data-chat="${c.provider_id}" data-container="${c.id}">Message provider</button>` : ''}
          ${c.available_cbm <= 0 ? '<span class="pill rejected">Full</span>' : ''}
        </div>
      </article>`;
  }

  async function market() {
    const q = new URLSearchParams(location.hash.split('?')[1] || '');
    $app.innerHTML = `
      <div class="stack">
        <div class="row spread"><h1 style="margin:0">Available container space</h1><span class="live ${state.socket?.connected ? '' : 'off'}">Live</span></div>
        <form id="filters" class="card"><div class="fields">
          <label>Mode<select name="mode"><option value="">Any</option><option value="road">Road</option><option value="rail">Rail</option><option value="ship">Sea</option><option value="air">Air</option></select></label>
          <label>From<input name="origin" placeholder="e.g. Chennai"></label>
          <label>To<input name="destination" placeholder="e.g. Dubai"></label>
          <label>Need at least (CBM)<input name="min_cbm" type="number" step="0.1" min="0"></label>
        </div><div class="row" style="margin-top:12px"><button type="submit">Search</button><button type="reset" class="secondary">Clear</button></div></form>
        <div id="grid" class="grid"></div>
      </div>`;
    const f = document.getElementById('filters');
    for (const [k, v] of q) if (f.elements[k]) f.elements[k].value = v;
    const load = async () => {
      const params = new URLSearchParams(Object.entries(formData(f)).filter(([, v]) => v));
      const { containers } = await api('/api/containers?' + params);
      state.containers = new Map(containers.map((c) => [c.id, c]));
      state.filters = Object.fromEntries(params);
      drawGrid();
    };
    f.addEventListener('submit', (e) => { e.preventDefault(); load(); });
    f.addEventListener('reset', () => setTimeout(load));
    document.getElementById('grid').addEventListener('click', (e) => {
      const b = e.target.closest('[data-book]'); if (b) openBooking(Number(b.dataset.book));
      const ch = e.target.closest('[data-chat]'); if (ch) startChat({ provider_id: Number(ch.dataset.chat), container_id: Number(ch.dataset.container) });
    });
    await load();
  }

  function drawGrid() {
    const grid = document.getElementById('grid');
    if (!grid) return;
    const list = [...state.containers.values()].sort((a, b) => a.departure_date.localeCompare(b.departure_date));
    grid.innerHTML = list.length ? list.map(containerCard).join('') : '<div class="card empty">No open containers match your search right now. New space appears here live.</div>';
  }

  function matchesFilters(c) {
    const f = state.filters || {};
    if (c.status !== 'open' || c.departure_date < today()) return false;
    if (f.mode && c.mode !== f.mode) return false;
    if (f.origin && !c.origin.toLowerCase().includes(f.origin.toLowerCase())) return false;
    if (f.destination && !c.destination.toLowerCase().includes(f.destination.toLowerCase())) return false;
    if (f.min_cbm && c.available_cbm < Number(f.min_cbm)) return false;
    return true;
  }

  function onContainerUpdate(c) {
    const r = route().name;
    if (r === 'market') {
      if (matchesFilters(c)) state.containers.set(c.id, c); else state.containers.delete(c.id);
      drawGrid();
      document.querySelector(`[data-cid="${c.id}"]`)?.classList.add('flash');
    }
    if (r === 'provider' && c.provider_id === state.user.id) render();
    const live = document.getElementById('bk-avail');
    if (live && Number(live.dataset.cid) === c.id) live.textContent = `${c.available_cbm} CBM and ${Number(c.available_kg).toLocaleString('en-IN')} kg free right now`;
  }

  function openBooking(id) {
    const c = state.containers.get(id);
    const m = modal(`
      <h2>Book space</h2>
      <p><b>${esc(c.origin)} → ${esc(c.destination)}</b><br><span class="small muted">${esc(c.container_type)} ${esc(c.code)} · departs ${fmtDate(c.departure_date)} · ${esc(c.provider_company)}</span></p>
      <p class="small live" id="bk-avail" data-cid="${c.id}">${c.available_cbm} CBM and ${Number(c.available_kg).toLocaleString('en-IN')} kg free right now</p>
      <form id="bk" class="stack">
        <div class="fields">
          <label>Space needed (CBM)<input name="cbm" type="number" step="0.1" min="0.1" max="${c.available_cbm}" required></label>
          <label>Gross weight (kg)<input name="weight_kg" type="number" step="1" min="1" max="${c.available_kg}" required></label>
          <label class="full">What are you shipping?<input name="cargo_description" required placeholder="e.g. 40 cartons of cotton garments, HS 6109"></label>
          <label class="full">Your phone number (shared with the provider)<input name="contact_phone" inputmode="tel" value="${esc(state.user.phone || '')}" required></label>
        </div>
        <div class="row spread"><span>Estimated price</span><b id="bk-total" class="score">${inr(0)}</b></div>
        <p class="small muted">Nothing is paid here. This reserves the space, and you agree price, pickup and payment directly with the provider.</p>
        <p class="error"></p>
        <div class="row"><button type="submit">Reserve space</button><button type="button" class="secondary" data-close>Cancel</button></div>
      </form>`);
    const form = m.querySelector('#bk');
    form.cbm.addEventListener('input', () => { m.querySelector('#bk-total').textContent = inr((Number(form.cbm.value) || 0) * c.price_per_cbm); });
    bindForm(form, async (d) => {
      const r = await api('/api/bookings', { body: { ...d, container_id: c.id } });
      m.remove();
      const done = modal(`
        <h2>Space reserved</h2>
        <p>Now contact <b>${esc(r.contact.name)}</b> (${esc(r.contact.company)}) to agree pickup and payment.</p>
        <p class="score">${callLink(r.contact.phone)}</p>
        <p class="small muted">The provider can see your cargo details and phone number too. You can find this contact again in My bookings.</p>
        <div class="row"><button data-close id="bk-done">See my bookings</button></div>`);
      done.querySelector('#bk-done').onclick = () => go('#/bookings');
    });
  }

  function cancelBooking(id) {
    const m = modal(`
      <h2>Cancel this booking?</h2>
      <p>The space is released for other traders. Call the other party too if you have already agreed a pickup.</p>
      <div class="row"><button class="danger" id="cx-yes">Cancel booking</button><button class="secondary" data-close>Keep it</button></div>`);
    m.querySelector('#cx-yes').onclick = async () => {
      m.remove();
      try { await api(`/api/bookings/${id}/cancel`, { method: 'POST' }); toast('Booking cancelled'); } catch (e) { toast(e.message); }
      render();
    };
  }

  // ---------- trader bookings ----------
  async function bookings() {
    const { bookings: list } = await api('/api/bookings');
    $app.innerHTML = `
      <div class="card"><h1>My bookings</h1>
      ${list.length ? `<div class="table-wrap"><table><thead><tr><th>Container</th><th>Route</th><th>Departs</th><th>Space</th><th>Est. price</th><th>Driver / contact</th><th>Status</th><th></th></tr></thead><tbody>
      ${list.map((b) => `<tr>
        <td><span class="pill ${esc(b.mode)}">${b.mode === 'ship' ? 'sea' : esc(b.mode)}</span><br>${esc(b.code)}<br><span class="small muted">${esc(b.provider_company)}</span></td>
        <td>${esc(b.origin)} → ${esc(b.destination)}<br><span class="small muted">${esc(b.cargo_description)}</span></td>
        <td>${fmtDate(b.departure_date)}</td>
        <td>${b.cbm} CBM<br><span class="small muted">${b.weight_kg} kg</span></td>
        <td>${inr(b.amount_paise / 100)}</td>
        <td>${esc(b.contact_name)}<br>${callLink(b.provider_phone)}</td>
        <td><span class="pill ${esc(b.status)}">${esc(label(b.status))}</span></td>
        <td class="row">
          <button class="secondary" data-chat="${b.provider_id}" data-container="${b.container_id}">Message</button>
          ${b.status === 'confirmed' ? `<button class="ghost" data-cancel="${b.id}">Cancel</button>` : ''}
        </td></tr>`).join('')}
      </tbody></table></div>` : '<p class="empty">No bookings yet. <a href="#/market">Find space</a></p>'}
      </div>`;
    $app.onclick = async (e) => {
      const c = e.target.closest('[data-cancel]');
      if (c) cancelBooking(c.dataset.cancel);
      const ch = e.target.closest('[data-chat]');
      if (ch) startChat({ provider_id: Number(ch.dataset.chat), container_id: Number(ch.dataset.container) });
    };
  }

  // ---------- provider ----------
  function statusSteps(status) {
    const order = ['submitted', 'inspection_scheduled', 'approved'];
    const idx = order.indexOf(status);
    const names = { submitted: 'Data review', inspection_scheduled: 'Inspection', approved: 'Approved' };
    if (status === 'rejected' || status === 'changes_requested') return `<div class="steps"><span class="done">Submitted</span><span class="now">${status === 'rejected' ? 'Rejected' : 'Changes requested'}</span></div>`;
    return `<div class="steps">${order.map((s, i) => `<span class="${i < idx || status === 'approved' ? 'done' : i === idx ? 'now' : ''}">${names[s]}</span>`).join('')}</div>`;
  }

  function qualityList(checks) {
    return `<ul class="qual">${checks.map((c) => `<li class="${c.pass ? 'pass' : 'fail'}">${esc(c.label)}${c.hint ? ` <span class="small muted">: ${esc(c.hint)}</span>` : ''}</li>`).join('')}</ul>`;
  }

  async function provider() {
    await loadMe();
    const p = state.provider;
    if (p.status !== 'approved') {
      const editable = ['submitted', 'changes_requested', 'rejected'].includes(p.status);
      $app.innerHTML = `
        <div class="stack">
          <div class="card">
            <div class="row spread"><h1 style="margin:0">Your provider application</h1><span class="pill ${esc(p.status)}">${esc(label(p.status))}</span></div>
            ${statusSteps(p.status)}
            ${p.status === 'submitted' ? '<p>Thanks. An administrator is reviewing your details and will schedule an inspection.</p>' : ''}
            ${p.status === 'inspection_scheduled' ? `<p>Inspection scheduled for <b>${fmtDate(p.inspection_date)}</b>${p.inspector ? ` with ${esc(p.inspector)}` : ''}.${p.inspection_passed === 1 ? ' The inspection was passed; the final decision is pending.' : p.inspection_passed === 0 ? ' The inspection did not pass.' : ''}</p>` : ''}
            ${p.decision_note ? `<p><b>Note from the reviewer:</b> ${esc(p.decision_note)}</p>` : ''}
            <div class="row"><div><div class="muted small">Data quality score</div><div class="score">${p.quality_score}/100</div></div><div class="small muted">Approval needs at least ${p.min_score} and a passed inspection.</div></div>
            ${qualityList(p.quality_report)}
          </div>
          ${editable ? `<div class="card"><h2>Update your details</h2><p class="muted small">Improving missing or invalid details raises your score. Saving resubmits the application.</p>
            <form id="f" class="stack">${providerFormFields(p, state.user, false)}<p class="error"></p><button type="submit">Save and resubmit</button></form></div>` : ''}
        </div>`;
      const f = document.getElementById('f');
      if (f) bindForm(f, async (d) => { const r = await api('/api/provider/application', { method: 'PUT', body: d }); toast(`Resubmitted. Score: ${r.quality.score}/100`); render(); });
      return;
    }
    const [{ containers }, { bookings: bks }] = await Promise.all([api('/api/provider/containers'), api('/api/provider/bookings')]);
    $app.innerHTML = `
      <div class="stack">
        <div class="row spread"><h1 style="margin:0">My containers</h1><div class="row"><span class="live ${state.socket?.connected ? '' : 'off'}">Live</span><button id="add">+ List spare space</button></div></div>
        <div class="card table-wrap">${containers.length ? `<table><thead><tr><th>Container</th><th>Route</th><th>Driver / contact</th><th>Departs</th><th>Capacity</th><th>Free now</th><th>Price/CBM</th><th>Status</th><th></th></tr></thead><tbody>
          ${containers.map((c) => `<tr>
            <td><span class="pill ${esc(c.mode)}">${c.mode === 'ship' ? 'sea' : esc(c.mode)}</span><br>${esc(c.code)}<br><span class="small muted">${esc(c.container_type)}</span></td>
            <td>${esc(c.origin)} → ${esc(c.destination)}</td><td>${esc(c.contact_name)}<br>${callLink(c.contact_phone)}</td><td>${fmtDate(c.departure_date)}</td>
            <td>${c.capacity_cbm} CBM<br><span class="small muted">${c.capacity_kg} kg</span></td>
            <td><b>${c.available_cbm} CBM</b><br><span class="small muted">${c.available_kg} kg · ${c.fill_pct}% full</span><br><span class="small muted">${c.booked_cbm} CBM booked by traders</span></td>
            <td>${inr(c.price_per_cbm)}</td><td><span class="pill ${c.status === 'open' ? 'approved' : ''}">${esc(c.status)}</span></td>
            <td><button class="secondary" data-edit="${c.id}">Edit</button></td></tr>`).join('')}</tbody></table>` : '<p class="empty">No containers yet. List your first partially filled container so traders can book the spare space.</p>'}</div>
        <div class="card"><h2>Bookings received</h2>${bks.length ? `<div class="table-wrap"><table><thead><tr><th>Trader</th><th>Container</th><th>Cargo</th><th>Space</th><th>Est. price</th><th></th></tr></thead><tbody>
          ${bks.map((b) => `<tr><td>${esc(b.trader_name)}<br><span class="small muted">${esc(b.trader_company || '')}</span><br>${callLink(b.trader_phone)}</td>
            <td>${esc(b.code)}<br><span class="small muted">${esc(b.origin)} → ${esc(b.destination)}</span></td><td>${esc(b.cargo_description)}</td>
            <td>${b.cbm} CBM · ${b.weight_kg} kg</td><td>${inr(b.amount_paise / 100)}</td>
            <td class="row"><button class="secondary" data-chat-trader="${b.trader_user_id}" data-container="${b.container_id}">Message</button><button class="ghost" data-cancel="${b.id}">Cancel</button></td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">No bookings yet.</p>'}</div>
      </div>`;
    document.getElementById('add').onclick = () => containerForm();
    $app.onclick = (e) => {
      const cancel = e.target.closest('[data-cancel]'); if (cancel) cancelBooking(cancel.dataset.cancel);
      const ed = e.target.closest('[data-edit]'); if (ed) containerForm(containers.find((c) => c.id === Number(ed.dataset.edit)));
      const ch = e.target.closest('[data-chat-trader]'); if (ch) startChat({ trader_id: Number(ch.dataset.chatTrader), container_id: Number(ch.dataset.container) });
    };
  }

  function containerForm(c) {
    const v = (k, d = '') => esc(c ? c[k] ?? d : d);
    const modes = (state.provider.modes || '').split(',');
    const m = modal(`
      <h2>${c ? 'Edit container' : 'List spare space'}</h2>
      <form id="cf" class="stack"><div class="fields">
        <label>Container / vehicle ID<input name="code" value="${v('code')}" required placeholder="e.g. MSKU1234567 or TN09AX4521"></label>
        <label>Mode<select name="mode">${modes.map((x) => `<option value="${x}" ${c?.mode === x ? 'selected' : ''}>${x === 'ship' ? 'Sea' : x}</option>`).join('')}</select></label>
        <label>Type<input name="container_type" value="${v('container_type')}" required list="ctypes" placeholder="20ft, 40ft HC, 32ft truck, ULD"></label>
        <datalist id="ctypes"><option>20ft</option><option>40ft</option><option>40ft HC</option><option>Reefer 20ft</option><option>32ft MXL truck</option><option>Rail wagon (BLCA)</option><option>Air ULD (LD3)</option></datalist>
        <label>Origin<input name="origin" value="${v('origin')}" required></label>
        <label>Destination<input name="destination" value="${v('destination')}" required></label>
        <label>Departure<input name="departure_date" type="date" value="${v('departure_date')}" min="${today()}" required></label>
        <label>Arrival (est.)<input name="arrival_date" type="date" value="${v('arrival_date')}"></label>
        <label>Total capacity (CBM)<input name="capacity_cbm" type="number" step="0.1" value="${v('capacity_cbm')}" required></label>
        <label>Total capacity (kg)<input name="capacity_kg" type="number" step="1" value="${v('capacity_kg')}" required></label>
        <label>Already filled (CBM)<input name="provider_used_cbm" type="number" step="0.1" value="${v('provider_used_cbm', 0)}"></label>
        <label>Already filled (kg)<input name="provider_used_kg" type="number" step="1" value="${v('provider_used_kg', 0)}"></label>
        <label>Price per CBM (₹)<input name="price_per_cbm" type="number" step="1" value="${v('price_per_cbm')}" required></label>
        ${c ? `<label>Status<select name="status">${['open', 'closed', 'departed'].map((s) => `<option ${c.status === s ? 'selected' : ''}>${s}</option>`).join('')}</select></label>` : ''}
        <label>Driver / contact name<input name="driver_name" value="${v('driver_name')}" maxlength="120" required></label>
        <label>Driver / contact phone<input name="driver_phone" value="${v('driver_phone')}" inputmode="tel" maxlength="20" required placeholder="10-digit mobile"></label>
        <label class="full">Cargo details<input name="cargo_details" value="${v('cargo_details')}" maxlength="500" placeholder="What is on board and what you can take, e.g. cartons only"></label>
        <label class="full">Notes for traders<input name="notes" value="${v('notes')}" placeholder="Cargo restrictions, cut-off time, CFS location"></label>
      </div>
      <p class="small muted">"Already filled" is space taken by your own or offline cargo. Online bookings are subtracted automatically. Registered traders can see the driver name and phone.</p>
      <p class="error"></p>
      <div class="row"><button type="submit">${c ? 'Save' : 'Publish'}</button><button type="button" class="secondary" data-close>Cancel</button></div></form>`);
    bindForm(m.querySelector('#cf'), async (d) => {
      if (c) await api(`/api/provider/containers/${c.id}`, { method: 'PATCH', body: d });
      else await api('/api/provider/containers', { body: d });
      m.remove(); toast(c ? 'Saved' : 'Published. Traders can see it now.'); render();
    });
  }

  // ---------- admin ----------
  async function admin() {
    const { providers, min_score: min } = await api('/api/admin/providers');
    $app.innerHTML = `
      <div class="stack">
        <h1>Provider approvals</h1>
        <p class="muted">Approve a provider only after a passed inspection and a data quality score of at least ${min}.</p>
        ${providers.length ? providers.map((p) => `
          <div class="card" data-pid="${p.user_id}">
            <div class="row spread"><div><h2 style="margin:0">${esc(p.legal_name)}</h2><div class="small muted">${esc(p.name)} · ${esc(p.email)} · ${esc(p.phone || 'no phone')}</div></div>
              <span class="pill ${esc(p.status)}">${esc(label(p.status))}</span></div>
            ${statusSteps(p.status)}
            <div class="fields" style="display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));margin-top:10px">
              <div class="small"><b>Modes:</b> ${esc(p.modes)}<br><b>GSTIN:</b> ${esc(p.gstin || '—')}<br><b>PAN:</b> ${esc(p.pan || '—')}<br><b>Licence:</b> ${esc(p.licence_no || '—')}<br>
                <b>Address:</b> ${esc([p.address, p.city, p.state, p.pincode].filter(Boolean).join(', ') || '—')}<br><b>Years:</b> ${esc(p.years_in_operation ?? '—')}<br>
                <b>Fleet:</b> ${esc(p.fleet_details || '—')}<br><b>Submitted:</b> ${fmtDate(p.submitted_at)}</div>
              <div><div class="muted small">Data quality</div><div class="score" style="color:${p.quality_score >= min ? 'var(--ok)' : 'var(--danger)'}">${p.quality_score}/100</div>${qualityList(p.quality_report)}</div>
              <div class="stack small">
                ${p.inspection_date ? `<div><b>Inspection:</b> ${fmtDate(p.inspection_date)} by ${esc(p.inspector || '—')}<br>${p.inspection_passed === null ? 'Result pending' : p.inspection_passed ? '<span class="pill approved">passed</span>' : '<span class="pill rejected">failed</span>'} ${esc(p.inspection_notes || '')}</div>` : ''}
                ${p.decision_note ? `<div><b>Decision note:</b> ${esc(p.decision_note)}</div>` : ''}
                ${['submitted', 'inspection_scheduled'].includes(p.status) ? `
                  <form data-act="schedule" class="row"><input type="date" name="inspection_date" min="${today()}" required style="max-width:170px"><input name="inspector" placeholder="Inspector" style="max-width:150px"><button type="submit" class="secondary">${p.inspection_date ? 'Reschedule' : 'Schedule inspection'}</button></form>` : ''}
                ${p.status === 'inspection_scheduled' ? `
                  <form data-act="inspection" class="stack"><textarea name="notes" rows="2" placeholder="Inspection findings" required></textarea>
                  <div class="row"><button type="submit" name="passed" value="true">Record: passed</button><button type="submit" class="danger" name="passed" value="false">Record: failed</button></div></form>` : ''}
                <form data-act="decision" class="stack"><input name="note" placeholder="Note to provider (required to reject or request changes)">
                  <div class="row">
                    ${p.status !== 'approved' ? `<button type="submit" name="decision" value="approve" ${p.inspection_passed === 1 && p.quality_score >= min ? '' : 'disabled title="Needs passed inspection and minimum data quality"'}>Approve</button>` : ''}
                    ${p.status !== 'changes_requested' ? '<button type="submit" class="secondary" name="decision" value="changes">Request changes</button>' : ''}
                    ${p.status !== 'rejected' ? `<button type="submit" class="danger" name="decision" value="reject">${p.status === 'approved' ? 'Suspend' : 'Reject'}</button>` : ''}
                  </div></form>
                <p class="error"></p>
              </div>
            </div>
          </div>`).join('') : '<div class="card empty">No applications yet.</div>'}
      </div>`;
    $app.querySelectorAll('form[data-act]').forEach((f) => {
      f.addEventListener('submit', async (e) => {
        e.preventDefault();
        const card = f.closest('[data-pid]');
        const err = card.querySelector('.error'); err.textContent = '';
        const d = formData(f);
        if (e.submitter?.name) d[e.submitter.name] = e.submitter.value;
        try { await api(`/api/admin/providers/${card.dataset.pid}/${f.dataset.act}`, { body: d }); toast('Saved'); render(); } catch (ex) { err.textContent = ex.message; }
      });
    });
  }

  // ---------- chat ----------
  async function startChat(body) {
    try {
      const { conversation } = await api('/api/conversations', { body });
      go(`#/chat/${conversation.id}`);
    } catch (e) { toast(e.message); }
  }

  async function chat(id) {
    const { conversations } = await api('/api/conversations');
    const active = id ? Number(id) : null;
    state.activeConvo = active;
    const other = (c) => (state.user.role === 'trader' ? (c.provider_company || c.provider_name) : (c.trader_company ? `${c.trader_name} · ${c.trader_company}` : c.trader_name));
    const cur = conversations.find((c) => c.id === active);
    $app.innerHTML = `
      <div class="card chat ${cur ? 'has-active' : ''}">
        <div class="list">${conversations.length ? conversations.map((c) => `
          <a href="#/chat/${c.id}" class="${c.id === active ? 'active' : ''}"><div class="row spread"><b>${esc(other(c))}</b>${c.unread && c.id !== active ? `<span class="badge-dot">${c.unread}</span>` : ''}</div>
          <div class="small muted">${c.container_code ? `Re: ${esc(c.container_code)} · ` : ''}${esc((c.last_body || 'No messages yet').slice(0, 60))}</div></a>`).join('')
          : `<p class="empty small">No conversations yet. ${state.user.role === 'trader' ? 'Use “Message provider” on any container.' : 'Message a trader from your bookings list.'}</p>`}</div>
        <div class="pane">${cur ? `
          <div class="pane-head row spread"><div><a href="#/chat" class="small">← All</a> <b>${esc(other(cur))}</b>${cur.container_code ? `<div class="small muted">About container ${esc(cur.container_code)}</div>` : ''}</div></div>
          <div class="msgs" id="msgs"></div><div class="typing" id="typing"></div>
          <form class="composer" id="composer"><input name="body" placeholder="Type a message" autocomplete="off" required maxlength="2000"><button type="submit">Send</button></form>`
          : '<div class="empty">Pick a conversation</div>'}</div>
      </div>`;
    if (!cur) return;
    const { messages } = await api(`/api/conversations/${cur.id}/messages`);
    const box = document.getElementById('msgs');
    box.innerHTML = messages.map(msgHtml).join('');
    box.scrollTop = box.scrollHeight;
    refreshUnread();
    const form = document.getElementById('composer');
    let lastTyping = 0;
    form.body.addEventListener('input', () => {
      if (Date.now() - lastTyping > 1500) { lastTyping = Date.now(); state.socket?.emit('chat:typing', { conversationId: cur.id }); }
    });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = form.body.value.trim();
      if (!text) return;
      form.body.value = '';
      if (state.socket?.connected) {
        state.socket.emit('chat:send', { conversationId: cur.id, body: text }, (r) => { if (!r.ok) toast(r.error); });
      } else {
        api(`/api/conversations/${cur.id}/messages`, { body: { body: text } }).catch((ex) => toast(ex.message));
      }
    });
    form.body.focus();
  }

  const msgHtml = (m) => `<div class="msg ${m.sender_id === state.user.id ? 'me' : ''}" data-mid="${m.id}">${esc(m.body)}<time>${fmtTime(m.created_at)}</time></div>`;

  function onChatMessage(m) {
    const box = document.getElementById('msgs');
    if (route().name === 'chat' && state.activeConvo === m.conversation_id && box) {
      if (!box.querySelector(`[data-mid="${m.id}"]`)) { box.insertAdjacentHTML('beforeend', msgHtml(m)); box.scrollTop = box.scrollHeight; }
      const prev = document.querySelector('.chat .list a.active .small');
      if (prev) prev.textContent = m.body.slice(0, 60);
      document.getElementById('typing').textContent = '';
      if (m.sender_id !== state.user.id) api(`/api/conversations/${m.conversation_id}/messages`).then(refreshUnread).catch(() => {});
      return;
    }
    if (m.sender_id !== state.user.id) {
      toast('New message');
      refreshUnread();
      if (route().name === 'chat') render();
    }
  }

  // ---------- boot ----------
  window.addEventListener('hashchange', render);
  loadMe().then(render).catch((e) => { $app.innerHTML = `<p class="error">${esc(e.message)}</p>`; });
})();
