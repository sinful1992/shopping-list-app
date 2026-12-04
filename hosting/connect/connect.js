// Consent page: the authorization_endpoint of the hosted Claude connector (task 220, DESIGN §4.1).
// 1. Validate the authorize request with connector-auth /start, bound to a nonce that lives only in this tab.
// 2. Sign the user in with the app's own Firebase Auth (email/password or Google; this tab only).
// 3. Allow / Cancel → /decision with the ID token; navigate only to the redirect it returns, and only when that
//    matches this request's redirect_uri. Settings come from this origin: Hosting's /__/firebase/init.json and our
//    own AS metadata, so the same files work on the live site and on the staging channel.
import * as core from './core.js';

const FIREBASE = 'https://www.gstatic.com/firebasejs/10.12.2';
const $ = id => document.getElementById(id);
const show = (id, on = true) => { $(id).hidden = !on; };

const st = { params: null, nonce: '', rid: '', requested: [], authUrl: '', auth: null, A: null, busy: false };

function fail(text) {
  for (const id of ['loading', 'request', 'signin', 'consent', 'done']) show(id, false);
  $('error-text').textContent = text;
  show('error');
}

async function getJson(url) {
  const r = await fetch(url, { credentials: 'omit', cache: 'no-store' });
  if (!r.ok) throw new Error(`${url} ${r.status}`);
  return r.json();
}

async function post(path, body, idToken) {
  const headers = { 'Content-Type': 'application/json' };
  if (idToken) headers.Authorization = `Bearer ${idToken}`;
  const r = await fetch(`${st.authUrl}/${path}`, { method: 'POST', headers, body: JSON.stringify(body), credentials: 'omit', cache: 'no-store' });
  let json = null;
  try { json = await r.json(); } catch { json = null; }
  return { ok: r.ok, status: r.status, json };
}

function renderRequest(s) {
  $('client-name').textContent = s.client_name;
  $('redirect-host').textContent = s.redirect_host;
  show('loopback-warning', !!s.loopback || core.isLoopbackHost(s.redirect_host));
  show('redirect-line', !s.loopback);
  const box = $('scopes');
  box.replaceChildren();
  for (const b of core.scopeBoxes(st.requested)) {
    const row = document.createElement('div');
    row.className = 'scope';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.id = `scope-${b.scope.replace(':', '-')}`;
    input.value = b.scope;
    input.checked = b.checked;
    const label = document.createElement('label');
    label.htmlFor = input.id;
    label.textContent = b.label;
    row.append(input, label);
    box.append(row);
  }
  show('request');
}

function signinError(text) {
  $('signin-error').textContent = text;
  show('signin-error', !!text);
}

function friendlyAuthError(e) {
  const code = (e && e.code) || '';
  if (code.includes('popup-closed') || code.includes('cancelled-popup')) return '';
  if (code.includes('invalid-credential') || code.includes('wrong-password') || code.includes('user-not-found') || code.includes('invalid-email')) {
    return 'That email and password do not match an account.';
  }
  if (code.includes('too-many-requests')) return 'Too many tries. Wait a few minutes and try again.';
  if (code.includes('network')) return 'No connection. Check your internet and try again.';
  return 'Sign-in did not work. Try again.';
}

function setBusy(on) {
  st.busy = on;
  for (const id of ['allow-button', 'deny-button', 'signin-button', 'google-button', 'signout-button']) $(id).disabled = on;
}

function onUser(user) {
  if (user) {
    $('user-email').textContent = user.email || 'your account';
    show('signin', false);
    show('consent');
  } else {
    show('consent', false);
    show('signin');
  }
}

async function decide(approve) {
  if (st.busy) return;
  const user = st.auth.currentUser;
  if (!user) { onUser(null); return; }
  const ticked = [...document.querySelectorAll('#scopes input:checked')].map(i => i.value);
  if (approve && ticked.length === 0) {
    $('consent-error').textContent = 'Tick at least one permission, or press Cancel.';
    show('consent-error');
    return;
  }
  show('consent-error', false);
  setBusy(true);
  try {
    const idToken = await user.getIdToken();
    const r = await post('decision', {
      rid: st.rid, nonce: st.nonce, approve, scopes: approve ? core.decisionScopes(st.requested, ticked) : [],
    }, idToken);
    if (r.status === 401) {
      await st.A.signOut(st.auth);
      signinError(r.json && r.json.error === 'login_required'
        ? 'For your safety, please sign in again (your last sign-in was more than 10 minutes ago).'
        : 'Please sign in again.');
      return;
    }
    if (!r.ok || !r.json || typeof r.json.redirect !== 'string') { fail(core.errorText(r.status, r.json)); return; }
    const target = core.safeRedirect(r.json.redirect, st.params.redirect_uri);
    if (!target) { fail('The answer from the server did not match this request. Start again from Claude.'); return; }
    for (const id of ['request', 'consent']) show(id, false);
    show('done');
    window.location.assign(target);
  } catch {
    fail('No connection to the server. Check your internet and start again from Claude.');
  } finally {
    setBusy(false);
  }
}

async function main() {
  const q = core.parseAuthorizeQuery(window.location.search);
  if (q.error) { fail(q.error); return; }
  st.params = q.params;

  let meta, fbConfig;
  try {
    [meta, fbConfig] = await Promise.all([getJson('/.well-known/oauth-authorization-server'), getJson('/__/firebase/init.json')]);
  } catch { fail('This page could not load its settings. Try again in a minute.'); return; }
  st.authUrl = core.authUrlFrom(meta);
  if (!st.authUrl) { fail('This page is not set up correctly.'); return; }

  st.nonce = core.newNonce();
  let s;
  try {
    s = await post('start', core.startBody(st.params, await core.sha256b64url(st.nonce)));
  } catch { fail('No connection to the server. Check your internet and try again.'); return; }
  if (!s.ok || !s.json || typeof s.json.rid !== 'string') { fail(core.errorText(s.status, s.json)); return; }
  st.rid = s.json.rid;
  st.requested = Array.isArray(s.json.scopes) ? s.json.scopes : [];
  show('loading', false);
  renderRequest(s.json);

  try {
    const [{ initializeApp }, A] = await Promise.all([import(`${FIREBASE}/firebase-app.js`), import(`${FIREBASE}/firebase-auth.js`)]);
    st.A = A;
    const app = initializeApp(fbConfig);
    // This tab only: closing it signs out, so the consent sign-in never lingers in the browser.
    st.auth = A.initializeAuth(app, { persistence: A.browserSessionPersistence, popupRedirectResolver: A.browserPopupRedirectResolver });
  } catch { fail('Sign-in could not load. Check your internet and try again.'); return; }
  st.A.onAuthStateChanged(st.auth, onUser);

  $('signin-form').addEventListener('submit', async ev => {
    ev.preventDefault();
    if (st.busy) return;
    signinError('');
    setBusy(true);
    try { await st.A.signInWithEmailAndPassword(st.auth, $('email').value.trim(), $('password').value); $('password').value = ''; }
    catch (e) { signinError(friendlyAuthError(e)); }
    finally { setBusy(false); }
  });
  $('google-button').addEventListener('click', async () => {
    if (st.busy) return;
    signinError('');
    setBusy(true);
    try { await st.A.signInWithPopup(st.auth, new st.A.GoogleAuthProvider()); }
    catch (e) { signinError(friendlyAuthError(e)); }
    finally { setBusy(false); }
  });
  $('signout-button').addEventListener('click', () => { st.A.signOut(st.auth); });
  $('allow-button').addEventListener('click', () => decide(true));
  $('deny-button').addEventListener('click', () => decide(false));
}

main();
