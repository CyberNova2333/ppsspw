// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';

const source = stripTypeScriptTypes(await readFile(new URL('../.vitepress/theme/i18n.ts', import.meta.url), 'utf8')).replace(/^export /gm, '');
const key = 'cbnv_user_lang';
function harness(path, saved, language = 'zh-CN', denyStorage = false) {
  const url = new URL(path, 'https://docs.example');
  const values = new Map(saved ? [[key, saved]] : []);
  const replacements = [], listeners = [];
  class Element {
    constructor(link) { this.link = link; }
    closest(selector) { return selector === 'a' ? this.link : null; }
  }
  const storage = {
    getItem(name) { if (denyStorage) throw Error('storage denied'); return values.get(name) ?? null; },
    setItem(name, value) { if (denyStorage) throw Error('storage denied'); values.set(name, value); },
  };
  const context = vm.createContext({
    URL, Element, navigator: { languages: [language], language }, localStorage: storage,
    window: { location: { pathname: url.pathname, search: url.search, hash: url.hash, href: url.href, origin: url.origin, replace(value) { replacements.push(value); } } },
    document: { addEventListener(type, callback) { assert.equal(type, 'click'); listeners.push(callback); } },
  });
  vm.runInContext(source, context);
  return { api: context, values, replacements, listeners, click(href, hreflang = '') {
    const attributes = { href, hreflang };
    const link = { closest() { return {}; }, getAttribute(name) { return attributes[name] ?? ''; }, setAttribute(name, value) { attributes[name] = value; } };
    listeners[0]({ target: new Element(link) });
    return attributes.href;
  } };
}

test('explicit language and deep links keep their URL despite opposite preferences', () => {
  for (const base of ['/', '/ppsspw/']) {
    for (const relative of ['en/', 'en/docs/', 'docs/', 'docs/deployment', 'index.html']) {
      const expected = relative.startsWith('en/') ? 'en' : 'zh';
      for (const saved of [undefined, 'en', 'zh']) {
        const h = harness(base + relative + '?q=legacy#section', saved, expected === 'en' ? 'zh-CN' : 'en-US');
        assert.equal(h.api.checkAndApplyLanguageRedirect(base), false, base + relative);
        assert.deepEqual(h.replacements, []);
        assert.equal(h.values.get(key), expected);
      }
    }
  }
});

test('only the neutral project root follows stored or browser language', () => {
  for (const base of ['/', '/ppsspw/']) {
    for (const [saved, browser, expected] of [[undefined, 'en-US', 'en'], [undefined, 'zh-CN', 'zh'], [undefined, 'fr-FR', 'zh'], ['en', 'zh-CN', 'en'], ['zh', 'en-US', 'zh']]) {
      const h = harness(base + '?q=a%2Bb#section', saved, browser);
      h.api.syncLanguageOnRoute(base, base);
      assert.equal(h.api.checkAndApplyLanguageRedirect(base), expected === 'en');
      assert.deepEqual(h.replacements, expected === 'en' ? [base + 'en/?q=a%2Bb#section'] : []);
      assert.equal(h.values.get(key), expected);
    }
  }
});

test('route synchronization strips the actual base and ignores other projects', () => {
  const h = harness('/ppsspw/en/docs/', 'zh');
  h.api.syncLanguageOnRoute('/ppsspw/en/docs/', '/ppsspw/');
  assert.equal(h.values.get(key), 'en');
  h.api.syncLanguageOnRoute('/other/docs/', '/ppsspw/');
  assert.equal(h.values.get(key), 'en');
  h.api.syncLanguageOnRoute('/ppsspw/docs/', '/ppsspw/');
  assert.equal(h.values.get(key), 'zh');
});

test('language-menu destinations use their pathname within the actual site base', () => {
  const h = harness('/ppsspw/docs/', 'zh');
  h.api.setupLanguageSwitcherListener('/ppsspw/');
  h.api.setupLanguageSwitcherListener('/ppsspw/');
  assert.equal(h.listeners.length, 1);
  h.click('/ppsspw/en/docs/?q=legacy#part');
  assert.equal(h.values.get(key), 'en');
  h.click('https://outside.example/ppsspw/docs/');
  assert.equal(h.values.get(key), 'en');
  h.click('/other/docs/');
  assert.equal(h.values.get(key), 'en');
  h.click('/ppsspw/docs/?next=/en/#/en/');
  assert.equal(h.values.get(key), 'zh');
  h.click('/ppsspw/en/');
  h.click('/ppsspw/');
  assert.equal(h.values.get(key), 'zh');
});

