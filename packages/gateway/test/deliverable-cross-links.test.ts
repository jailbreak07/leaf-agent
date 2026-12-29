import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import {
  closeBrowserWithTimeout,
  isLocalChromiumAvailable,
  launchLocalChromium,
  resolveConsoleDistDir,
} from '../../../scripts/lib/playwright-resolver.ts';
import { deliverableView } from '../src/routes/deliverable-view.ts';
import { startGatewayStack } from './helpers/stack.ts';

describe('Gateway../ cross-deliverable resolution, standalone workbench back-link, and Chromium E2E', () => {
  it('redirects authenticated ../ and ../../ relative deliverable URLs to canonical /1/{raw|page} while preserving 401/403 capability security', async (t) => {
    const passphrase = 'i5410-test-passphrase';
    const gw = await startGatewayStack({
      createWorkDir: true,
      gatewayOptions: { requireAuth: true, authPassphrase: passphrase },
    });
    t.after(gw.cleanup);

    const i1Dir = path.join(gw.workDir, 'deliverables', 'I1');
    const i1SubDir = path.join(i1Dir, 'sub');
    const i3Dir = path.join(gw.workDir, 'deliverables', 'I3');
    fs.mkdirSync(i1SubDir, { recursive: true });
    fs.mkdirSync(i3Dir, { recursive: true });

    const reportPath = 'deliverables/I1/report2.html';
    const nestedReportPath = 'deliverables/I1/sub/deep.html';
    const notesPath = 'deliverables/I3/notes.md';
    const summaryHtmlPath = 'deliverables/I3/summary.html';
    const overviewPath = 'deliverables/overview.md';

    fs.writeFileSync(path.join(gw.workDir, reportPath), '<!doctype html><h1>I1 Report</h1>', 'utf8');
    fs.writeFileSync(path.join(gw.workDir, nestedReportPath), '<!doctype html><h1>Nested Report</h1>', 'utf8');
    fs.writeFileSync(path.join(gw.workDir, notesPath), '# I3 Notes\nCross-issue markdown content.\n', 'utf8');
    fs.writeFileSync(path.join(gw.workDir, summaryHtmlPath), '<!doctype html><h1>I3 Summary HTML</h1>', 'utf8');
    fs.writeFileSync(path.join(gw.workDir, overviewPath), '# Overview\nTop-level deliverable.\n', 'utf8');
    fs.writeFileSync(path.join(i3Dir, '.env'), 'SECRET_KEY=do_not_leak\n', 'utf8');

    const authHeaders = { Authorization: `Bearer ${passphrase}` };
    const encReport = encodeURIComponent(reportPath);
    const encNested = encodeURIComponent(nestedReportPath);

    // 1. Unauthenticated stripped-cap ../ request MUST fail with 401
    const unauthRes = await fetch(`${gw.baseUrl}/api/deliverables/${encReport}/1/page/I3/notes.md`, {
      redirect: 'manual',
    });
    assert.equal(unauthRes.status, 401);

    // 2. Foreign Origin stripped-cap ../ request MUST fail with 403
    const foreignRes = await fetch(`${gw.baseUrl}/api/deliverables/${encReport}/1/page/I3/notes.md`, {
      headers: { ...authHeaders, Origin: 'https://evil.example' },
      redirect: 'manual',
    });
    assert.equal(foreignRes.status, 403);

    // 3. Forged / expired capability tokens MUST still return 403 Invalid deliverable capability
    for (const forgedCap of [
      '00000000000000000000000000000000',
      `v2.zzzzzz.l.${'0'.repeat(32)}`,
      'cap_forged_token',
    ]) {
      const forgedRes = await fetch(`${gw.baseUrl}/api/deliverables/${encReport}/1/page/${forgedCap}/notes.md`, {
        headers: authHeaders,
        redirect: 'manual',
      });
      assert.equal(forgedRes.status, 403, `expected 403 for forged cap ${forgedCap}`);
    }

    // 4. Secret sibling (../I3/.env) and nonexistent sibling (../I3/missing.md) MUST return 403
    for (const blocked of ['I3/.env', 'I3/missing.md']) {
      const res = await fetch(`${gw.baseUrl}/api/deliverables/${encReport}/1/page/${blocked}`, {
        headers: authHeaders,
        redirect: 'manual',
      });
      assert.equal(res.status, 403, `expected 403 for ${blocked}`);
    }

    // 5. Valid ../I3/notes.md redirects 302 -> /api/deliverables/deliverables%2FI3%2Fnotes.md/1/raw -> 200 OK
    const redirMd = await fetch(`${gw.baseUrl}/api/deliverables/${encReport}/1/page/I3/notes.md`, {
      headers: authHeaders,
      redirect: 'manual',
    });
    assert.equal(redirMd.status, 302);
    assert.equal(redirMd.headers.get('location'), `/api/deliverables/${encodeURIComponent(notesPath)}/1/raw`);
    const followedMd = await fetch(new URL(redirMd.headers.get('location')!, gw.baseUrl), { headers: authHeaders });
    assert.equal(followedMd.status, 200);
    assert.match(await followedMd.text(), /Cross-issue markdown content/);

    // 6. Valid ../I3/summary.html redirects 302 -> /api/deliverables/deliverables%2FI3%2Fsummary.html/1/page -> 200 OK with fresh <base>
    const redirHtml = await fetch(`${gw.baseUrl}/api/deliverables/${encReport}/1/page/I3/summary.html?standalone=1`, {
      headers: authHeaders,
      redirect: 'manual',
    });
    assert.equal(redirHtml.status, 302);
    assert.equal(
      redirHtml.headers.get('location'),
      `/api/deliverables/${encodeURIComponent(summaryHtmlPath)}/1/page?standalone=1`,
    );

    // 7. Single-segment ../overview.md (/page/overview.md) and 2-level ../../I3/notes.md (/1/I3/notes.md) redirect cleanly
    const redirSingle = await fetch(`${gw.baseUrl}/api/deliverables/${encReport}/1/page/overview.md`, {
      headers: authHeaders,
      redirect: 'manual',
    });
    assert.equal(redirSingle.status, 302);
    assert.equal(redirSingle.headers.get('location'), `/api/deliverables/${encodeURIComponent(overviewPath)}/1/raw`);

    const redirUp2 = await fetch(`${gw.baseUrl}/api/deliverables/${encNested}/1/I3/notes.md`, {
      headers: authHeaders,
      redirect: 'manual',
    });
    assert.equal(redirUp2.status, 302);
    assert.equal(redirUp2.headers.get('location'), `/api/deliverables/${encodeURIComponent(notesPath)}/1/raw`);
  });

  it('keeps the hidden relay under the mounted workbench and omits it from unbound pages', () => {
    const scope = { dbEpoch: 'ep1', backup: false };
    const html = deliverableView({ issue: { id: 'I1' } }, scope).buffer.toString();
    assert.match(html, /<a id="workbenchRelay" href="\/issue\/I1" hidden>/);
    const relay = { hidden: true, href: '' }, back = { href: '' };
    const location = new URL('https://gateway.test/team/api/deliverables/report.html/1/page?standalone=1&issueId=I1');
    const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)![1]!;
    vm.runInNewContext(script, {
      window: {}, location, URL, crypto, navigator: {},
      document: { querySelector: (tag: string) => tag === '#workbenchRelay' ? relay : tag === '#workbenchReturn' ? back : {} },
    });
    assert.equal(relay.hidden, true);
    assert.equal(relay.href, 'https://gateway.test/team/issue/I1');
    assert.equal(back.href, relay.href);
    assert.doesNotMatch(deliverableView({ issue: null }, scope).buffer.toString(), /<a id="workbench(?:Relay|Return)"/);
  });

  it('Headless Chromium E2E (1440x900): verifies all deliverable link flows in Console workbench and ?standalone=1', async (t) => {
    const chromium = isLocalChromiumAvailable();
    if (!chromium.available) return t.skip('[CAPABILITY_SKIP] ' + chromium.reason);
    const consoleDistDir = resolveConsoleDistDir(undefined, undefined, {});

    const gw = await startGatewayStack({
      createWorkDir: true,
      gatewayOptions: consoleDistDir ? { consoleDistDir } : {},
      seed(db, { workDir }) {
        const i1Dir = path.join(workDir, 'deliverables', 'I1');
        const i3Dir = path.join(workDir, 'deliverables', 'I3');
        fs.mkdirSync(i1Dir, { recursive: true });
        fs.mkdirSync(i3Dir, { recursive: true });

        const report2 = path.join(i1Dir, 'report2.html');
        const sibling = path.join(i1Dir, 'sibling.html');
        const notes = path.join(i3Dir, 'notes.md');
        fs.writeFileSync(
          report2,
          [
            '<!doctype html><html><head><title>Report 2</title></head><body>',
            '<h1>I1 Overview Report</h1>',
            '<button data-leaf-choice="plan">Plan A</button>',
            '<button id="btn-raw" type="button" onclick="window.leafBridge.openLink(\'/api/deliverables/deliverables%2FI3%2Fnotes.md/1/raw\')">Open Raw MD</button>',
            '<button id="btn-page" type="button" onclick="window.leafBridge.openLink(\'/api/deliverables/deliverables%2FI3%2Fnotes.md/1/page\')">Open Page MD</button>',
            '<a id="link-sibling" href="sibling.html">Sibling HTML</a>',
            '<a id="link-cross" href="../I3/notes.md">Cross-Issue Notes</a>',
            '<a id="link-ext" href="https://outside.invalid/reference" target="_blank" onclick="event.stopPropagation()"><span>External Reference</span></a>',
            '</body></html>',
          ].join('\n'),
          'utf8',
        );
        fs.writeFileSync(
          sibling,
          '<!doctype html><html><head><title>Sibling Doc</title></head><body><h1>Sibling Deliverable Loaded</h1></body></html>',
          'utf8',
        );
        fs.writeFileSync(notes, '# Cross-Issue Markdown Notes\n\nRendered inside Console viewer.\n', 'utf8');

        const now = Date.now();
        db.raw
          .prepare("INSERT INTO actors (id,name,kind,status,updated_at) VALUES ('agent1','Master','root','idle',?)")
          .run(now);
        db.raw
          .prepare(
            `INSERT INTO issues (id,num,title,body,status,assignee_id,created_at,updated_at,owner_exposed_at)
             VALUES ('I1',1,'Cross Deliverable Links',?,'doing','agent1',?,?,?)`,
          )
          .run('![[deliverables/I1/report2.html]]', now, now, now);
        db.raw
          .prepare(
            `INSERT INTO deliverables (source_kind,source_id,file_n,file_path,file_name,file_format,file_role,
              message_id,from_actor,at,from_feed,title,human_exposed_at,removed_from_source)
             VALUES ('issue','I1',0,?,'report2.html','html','embed','body:I1','agent1',?,0,'Report 2',?,0)`,
          )
          .run('deliverables/I1/report2.html', now, now);
      },
    });
    t.after(gw.cleanup);

    const { browser } = await launchLocalChromium({ headless: true });
    t.after(() => closeBrowserWithTimeout(browser));
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.route('https://outside.invalid/**', (route: any) =>
      route.fulfill({ status: 200, contentType: 'text/plain', body: 'external reference ok' }),
    );

    // Part A: Standalone ?standalone=1 back-link & ../ cross-issue link verification
    const standaloneUrl = `${gw.baseUrl}/api/deliverables/${encodeURIComponent('deliverables/I1/report2.html')}/1/page?standalone=1&issueId=I1`;
    const standalonePage = await context.newPage();
    standalonePage.setDefaultTimeout(10_000);
    await standalonePage.goto(standaloneUrl);
    const backLink = standalonePage.locator('#workbenchRelay');
    const standaloneFrame = standalonePage.frameLocator('iframe');
    await standaloneFrame.locator('html[data-leaf-embedded="1"] h1').waitFor({ state: 'visible' });
    assert.equal(await backLink.isVisible(), false);
    await standaloneFrame.locator('[data-leaf-choice]').click();
    await backLink.waitFor({ state: 'visible' });
    assert.equal(await backLink.getAttribute('href'), '/issue/I1');

    const [crossPopup] = await Promise.all([
      context.waitForEvent('page', { timeout: 5_000 }),
      standaloneFrame.locator('#link-cross').click(),
    ]);
    await crossPopup.waitForLoadState();
    assert.equal(crossPopup.url(), `${gw.baseUrl}/api/deliverables/deliverables%2FI3%2Fnotes.md/1/raw`);
    assert.match(await crossPopup.locator('body').innerText(), /Cross-Issue Markdown Notes/);
    await crossPopup.close();
    if (consoleDistDir) {
      await standalonePage.evaluate(() => localStorage.setItem('leaf.onboarding.dismissed.user', '1'));
      await backLink.click();
      await standalonePage.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[data-chat-pane] textarea')?.value === 'Plan A');
      assert.equal(standalonePage.url(), gw.baseUrl + '/issue/I1');
    }
    await standalonePage.close();

    // Part B: Full Console Workbench verification (when built dist is available)
    if (consoleDistDir) {
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      await page.addInitScript(() => {
        if (window === window.top) localStorage.setItem('leaf.onboarding.dismissed.user', '1');
      });
      await page.goto(`${gw.baseUrl}/issue/I1`);
      await page.locator('[data-ref-action="open-pane"]').first().click();
      // Inactive report tabs keep their hidden frames mounted.
      const anyFrame = page.frameLocator('[data-artifact-html] iframe:visible:not([inert])');
      await anyFrame.locator('html[data-leaf-embedded="1"] h1').waitFor({ state: 'visible' });
      const frame = page.frameLocator('[data-artifact-html] iframe[title="report2.html"]:visible:not([inert])');

      const initialPages = context.pages().length;

      // 1) Click openLink('.../notes.md/1/raw') -> opens rendered Markdown tab in Console, zero new browser windows!
      await frame.locator('#btn-raw').click();
      await page.locator('[data-artifact-markdown]').filter({ hasText: 'Cross-Issue Markdown Notes' }).waitFor({ state: 'visible' });
      assert.equal(context.pages().length, initialPages);

      // Switch back to report2.html tab
      await page.locator('[role="tab"]', { hasText: /Report 2|report2\.html/ }).click();
      await frame.locator('html[data-leaf-embedded="1"] h1').waitFor({ state: 'visible' });

      // 2) Click ../I3/notes.md -> opens/focuses rendered Markdown tab in Console, zero 403 or new browser windows!
      await frame.locator('#link-cross').click();
      await page.locator('[data-artifact-markdown]').filter({ hasText: 'Cross-Issue Markdown Notes' }).waitFor({ state: 'visible' });
      assert.equal(context.pages().length, initialPages);

      // Switch back to report2.html tab
      await page.locator('[role="tab"]', { hasText: /Report 2|report2\.html/ }).click();
      await frame.locator('html[data-leaf-embedded="1"] h1').waitFor({ state: 'visible' });

      // 2) Click openLink('.../notes.md/1/page') -> switches to Markdown tab in Console (NO 415 popup!)
      await frame.locator('#btn-page').click();
      await page.locator('[data-artifact-markdown]').filter({ hasText: 'Cross-Issue Markdown Notes' }).waitFor({ state: 'visible' });
      assert.equal(context.pages().length, initialPages);

      // Switch back to report2.html tab
      await page.locator('[role="tab"]', { hasText: /Report 2|report2\.html/ }).click();
      await frame.locator('html[data-leaf-embedded="1"] h1').waitFor({ state: 'visible' });

      // 3) Click <a href="sibling.html"> -> opens sibling HTML deliverable tab in Console with live bridge
      await frame.locator('#link-sibling').click();
      const siblingFrame = page.frameLocator('[data-artifact-html] iframe[title="sibling.html"]:visible:not([inert])');
      await siblingFrame.locator('html[data-leaf-embedded="1"] h1', { hasText: 'Sibling Deliverable Loaded' }).waitFor({ state: 'visible' });
      assert.equal(context.pages().length, initialPages);

      // Switch back to report2.html tab and click external https:// link -> opens new browser tab
      await page.locator('[role="tab"]', { hasText: /Report 2|report2\.html/ }).click();
      await frame.locator('html[data-leaf-embedded="1"] #link-ext').waitFor({ state: 'visible' });
      const [extTab] = await Promise.all([
        context.waitForEvent('page', { timeout: 5_000 }),
        frame.locator('#link-ext span').click(),
      ]);
      await extTab.waitForLoadState();
      assert.equal(extTab.url(), 'https://outside.invalid/reference');
      assert.equal(await extTab.evaluate(() => window.opener), null);
      await extTab.close();
      await page.close();
    }
  });
});
