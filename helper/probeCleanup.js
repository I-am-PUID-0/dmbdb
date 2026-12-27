// Keep only positions in the controller's canonical, ID-sorted inventory and
// its opaque revision. Never persist a path, label, account or probe result.
const cleanupKey = 'dumb.external.probe-cleanup-pending.v1'
let pending = null

function validPosition(value) {
  return Number.isInteger(value) && value >= 0 && value < 64
}

export function pendingCleanup() {
  if (pending) return pending
  let raw
  try { raw = sessionStorage.getItem(cleanupKey) } catch { return null }
  if (raw === null) return null
  try {
    const value = JSON.parse(raw)
    if (typeof value?.revision === 'string' && /^[a-f0-9]{64}$/.test(value.revision) &&
        validPosition(value.source) && validPosition(value.destination) && value.source !== value.destination) {
      return { revision: value.revision, source: value.source, destination: value.destination }
    }
  } catch { /* Older or damaged markers still require operator reconciliation. */ }
  return {}
}

export function reserveCleanup(state, source, destination) {
  if (pendingCleanup()) return null
  const marker = {
    revision: state.revision,
    source: state.storage.locations.findIndex(row => row.id === source),
    destination: state.storage.locations.findIndex(row => row.id === destination),
  }
  if (!validPosition(marker.source) || !validPosition(marker.destination) || marker.source === marker.destination) return null
  const encoded = JSON.stringify(marker)
  try {
    if (sessionStorage.getItem(cleanupKey) !== null) return null
    sessionStorage.setItem(cleanupKey, encoded)
    if (sessionStorage.getItem(cleanupKey) !== encoded) return null
  } catch { return null }
  pending = marker
  return marker
}

export function clearCleanup() {
  try {
    sessionStorage.removeItem(cleanupKey)
    if (sessionStorage.getItem(cleanupKey) !== null) return false
  } catch { return false }
  pending = null
  return true
}

export function originalLocations(state, marker) {
  if (!marker?.revision || state.revision !== marker.revision) return null
  const source = state.storage.locations[marker.source]
  const destination = state.storage.locations[marker.destination]
  return source && destination ? { source, destination } : null
}
