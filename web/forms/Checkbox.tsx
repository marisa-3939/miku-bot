import './style.css'
/** Shared manager checkbox with native label and keyboard behavior. */
import type { InputHTMLAttributes } from 'react'
/** Render the manager checkbox; its wrapping label supplies the accessible name.
 * @param props - Native checkbox attributes.
 * @returns A native checkbox using the shared manager style.
 */
export function Checkbox(props: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>) {
  return <input {...props} type="checkbox" className={`manager-checkbox ${props.className ?? ''}`} />
}
