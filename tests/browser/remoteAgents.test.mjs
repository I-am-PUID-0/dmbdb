import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { chromium, firefox } from 'playwright'
import { createSetupWizardFixture } from '../support/setupWizardFixture.mjs'

let fixture
before(async () => { fixture = await createSetupWizardFixture() })
after(async () => { await fixture?.close() })

for (const [name, engine] of [['Chromium', chromium], ['Firefox', firefox]]) {
  test(name + ': isolated node selection, reviewed actions, expiry and uncertain operations', { timeout: 90000 }, async t => {
    const browser = await engine.launch()
    t.after(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 390, height: 820 } })
    await page.clock.install()
    await page.addInitScript(() => {
      window.__setupWizardInput = { capabilities: { remote_agents: true, remote_agents_protocol: 1 }, coreServices: [], coreCatalog: [] }
      sessionStorage.setItem('dumb_access_token', 'fixture')
    })
    const errors = []
    const calls = []
    const receipt = { confirmation: 'a'.repeat(64), revision: 'b'.repeat(64) }
    page.on('pageerror', error => errors.push(error.message))
    let failure = false
    const nodeList = [{ id: 'offline', can_manage: false }, { id: 'observer', can_manage: false }, { id: 'worker', can_manage: true }]
    await page.route('**/api/process/external-connections**', async route => {
      const request = route.request()
      const path = new URL(request.url()).pathname.slice('/api/process/external-connections'.length)
      const body = request.postDataJSON()
      calls.push({ path, method: request.method(), body })
      if (path === '/nodes') return route.fulfill({ json: { nodes: nodeList } })
      if (path === '/nodes/offline') return route.fulfill({ status: 502, json: { detail: 'private-agent-address' } })
      if (request.method() === 'GET') return route.fulfill({ json: {
        version: 1, arch: 'arm64', node: path.slice('/nodes/'.length),
        targets: [
          { id: 'video', kind: 'docker', actions: ['status', 'logs', 'restart'] },
          { id: 'volume', kind: 'storage', actions: ['visibility', 'probe'] },
        ],
      } })
      if (path.endsWith('/preview')) return route.fulfill({ json: { ...body, ...receipt, expires_in: 120 } })
      if (path.endsWith('/apply')) {
        if (failure) return route.fulfill({ status: 503, json: { detail: 'private-agent-address' } })
        return route.fulfill({ json: { outcome: 'applied', adopted: true, compose: false, state: 'running', health: 'healthy' } })
      }
      return route.fulfill({ json: { lines: 50, errors: 1, warnings: 3, truncated: true } })
    })
    const dialog = page.locator('dialog[open]')
    const button = name => dialog.getByRole('button', { name, exact: true })
    const select = async id => {
      await dialog.getByRole('combobox', { name: 'Agent node' }).selectOption(id)
      await button('Read targets').click()
    }
    await page.goto(fixture.origin)
    await page.getByRole('button', { name: 'Remote agents', exact: true }).click()
    await select('offline')
    await dialog.getByText(/selected agent is offline/).waitFor()
    assert.doesNotMatch(await dialog.innerText(), /private-agent-address/)
    await select('observer')
    await dialog.getByText(/Architecture: arm64/).waitFor()
    assert.equal(await button('Review restart').count(), 0)
    assert.equal(await button('Review probe').count(), 0)
    await select('worker')
    await button('Log summary').click()
    await dialog.getByText('Lines: 50 · Errors: 1 · Warnings: 3').waitFor()
    assert.deepEqual(calls.at(-1).body, { target: 'video', action: 'logs' })
    await button('Back to targets').click()
    assert.equal(await button('Review deploy').count(), 0)
    await button('Review restart').click()
    assert.equal(await button('Apply restart').isDisabled(), true)
    await button('Cancel').click()
    await button('Review restart').click()
    await button('Apply restart').waitFor()
    await page.clock.fastForward(121000)
    await dialog.getByText(/Review expired/).waitFor()
    assert.equal(calls.some(item => item.path.endsWith('/apply')), false)
    const change = async () => {
      await button('Read targets').click()
      await button('Review restart').click()
      await dialog.getByLabel('I approve this action on the selected agent').check()
      await button('Apply restart').click()
    }
    await change()
    await dialog.getByText('State: running · Health: healthy').waitFor()
    assert.deepEqual(calls.at(-1), { path: '/nodes/worker/apply', method: 'POST', body: { ...receipt, target: 'video', action: 'restart', consent: true } })
    await button('Back to agents').click()
    failure = true
    await change()
    await dialog.getByText(/outcome is uncertain/).waitFor()
    assert.doesNotMatch(await dialog.innerText(), /private-agent-address|State: running/)
    assert.equal(calls.filter(item => item.path.endsWith('/apply')).length, 2)
    assert.equal(calls.every(item => item.path.startsWith('/nodes')), true)
    assert.doesNotMatch(await page.evaluate(() => JSON.stringify([sessionStorage, localStorage, setupWizard.snapshot()])), /a{64}|b{64}|private-agent-address/)
    assert.deepEqual(errors, [])
  })
}
