document.getElementById('f').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target; const err = document.getElementById('e');
  err.textContent = '';
  try {
    const res = await fetch('/api/account/delete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: form.email.value, password: form.password.value }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error);
    form.outerHTML = '<p><b>Your account and its data have been deleted.</b></p>';
  } catch (x) { err.textContent = x.message; }
});
