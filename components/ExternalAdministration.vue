<script>
// A generic warning belongs to the tab, not to the editable document or a
// transient diagnostics result. Never retain paths, identities or probe data.
const cleanupKey = 'dumb.external.probe-cleanup-pending.v1'
let pendingInMemory = false
function cleanupPending() {
  try { return pendingInMemory || sessionStorage.getItem(cleanupKey) === '1' }
  catch { return pendingInMemory }
}
function markCleanup(required) {
  pendingInMemory = required
  try {
    if (required) sessionStorage.setItem(cleanupKey, '1')
    else sessionStorage.removeItem(cleanupKey)
  } catch { /* Keep the in-memory warning across navigation if storage is blocked. */ }
}
</script>

<script setup>
import { computed, onBeforeUnmount, ref } from 'vue'
import { grants, validAccount, validateReplacement } from '~/services/externalAdministration.js'
import ExternalStorageEditor from './ExternalStorageEditor.vue'

const props = defineProps({ initial: Object, services: Array, run: Function, busy: String })
const emit = defineEmits(['back'])
const state = ref(props.initial)
const tab = ref('access')
const draft = ref(null)
const added = ref([])
const account = ref('')
const approval = ref(false)
const review = ref(null)
const message = ref('')
const invalid = ref('')
const cleanupRequired = ref(cleanupPending())
const checkedCleanup = ref(false)
function acknowledge() {
  if (!checkedCleanup.value || props.busy) return
  markCleanup(false)
  checkedCleanup.value = cleanupRequired.value = approval.value = write.value = false
  result.value = null
}
const source = ref('')
const destination = ref('')
const write = ref(false)
const result = ref(null)
const sections = { access: 'Access', storage: 'Storage', diagnostics: 'Diagnostics' }
const members = computed(() => Array.from(new Set([
  ...Object.keys(grants).flatMap(grant => state.value.access[grant]),
  ...added.value, ...state.value.protected_principals,
])))
const dirty = computed(() => draft.value && JSON.stringify(draft.value) !== JSON.stringify(state.value[tab.value]))
const differences = computed(() => {
  if (!review.value) return []
  const before = state.value[tab.value]
  const after = review.value.document
  if (tab.value === 'access') {
    return Object.entries(grants).flatMap(([key, name]) => [
      ...after[key].filter(who => !before[key].includes(who)).map(who => 'Grant ' + name + ': ' + who),
      ...before[key].filter(who => !after[key].includes(who)).map(who => 'Remove ' + name + ': ' + who),
    ])
  }
  const prior = new Map(before.locations.map(item => [item.id, item]))
  const current = new Map(after.locations.map(item => [item.id, item]))
  return [
    ...before.locations.filter(item => !current.has(item.id)).map(item => 'Remove location: ' + item.label),
    ...after.locations.filter(item => JSON.stringify(prior.get(item.id)) !== JSON.stringify(item))
      .map(item => (prior.has(item.id) ? 'Update location: ' : 'Add location: ') + item.label),
  ]
})
const copy = value => JSON.parse(JSON.stringify(value))
let expires
function cancel() {
  clearTimeout(expires)
  review.value = null
  approval.value = false
  invalid.value = message.value = ''
}
function select(next) {
  cancel()
  tab.value = next
  draft.value = next === 'diagnostics' ? null : copy(state.value[next])
  account.value = source.value = destination.value = ''
  write.value = false
  result.value = null
  checkedCleanup.value = false
  added.value = []
}
select('access')
onBeforeUnmount(() => clearTimeout(expires))
function add() {
  if (!validAccount(account.value) || members.value.includes(account.value)) {
    invalid.value = 'Enter a new exact local:username or oidc:subject. Wildcards are not supported.'
    return
  }
  invalid.value = ''
  added.value.push(account.value)
  account.value = ''
}
function preview() {
  if (!dirty.value || props.busy) return
  cancel()
  try { validateReplacement(state.value, tab.value, draft.value, props.services) } catch {
    invalid.value = 'Check the identifiers, protected accounts, paths and connection revisions.'
    return
  }
  props.run('adminPreview', async api => {
    const checked = await api.admin.preview(state.value, tab.value, draft.value, props.services)
    return () => {
      review.value = checked
      expires = setTimeout(() => {
        cancel()
        invalid.value = 'Review expired. Preview the changes again.'
      }, 300000)
    }
  })
}
function save() {
  if (props.busy || !review.value || !approval.value) return
  const reviewed = review.value
  const consent = approval.value
  cancel()
  props.run('adminSave', async api => {
    const updated = await api.admin.apply(state.value, tab.value, reviewed, props.services, consent)
    return () => {
      state.value = updated
      select(tab.value)
      message.value = 'Changes saved. The current policy and locations have been reloaded.'
    }
  })
}
function diagnose() {
  if (props.busy || !approval.value || cleanupRequired.value || cleanupPending()) return
  result.value = null
  props.run('adminCheck', async api => {
    // Mark an active write before sending: navigation or a lost response
    // must not be taken as proof that disposable files were removed.
    if (write.value) markCleanup(true)
    let outcome
    try {
      outcome = await api.admin.diagnose(state.value, source.value, destination.value, write.value, approval.value)
    } catch (error) {
      if ([401, 403, 409, 412, 413, 422, 428].includes(error?.status)) markCleanup(false)
      else if (error?.status === 503) markCleanup(true)
      throw error
    }
    return () => {
      cleanupRequired.value = !outcome.cleanup_complete
      markCleanup(cleanupRequired.value)
      result.value = outcome
      approval.value = false
    }
  })
}
const answer = value => value === null ? 'Unknown' : value ? 'Yes' : 'No'
</script>

