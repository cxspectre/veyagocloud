/* Tests for the navigation logic in app.js: which link is marked as the
   current page. The old check compared the last path segment with hrefs like
   "/services/", which never matched under clean URLs, so the highlight had
   silently been dead since the site dropped .html. */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM, VirtualConsole } = require('jsdom');

const SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'app.js'), 'utf8');
const chrome = require('../../tools/lib/chrome');

/* The real header of a shared page: both sides' menus, the Company dropdown,
   the drawer. */
const REAL = chrome.header({ side: null }) + '<main id="main"></main>';

/* A header with two dropdowns, for the one behaviour the real header (one
   dropdown since the Private | Business switch) cannot show. */
const TWO_DROPDOWNS = '<header class="nav" id="site-nav"><div class="wrap"><a class="brand" href="/">Veyago</a>' +
  '<nav class="nav-links"><a href="/apps/">Apps</a>' +
  '<div class="nav-item" id="business-nav"><button class="nav-drop-btn">Business</button>' +
  '<div class="nav-dropdown"><a href="/business/">All offers</a><a href="/websites/">Websites</a><a href="/cockpit/">Veyago Cockpit</a><a href="/services/">Product work</a></div></div>' +
  '<div class="nav-item" id="company-nav"><button class="nav-drop-btn">Company</button>' +
  '<div class="nav-dropdown"><a href="/company/">About</a><a href="/team/">Team</a></div></div></nav>' +
  '<div class="nav-right"><a class="nav-cta" href="mailto:x@y.z">Contact</a><button class="nav-toggle" id="nav-toggle"></button></div></div></header>' +
  '<div class="nav-scrim" id="nav-scrim"></div><aside class="nav-drawer" id="nav-drawer"><nav class="nav-drawer-links">' +
  '<a href="/apps/">Apps</a><a href="/services/">Services</a><a href="/websites/">Websites</a><a class="nm-sub" href="/team/">Team</a></nav></aside>' +
  '<main id="main"></main>';

function boot(pathname, body) {
  const dom = new JSDOM('<!doctype html><html lang="en" data-side="private"><head><title>T</title></head><body>' + (body || REAL) + '</body></html>',
    { url: 'https://www.veyago.cloud' + pathname, runScripts: 'outside-only', virtualConsole: new VirtualConsole() });
  const { window } = dom;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, addListener() {} });
  window.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  vm.runInContext(SRC, dom.getInternalVMContext());
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  return window.document;
}

const current = (doc) => [...doc.querySelectorAll('[aria-current="page"]')].map((a) => a.getAttribute('href'));

test('a clean URL marks its link in the row and in the drawer', () => {
  const doc = boot('/services/');
  assert.deepEqual(current(doc), ['/services/', '/services/']);
  assert.ok(doc.querySelector('.nav-links a[href="/services/"]').classList.contains('active'));
});

test('the same page without its trailing slash is still that page', () => {
  assert.deepEqual(current(boot('/services')), ['/services/', '/services/']);
});

test('a Dutch or German twin highlights the page it is a twin of', () => {
  assert.deepEqual(current(boot('/nl/websites/')), ['/websites/', '/websites/']);
  assert.deepEqual(current(boot('/de/websites/')), ['/websites/', '/websites/']);
});

test('a dropdown page lights its own link and the Company button', () => {
  const doc = boot('/team/');
  assert.deepEqual(current(doc), ['/team/', '/team/']);
  assert.ok(doc.querySelector('#company-nav .nav-drop-btn').classList.contains('active'));
});

test('a business offer lights its row link and its drawer link, and not Company', () => {
  const doc = boot('/cockpit/');
  assert.deepEqual(current(doc), ['/cockpit/', '/cockpit/']);
  assert.ok(!doc.querySelector('#company-nav .nav-drop-btn').classList.contains('active'));
});

test('the side switch is never marked as the current page', () => {
  const doc = boot('/business/');
  assert.equal(doc.querySelector('.side-opt[aria-current="page"]'), null);
});

