/** Sanitized projections expose Chat provider state without granting management authority. */
import type { ModelAvailability } from './model-state.ts'
import { GatewayAuthenticationRequired, GatewayUnavailable, ModelUnavailable } from './model-state.ts'
import { ApiChannels } from './api-channels.ts'

/** Current Chat admission and exact selected provider; directory visibility never establishes model quality. */
export interface ChatStatusView {
  model: string
  channel: string | null
  state: 'listed' | 'unknown' | 'missing' | 'authentication_required' | 'gateway_cooldown' | 'model_cooldown' | 'channel_unavailable' | 'retry_ready'
  retryAt: number | null
}
/** Determine Chat status from its own provider, without inference or quota-recovery reservations.
 * @param model - The saved Chat reference; no substitute is selected.
 * @param availability - Actual admission owner.
 * @param channels - Optional legacy deployment or explicit provider registry.
 * @returns Provider-scoped admission observation.
 */
export function chatStatus(model: string, availability: ModelAvailability, channels?: ApiChannels): ChatStatusView {
  const route = channels?.route(model)
  if (channels && !route) return { model, channel: null, state: 'channel_unavailable', retryAt: null }
  const selected = route && channels?.views().find(channel => channel.id === route.channelId)
  const status: ChatStatusView = { model: route?.model ?? model, channel: selected ? selected.name : null, state: 'unknown', retryAt: null }
  const observation = availability.observation(model)
  try {
    availability.check(model)
    status.state = observation.reason === 'upstream_rate_limit_exceeded' ? 'retry_ready'
      : observation.listed === true ? 'listed' : 'unknown'
  } catch (error) {
    if (error instanceof GatewayAuthenticationRequired) status.state = 'authentication_required'
    else if (error instanceof GatewayUnavailable) { status.state = 'gateway_cooldown'; status.retryAt = error.retryAt }
    else if (error instanceof ModelUnavailable) {
      status.state = error.observation.listed === false ? 'missing' : 'model_cooldown'
      status.retryAt = error.observation.limitUntil
    } else throw error
  }
  return status
}
