/** Bounded gateway JSON transport has no implicit retries or worker-visible credentials.
 * Explicit model quota/missing codes on HTTP 403 remain model-specific; HTTP 401 and other 403 responses require authentication.
 * HTTP 429 without a string error code uses channel-level rate-limit recovery, retaining Retry-After.
 */
import { request } from 'node:http'
import { request as secureRequest } from 'node:https'
import { z } from 'zod'
import { GatewayFailure } from './scheduler.ts'

/** Controller-selected endpoint, private credential and wire resource limits. */
export const gatewayClientConfigSchema = z.object({
  gatewayURL: z.url().refine(value => ['http:', 'https:'].includes(new URL(value).protocol)),
  apiKey: z.string(), timeoutMs: z.number().int().positive(),
  maxRequestBytes: z.number().int().positive(), maxResponseBytes: z.number().int().positive(),
}).strict()

/** The caller owns admission and request accounting; every method makes exactly one HTTP attempt. */
export class GatewayClient {
  private config: z.infer<typeof gatewayClientConfigSchema>
  constructor(config: z.infer<typeof gatewayClientConfigSchema>) { this.config = gatewayClientConfigSchema.parse(config) }

  /** Send one non-streaming native completion request.
   * @param body - Prepared controller-validated input.
   * @returns Parsed gateway JSON, requiring caller-owned completion validation.
   */
  complete(body: unknown, signal?: AbortSignal): Promise<unknown> { return this.send('POST', 'chat/completions', body, signal) }

  /** Read the gateway directory without making an inference request.
   * @returns IDs in a successfully parsed response; failed observations never become an empty list.
   */
  async models(): Promise<string[]> {
    let response: unknown
    try { response = await this.send('GET', 'models') }
    catch (error) {
      if (!(error instanceof GatewayFailure) || error.httpStatus !== 404) throw error
      response = await this.send('GET', 'model')
    }
    const parsed = z.object({ data: z.array(z.object({ id: z.string().min(1) }).loose()) }).loose().safeParse(response)
    if (!parsed.success) throw new GatewayFailure('invalid_model_directory')
    return parsed.data.data.map(model => model.id)
  }

  private send(method: 'GET' | 'POST', path: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted()
    const url = new URL(this.config.gatewayURL.replace(/\/$/, '') + '/' + path)
    const encoded = body === undefined ? '' : JSON.stringify(body)
    if (Buffer.byteLength(encoded) > this.config.maxRequestBytes) throw new GatewayFailure('gateway_request_too_large')
    return new Promise((resolve, reject) => {
      const send = url.protocol === 'https:' ? secureRequest : request
      const outgoing = send(url, { method, headers: {
        ...(method === 'POST' ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(encoded) } : {}),
        ...(this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {}),
      } }, incoming => {
        const chunks: Buffer[] = []
        let bytes = 0
        incoming.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > this.config.maxResponseBytes) outgoing.destroy(new GatewayFailure('gateway_response_too_large'))
          else chunks.push(chunk)
        })
        incoming.on('error', () => reject(new GatewayFailure('gateway_response_interrupted')))
        incoming.on('aborted', () => reject(new GatewayFailure('gateway_response_interrupted')))
        incoming.on('end', () => {
          const raw=Buffer.concat(chunks).toString('utf8')
          let parsed: unknown
          try { parsed = JSON.parse(raw) }
          catch { reject(new GatewayFailure('invalid_gateway_json',undefined,incoming.statusCode,undefined,{rawBody:raw})); return }
          if (incoming.statusCode !== 200) {
            const failure = z.object({ error: z.object({ code: z.string().optional() }).loose() }).loose().safeParse(parsed)
            const value = incoming.headers['retry-after']
            const retryAt = typeof value !== 'string' ? undefined
              : /^\d+(\.\d+)?$/.test(value) ? Date.now() + Number(value) * 1000 : Date.parse(value)
            const reported = failure.success ? failure.data.error.code : undefined
            const modelFailure = reported === 'upstream_rate_limit_exceeded' || reported === 'model_not_available'
            const code = incoming.statusCode === 401 || (incoming.statusCode === 403 && !modelFailure) ? 'authentication_required'
              : reported ?? (incoming.statusCode === 429 ? 'rate_limit_exceeded' : 'gateway_http_error')
            reject(new GatewayFailure(code,
              retryAt !== undefined && Number.isFinite(retryAt) ? retryAt : undefined, incoming.statusCode,
              z.object({ usage: z.unknown().optional() }).loose().safeParse(parsed).data?.usage, parsed))
            return
          }
          resolve(parsed)
        })
      })
      const timer = setTimeout(() => outgoing.destroy(new GatewayFailure('gateway_request_timeout')), this.config.timeoutMs)
      const cancel = () => outgoing.destroy(new GatewayFailure('gateway_request_interrupted'))
      signal?.addEventListener('abort', cancel, { once: true })
      outgoing.once('close', () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel) })
      if (signal?.aborted) cancel()
      outgoing.once('error', error => reject(error instanceof GatewayFailure ? error : new GatewayFailure('gateway_connection_failed')))
      outgoing.end(encoded)
    })
  }
}
