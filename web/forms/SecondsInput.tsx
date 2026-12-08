/** Decimal seconds editing preserves untouched millisecond values and invalid drafts across tabs. */
import { createContext, useContext, useState } from 'react'
import { formZh, formEn } from './locales.ts'
import { Input } from '../shared/ui-primitives/Input.tsx'
/** Shared draft strings keep invalid values visible when navigating between settings tabs. */
export const SecondsDraft = createContext<{
  values: Record<string, string>
  set: (id: string, text: string, invalid: boolean) => void
} | null>(null)
/** Convert at most two decimal places to integral milliseconds.
 * @param text - Decimal seconds, without exponent notation.
 * @returns Integral milliseconds, or null for invalid input.
 */
export function secondsToMs(text:string): number | null {
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) return null
  const [whole, fraction = ''] = text.split('.')
  const value = Number(whole) * 1000 + Number(fraction.padEnd(2,'0')) * 10
  return Number.isSafeInteger(value) ? value : null
}
/** Edit seconds while keeping the owning configuration in milliseconds.
 * @param props - Durable field identifier, millisecond value and its constraints.
 * @returns A decimal editor with local validation feedback.
 */
export function SecondsInput({ id, value, change, minimum = 1, nullable = false, disabled = false }: {
  id: string
  value: number | null
  change: (value: number | null) => void
  minimum?: number
  nullable?: boolean
  disabled?: boolean
}) {
  const shared = useContext(SecondsDraft)
  const [local,setLocal] = useState<string|null>(null)
  const text = shared?.values[id] ?? local ?? (value === null ? '' : (value/1000).toFixed(2))
  const parsed = secondsToMs(text)
  const invalid = !(nullable && text === '') && (parsed === null || parsed < minimum)
  const t = navigator.language.startsWith('zh') ? formZh : formEn
  return <><Input type="number" min={minimum === 0 ? 0 : 0.01} inputMode="decimal" step="0.01" disabled={disabled} value={text} aria-invalid={invalid}
    placeholder={nullable ? t.unlimited : undefined}
    onChange={(event)=>{
      const next=event.target.value, ms=secondsToMs(next)
      const bad=!(nullable && next==='') && (ms===null || ms<minimum)
      if (shared) shared.set(id,next,bad); else setLocal(next)
      if (!bad) change(next==='' ? null : ms)
    }} />{invalid && <small role="alert">{t.invalidSeconds}</small>}</>
}