test('language targets preserve project paths, query strings and fragments', () => {
  const h = harness('/ppsspw/docs/deployment?q=a%2Bb#section', 'zh');
  assert.equal(h.api.getTargetRedirectUrl('en', '/ppsspw/docs/deployment', '/ppsspw/'), '/ppsspw/en/docs/deployment?q=a%2Bb#section');
  assert.equal(h.api.getTargetRedirectUrl('zh', '/ppsspw/en/docs/deployment', '/ppsspw/'), '/ppsspw/docs/deployment?q=a%2Bb#section');
  assert.equal(h.api.getTargetRedirectUrl('en', '/other/docs/', '/ppsspw/'), null);
});

test('storage restrictions never change explicit URLs or throw', () => {
  const h = harness('/ppsspw/en/docs/', undefined, 'zh-CN', true);
  assert.equal(h.api.checkAndApplyLanguageRedirect('/ppsspw/'), false);
  assert.doesNotThrow(() => h.api.syncLanguageOnRoute('/ppsspw/en/docs/', '/ppsspw/'));
  assert.deepEqual(h.replacements, []);
});


function routerHarness(before) {
  const commits = [];
  const router = {
    onBeforeRouteChange: before,
    async go(to) {
      if (await this.onBeforeRouteChange?.(to) !== false) commits.push(to);
    },
  };
  return { router, commits };
}

for (const base of ['/', '/ppsspw/']) {
  for (const fromEnglish of [false, true]) {
    test(base + ': language router preserves query and target fragment with one history entry, English=' + fromEnglish, async () => {
      const h = harness(base + (fromEnglish ? 'en/docs/' : 'docs/') + '?q=a%2Bb#source');
      const calls = [];
      let binding;
      const { router, commits } = routerHarness(async function(to) { binding = this; calls.push(to); });
      h.api.setupLanguageRouteQuery(router, base);
      const target = base + (fromEnglish ? 'docs/' : 'en/docs/') + '#target';
      const expected = 'https://docs.example' + target.replace('#target', '?q=a%2Bb#target');
      await router.go(target);
      assert.deepEqual(commits, [expected]);
      assert.deepEqual(calls, [expected]);
      assert.equal(binding, router);
    });
  }
}

test('an existing async route veto also blocks the corrected language navigation', async () => {
  const h = harness('/ppsspw/docs/?q=a%2Bb#source');
  const calls = [];
  const { router, commits } = routerHarness(async to => { calls.push(to); return false; });
  h.api.setupLanguageRouteQuery(router, '/ppsspw/');
  await router.go('/ppsspw/en/docs/#target');
  assert.deepEqual(commits, []);
  assert.deepEqual(calls, ['https://docs.example/ppsspw/en/docs/?q=a%2Bb#target']);
});

test('explicit queries, ordinary routes and external or out-of-base paths pass through unchanged', async () => {
  const h = harness('/ppsspw/docs/?q=a%2Bb#source');
  const calls = [];
  const { router, commits } = routerHarness(to => { calls.push(to); });
  h.api.setupLanguageRouteQuery(router, '/ppsspw/');
  const targets = ['/ppsspw/en/docs/?own=two#target', '/ppsspw/en/', '#other', '/other/en/docs/', 'https://outside.example/ppsspw/en/docs/'];
  for (const to of targets) await router.go(to);
  assert.deepEqual(commits, targets);
  assert.deepEqual(calls, targets);
  const outside = harness('/other/docs/?q=a%2Bb#source');
  const second = routerHarness();
  outside.api.setupLanguageRouteQuery(second.router, '/ppsspw/');
  await second.router.go('/ppsspw/en/docs/');
  assert.deepEqual(second.commits, ['/ppsspw/en/docs/']);
});

test('a rejected original route hook remains rejected without adding history', async () => {
  const h = harness('/ppsspw/docs/?q=a%2Bb#source');
  const failure = new Error('existing route guard rejected');
  const { router, commits } = routerHarness(async () => { throw failure; });
  h.api.setupLanguageRouteQuery(router, '/ppsspw/');
  await assert.rejects(router.go('/ppsspw/en/docs/#target'), failure);
  assert.deepEqual(commits, []);
});