<template>
  <section class="admin space-y-3">
    <h3 class="text-base font-semibold">Administration</h3>
    <p v-if="busy" role="status">{{ busy === 'adminCheck' ? 'Checking storage…' : busy === 'adminSave' ? 'Saving changes…' : 'Validating changes…' }}</p>
    <template v-else>
      <div v-if="!review" class="flex flex-wrap gap-2">
        <button v-for="(name, key) in sections" :key="key" type="button" class="action" :class="{ primary: tab === key }" :aria-pressed="tab === key" :disabled="!!dirty" @click="select(key)">{{ name }}</button>
      </div>
      <p v-if="cleanupRequired && tab !== 'diagnostics'" role="alert">A storage cleanup check is pending. Review Diagnostics before another probe.</p>
      <p v-if="message" role="status">{{ message }}</p>
      <p v-if="invalid" role="alert">{{ invalid }}</p>
      <template v-if="review">
        <h4 class="font-semibold">Review {{ sections[tab].toLowerCase() }} replacement</h4>
        <p>Compare the current and proposed settings. Saving replaces this entire document. Bootstrap approval stays under host control.</p>
        <ul class="list-disc pl-5">
          <li v-for="change in differences" :key="change">{{ change }}</li>
        </ul>
        <details v-for="(doc, name) in { Current: state[tab], Proposed: review.document }" :key="name" :open="name === 'Proposed'" class="card">
          <summary>{{ name }}</summary>
          <pre class="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all text-xs">{{ JSON.stringify(doc, null, 2) }}</pre>
        </details>
        <label><input v-model="approval" type="checkbox" /> I approve this replacement</label>
        <div class="flex flex-wrap gap-2">
          <button class="action" type="button" @click="cancel">Cancel</button>
          <button class="action primary" type="button" :disabled="!approval" @click="save">Save changes</button>
        </div>
      </template>
      <template v-else-if="tab === 'diagnostics'">
        <p>Only checks the controller’s view using the approved probe identity. Results do not prove remote access or a successful import.</p>
        <div v-if="cleanupRequired" class="card space-y-2">
          <p role="alert">Temporary file cleanup is unconfirmed. Inspect both controller locations and remove any leftover probe files before another check.</p>
          <label><input v-model="checkedCleanup" type="checkbox" /> I verified cleanup on the controller</label>
          <button type="button" class="action" :disabled="!checkedCleanup" @click="acknowledge">Acknowledge cleanup</button>
        </div>
        <p v-if="!state.allow_probes">Diagnostics are disabled by the local operator.</p>
        <p v-else-if="state.storage.locations.length < 2">Declare two locations before running diagnostics.</p>
        <template v-else>
          <form v-if="!cleanupRequired" class="space-y-3" @submit.prevent="diagnose" @change="result = null">
            <label>Source location<select v-model="source" required @change="approval = false">
              <option disabled value="">Choose source</option>
              <option v-for="item in state.storage.locations" :key="item.id" :value="item.id">{{ item.label }} ({{ item.id }})</option>
            </select></label>
            <label>Destination location<select v-model="destination" required @change="approval = false">
              <option disabled value="">Choose destination</option>
              <option v-for="item in state.storage.locations" :key="item.id" :value="item.id" :disabled="item.id === source">{{ item.label }} ({{ item.id }})</option>
            </select></label>
            <label v-if="state.allow_write_probes"><input v-model="write" type="checkbox" @change="approval = false" /> Allow temporary writes and link tests</label>
            <p>{{ write ? 'Creates temporary probe files and links and attempts cleanup.' : 'Read-only check. Writes and links will not be tested.' }}</p>
            <label><input v-model="approval" type="checkbox" /> I approve this controller-only check</label>
            <button type="submit" class="action primary" :disabled="!source || !destination || source === destination || !approval">Run diagnostics</button>
          </form>
          <div v-if="result" class="card space-y-2">
            <h4>Controller results</h4>
            <p v-for="(description, key) in { source: 'Source', destination: 'Destination' }" :key="key">{{ description }}: directory {{ result[key].directory }}, write {{ result[key].write }}, readback {{ result[key].readback }}</p>
            <p>Same device: {{ answer(result.same_device) }} · Same mount: {{ answer(result.same_mount) }}</p>
            <p>Hard link: {{ result.hardlink }} · Symbolic link: {{ result.symlink }}</p>
          </div>
        </template>
      </template>
      <form v-else class="space-y-3" autocomplete="off" @submit.prevent="preview">
        <template v-if="tab === 'access'">
          <p>Use exact DUMB accounts. Managers can inspect and change connections. Activity and mappings also require management. Local administrator grants are locked.</p>
          <div class="flex flex-wrap items-end gap-2">
            <label class="min-w-0 flex-1">Account<input v-model="account" placeholder="local:username" spellcheck="false" @keydown.enter.prevent="add" /></label>
            <button type="button" class="action" @click="add">Add account</button>
          </div>
          <fieldset v-for="principal in members" :key="principal" :disabled="state.protected_principals.includes(principal)" class="card">
            <legend>{{ principal }}{{ state.protected_principals.includes(principal) ? ' · Protected' : '' }}</legend>
            <div class="pair">
              <label v-for="(description, grant) in grants" :key="grant">
                <input v-model="draft[grant]" type="checkbox" :value="principal" /> {{ description }}
              </label>
            </div>
          </fieldset>
          <p>Clear every grant to remove access. New accounts need at least one grant.</p>
        </template>
        <ExternalStorageEditor v-else :document="draft" :services="services" :roots="state.roots" />
        <div class="flex flex-wrap gap-2">
          <button v-if="dirty" class="action" type="button" @click="select(tab)">Discard edits</button>
          <button type="submit" class="action primary" :disabled="!dirty">Preview changes</button>
        </div>
      </form>
      <button v-if="!review && !dirty" class="action" type="button" @click="emit('back')">Back to connections</button>
    </template>
  </section>
</template>

<style scoped>
.admin :deep(.pair) { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 9rem), 1fr)); gap: .5rem; }
.admin :deep(.card) { min-width: 0; border: 1px solid var(--app-border); border-radius: .6rem; padding: .75rem; }
.admin :deep(label), .admin :deep(legend) { display: block; max-width: 100%; min-width: 0; }
.admin :deep(p) { color: var(--app-text-muted); }
.admin :deep(input:not([type=checkbox])), .admin :deep(select) { display: block; width: 100%; padding: .5rem; margin-top: .25rem; background: var(--app-bg); color: var(--app-text); border-radius: .4rem; border: 1px solid var(--app-border); }
</style>
