import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { chromium, firefox } from 'playwright'
import { buildManagedLinkFixture, issuer, mountManagedLink, origin } from '../support/managedAutheliaLinkFixture.mjs'

let bundle
before(async () => { bundle = await buildManagedLinkFixture() })

async function reviewPlan(ui, handling = 'tpa') {
  const { state, choice, review, plan } = ui
  assert.equal(await choice.inputValue(), '')
  const before = state.reads.length
  await choice.selectOption(handling)
  await review.click()
  await plan.waitFor()
  const summary = await plan.innerText()
  assert.ok(summary.includes(issuer))
  assert.ok(summary.includes(origin))
  assert.ok(state.reads.slice(before).includes('status'))
  if (handling === 'tpa') assert.ok(state.reads.slice(before).includes('tpa-domains'))
  assert.deepEqual(state.writes, [])
}

const failure = { status: 502, json: { detail: 'Synthetic upstream failure' } }
const expired = { status: 401, json: { detail: 'Expired session' } }
const linked = ui => ui.feedback.filter({ hasText: 'DUMB sign-in is linked.' }).waitFor()

for (const engine of [chromium, firefox]) describe(engine.name() + ' managed Authelia', () => {
  let browser
  before(async () => { browser = await engine.launch() })
  after(async () => browser?.close())
  const mount = (t, screen, options) => mountManagedLink(t, browser, bundle, screen, options)

  for (const screen of ['settings', 'wizard']) {
    test(screen + ': review and cancel are read-only; double submit links once in route order', { timeout: 60_000 }, async t => {
      const ui = await mount(t, screen)
      await reviewPlan(ui)
      await ui.button('Cancel review').click()
      await ui.plan.waitFor({ state: 'hidden' })
      assert.deepEqual(ui.state.writes, [])
      await ui.review.click()
      await ui.confirm.waitFor()
      await ui.confirm.evaluate(button => { button.click(); button.click() })
      await linked(ui)
      const expected = screen === 'settings' ? ['authelia', 'link-dumb'] : ['authelia', 'dumb', 'link-dumb']
      assert.deepEqual(ui.state.writes, expected)
    })

    test(screen + ': an explicitly disabled TPA permits a confirmed manual link only', { timeout: 60_000 }, async t => {
      const ui = await mount(t, screen, { enabled: false })
      await reviewPlan(ui, 'manual')
      await ui.confirm.click()
      await linked(ui)
      assert.deepEqual(ui.state.writes, ['link-dumb'])
      assert.ok(!ui.state.reads.includes('tpa-domains'))
    })

    test(screen + ': an unknown TPA flag invalidates a manual plan before any write', { timeout: 60_000 }, async t => {
      const ui = await mount(t, screen, { enabled: false })
      await reviewPlan(ui, 'manual')
      delete ui.state.status.tpa.enabled
      await ui.confirm.click()
      await ui.feedback.waitFor()
      assert.equal(await ui.confirm.isVisible(), false)
      assert.deepEqual(ui.state.writes, [])
    })

    test(screen + ': failed TPA discovery offers a deliberate manual choice, never an automatic fallback', { timeout: 60_000 }, async t => {
      const ui = await mount(t, screen)
      ui.state.intercept = key => key === 'GET tpa-domains' ? failure : null
      await ui.choice.selectOption('tpa')
      await ui.review.click()
      await ui.feedback.waitFor()
      assert.equal(await ui.plan.isVisible(), false)
      assert.deepEqual(ui.state.writes, [])
      assert.equal(await ui.choice.isEnabled(), true)
      const prior = ui.state.reads.length
      await ui.choice.selectOption('manual')
      await ui.review.click()
      await ui.plan.getByText(/Manual routing/).waitFor()
      assert.deepEqual(ui.state.writes, [])
      await ui.confirm.click()
      await linked(ui)
      assert.ok(!ui.state.reads.slice(prior).includes('tpa-domains'))
      assert.deepEqual(ui.state.writes, ['link-dumb'])
    })

    test(screen + ': SSO only cannot create a route before the lockout acknowledgement', { timeout: 60_000 }, async t => {
      const ui = await mount(t, screen)
      await ui.page.getByLabel(screen === 'settings' ? /^Authentication mode/ : /^DUMB auth mode/).selectOption('oidc')
      await ui.choice.selectOption('tpa')
      const acknowledgement = ui.page.getByRole('checkbox', { name: /SSO-only|lockout risk/i })
      await acknowledgement.waitFor()
      assert.equal(await acknowledgement.isChecked(), false)
      assert.equal(await ui.review.isDisabled(), true)
      assert.deepEqual(ui.state.writes, [])
      await acknowledgement.check()
      await ui.review.click()
      await ui.plan.waitFor()
      assert.deepEqual(ui.state.writes, [])
    })

    test(screen + ': incomplete discovery at submit never falls back to a manual link', { timeout: 60_000 }, async t => {
      const ui = await mount(t, screen)
      await reviewPlan(ui)
      ui.state.discovery.domains = []
      await ui.confirm.click()
      await ui.feedback.waitFor()
      assert.deepEqual(ui.state.writes, [])
      assert.equal(await ui.confirm.isVisible(), false)
    })

    test(screen + ': failed refresh after a successful link disables stale actions; retry reads only', { timeout: 60_000 }, async t => {
      const ui = await mount(t, screen, { enabled: false })
      await reviewPlan(ui, 'manual')
      ui.state.intercept = key => {
        if (key === 'GET status' && ui.state.writes.length) return failure
      }
      await ui.confirm.click()
      await ui.retry.waitFor()
      await linked(ui)
      assert.deepEqual(ui.state.writes, ['link-dumb'])
      assert.equal(await ui.confirm.isVisible(), false)
      assert.ok(!await ui.review.isVisible() || await ui.review.isDisabled())
      assert.equal(await ui.choice.isDisabled(), true)
      const mode = ui.page.getByLabel(screen === 'settings' ? /^Authentication mode/ : /^DUMB auth mode/)
      assert.equal(await mode.isDisabled(), true)
      const before = ui.state.reads.length
      ui.state.intercept = null
      await ui.retry.click()
      await ui.retry.waitFor({ state: 'hidden' })
      assert.ok(ui.state.reads.slice(before).includes('status'))
      assert.deepEqual(ui.state.writes, ['link-dumb'])
    })
  }

  test('stale provider readback cannot unlock settings after a successful write', { timeout: 60_000 }, async t => {
    const ui = await mount(t, 'settings', { enabled: false })
    await reviewPlan(ui, 'manual')
    ui.state.intercept = key => {
      if (key === 'GET /api/auth/provider') return { json: {
        ...ui.state.provider, oidc: { ...ui.state.provider.oidc, issuer_url: issuer + '/previous' },
      } }
    }
    await ui.confirm.click()
    await ui.retry.waitFor()
    await linked(ui)
    assert.equal(await ui.choice.isDisabled(), true)
    assert.deepEqual(ui.state.writes, ['link-dumb'])
    ui.state.intercept = null
    await ui.retry.click()
    await ui.retry.waitFor({ state: 'hidden' })
    assert.equal(await ui.choice.isEnabled(), true)
    assert.equal(await ui.page.getByLabel(/^Issuer URL/).inputValue(), issuer)
    assert.deepEqual(ui.state.writes, ['link-dumb'])
  })

  test('a changed issuer path on the same hostname requires a new review', { timeout: 60_000 }, async t => {
    const ui = await mount(t, 'settings')
    await reviewPlan(ui)
    ui.state.status.managed.public_url += '/other'
    await ui.confirm.click()
    await ui.feedback.waitFor()
    assert.deepEqual(ui.state.writes, [])
    assert.equal(await ui.confirm.isVisible(), false)
  })

  test('a different session cannot use the old confirmation', { timeout: 60_000 }, async t => {
    const ui = await mount(t, 'wizard')
    await reviewPlan(ui)
    await ui.page.evaluate(() => window.linkFixture.setAccount('second'))
    await ui.plan.waitFor({ state: 'hidden' })
    assert.equal(await ui.confirm.isVisible(), false)
    assert.deepEqual(ui.state.writes, [])
  })

  test('a changed callback invalidates the displayed review', { timeout: 60_000 }, async t => {
    const ui = await mount(t, 'settings')
    await reviewPlan(ui)
    await ui.page.getByLabel(/^Redirect URI/).fill('https://second.example.com/api/auth/oidc/callback')
    await ui.plan.waitFor({ state: 'hidden' })
    assert.equal(await ui.confirm.isVisible(), false)
    assert.deepEqual(ui.state.writes, [])
  })

  test('changed evidence between routes stops before a second write', { timeout: 60_000 }, async t => {
    const ui = await mount(t, 'wizard')
    await reviewPlan(ui)
    ui.state.intercept = (key, body) => {
      if (key === 'POST tpa-route' && body.application === 'authelia') ui.state.status.dumb_frontend.port++
    }
    await ui.confirm.click()
    await ui.retry.waitFor()
    assert.match(await ui.feedback.innerText(), /portal route confirmed/i)
    assert.deepEqual(ui.state.writes, ['authelia'])
  })

  test('a failed second route never triggers linking or repeats the first route', { timeout: 60_000 }, async t => {
    const ui = await mount(t, 'wizard')
    await reviewPlan(ui)
    ui.state.intercept = (key, body) => {
      if (key === 'POST tpa-route' && body.application === 'dumb') return failure
    }
    await ui.confirm.click()
    await ui.retry.waitFor()
    assert.match(await ui.feedback.innerText(), /portal route confirmed.*DUMB route could not be confirmed/i)
    // Collapsing the wizard would expose a standalone route action using stale data.
    assert.equal(await ui.button('Collapse setup').isDisabled(), true)
    assert.equal(await ui.button('Create/reuse Authelia route in TPA').isDisabled(), true)
    assert.deepEqual(ui.state.writes, ['authelia', 'dumb'])
    await ui.retry.click()
    await ui.retry.waitFor({ state: 'hidden' })
    assert.deepEqual(ui.state.writes, ['authelia', 'dumb'])
  })

  test('a route 401 never refreshes or retries the write', { timeout: 60_000 }, async t => {
    const ui = await mount(t, 'wizard')
    await reviewPlan(ui)
    ui.state.intercept = key => key === 'POST tpa-route' ? expired : null
    await ui.confirm.click()
    await ui.retry.waitFor()
    assert.equal(ui.state.refreshes, 0)
    assert.deepEqual(ui.state.writes, ['authelia'])
  })

  test('a link 401 does not join an unrelated refresh queue', { timeout: 60_000 }, async t => {
    const ui = await mount(t, 'settings', { enabled: false })
    await reviewPlan(ui, 'manual')
    const release = Promise.withResolvers()
    let first = true
    ui.state.intercept = async key => {
      if (key === 'GET /api/fixture/read') {
        if (!first) return { json: {} }
        first = false
        return expired
      }
      if (key === 'POST /api/auth/refresh') await release.promise
      if (key === 'POST link-dumb') return expired
    }
    const refreshing = ui.page.waitForRequest('**/api/auth/refresh')
    const read = ui.page.evaluate(() => window.linkFixture.concurrentRead())
    try {
      await refreshing
      await ui.confirm.click()
      await ui.retry.waitFor()
    } finally {
      release.resolve()
      assert.equal(await read, 200)
    }
    assert.equal(ui.state.refreshes, 1)
    assert.deepEqual(ui.state.writes, ['link-dumb'])
  })

  test('external Authelia still uses provider save, not a managed link', { timeout: 60_000 }, async t => {
    const { state, page, choice, button } = await mount(t, 'settings')
    await page.getByLabel(/^Provider preset/).selectOption('external-authelia')
    await choice.waitFor({ state: 'hidden' })
    await page.getByLabel(/^Issuer URL/).fill('https://external.example.org')
    await page.getByLabel(/^Client ID/).fill('example')
    await page.getByLabel(/Client secret/).fill('synthetic')
    await button('Save provider').click()
    await page.getByText(/Authentication provider saved/).waitFor()
    assert.deepEqual(state.writes, ['/api/auth/provider'])
  })
})
