/** Probe the WebSocket carrying events, not an optional HTTP side channel. */
export function createDisconnectHeartbeat({ state, capture, onFailure, now = Date.now }) {
  let last = null
  return async function tick() {
    const { enabled, generation, intervalMs } = state()
    if (!enabled || intervalMs <= 0) return
    const at = now()
    if (last?.generation === generation && (last.inFlight || at - last.at < intervalMs)) return
    let bound
    try { bound = capture() } catch { return } // missing or already superseded transport
    const probe = last = { generation, at, inFlight: true }
    try {
      await bound.call('get_login_info', {}, { transport: 'ws', timeoutMs: 5000, retries: 0 })
    } catch (error) {
      const current = state()
      if (current.enabled && current.intervalMs > 0 && current.generation === generation && bound.isCurrent()
        && (error?.transport === true || error?.code === 'ONEBOT_WS_TIMEOUT')) onFailure(error)
    } finally {
      probe.inFlight = false
    }
  }
}