const isOpen = (doc, id) => doc.getElementById(id).classList.contains('open');
const click = (doc, el) => el.dispatchEvent(new doc.defaultView.MouseEvent('click', { bubbles: true }));

test('each dropdown opens on click, and opening one closes the other', () => {
  const doc = boot('/', TWO_DROPDOWNS);
  click(doc, doc.querySelector('#business-nav .nav-drop-btn'));
  assert.ok(isOpen(doc, 'business-nav'));
  assert.equal(doc.querySelector('#business-nav .nav-drop-btn').getAttribute('aria-expanded'), 'true');
  click(doc, doc.querySelector('#company-nav .nav-drop-btn'));
  assert.ok(isOpen(doc, 'company-nav'));
  assert.ok(!isOpen(doc, 'business-nav'));
  assert.equal(doc.querySelector('#business-nav .nav-drop-btn').getAttribute('aria-expanded'), 'false');
});

test('a click elsewhere or Escape closes an open dropdown', () => {
  const doc = boot('/');
  click(doc, doc.querySelector('#company-nav .nav-drop-btn'));
  assert.ok(isOpen(doc, 'company-nav'));
  click(doc, doc.getElementById('main'));
  assert.ok(!isOpen(doc, 'company-nav'));
  click(doc, doc.querySelector('#company-nav .nav-drop-btn'));
  doc.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.ok(!isOpen(doc, 'company-nav'));
});

test('Company and Language share one open state and dismiss when focus leaves', () => {
  const doc = boot('/');
  const company = doc.querySelector('#company-nav button');
  const language = doc.querySelector('.lang-btn');
  company.click();
  language.click();
  assert.ok(!isOpen(doc, 'company-nav'));
  assert.equal(company.getAttribute('aria-expanded'), 'false');
  assert.ok(isOpen(doc, 'lang-switch'));
  company.click();
  assert.ok(!isOpen(doc, 'lang-switch'));
  assert.equal(language.getAttribute('aria-expanded'), 'false');
  doc.querySelector('.nav-dropdown a').focus();
  assert.ok(isOpen(doc, 'company-nav'));
  doc.querySelector('.nav-login').focus();
  assert.ok(!isOpen(doc, 'company-nav'));
});

test('Escape from a dropdown returns focus to its button and takes the panel out of the tab order', () => {
  const doc = boot('/');
  for (const btn of doc.querySelectorAll('.nav-drop-btn, .lang-btn')) {
    const panel = doc.getElementById(btn.getAttribute('aria-controls'));
    assert.ok(panel.hasAttribute('inert'));
    btn.click();
    assert.ok(!panel.hasAttribute('inert'));
    const option = panel.querySelector('a, button');
    option.focus();
    option.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(doc.activeElement, btn);
    assert.equal(btn.getAttribute('aria-expanded'), 'false');
    assert.ok(panel.hasAttribute('inert'));
  }
});

test('hover previews Company, a click pins the preview, and a second click dismisses it', () => {
  const doc = boot('/');
  const item = doc.getElementById('company-nav');
  const btn = item.querySelector('button');
  doc.defaultView.matchMedia = (query) => ({ matches: query === '(hover: hover)' });
  item.dispatchEvent(new doc.defaultView.MouseEvent('mouseenter'));
  assert.equal(btn.getAttribute('aria-expanded'), 'true');
  item.dispatchEvent(new doc.defaultView.MouseEvent('mouseleave'));
  assert.equal(btn.getAttribute('aria-expanded'), 'false');
  item.dispatchEvent(new doc.defaultView.MouseEvent('mouseenter'));
  btn.click();
  item.dispatchEvent(new doc.defaultView.MouseEvent('mouseleave'));
  assert.equal(btn.getAttribute('aria-expanded'), 'true');
  btn.click();
  assert.equal(btn.getAttribute('aria-expanded'), 'false');
});

test('the home page and unknown pages mark nothing', () => {
  assert.deepEqual(current(boot('/')), []);
  assert.deepEqual(current(boot('/journal/some-article/')), []);
});
