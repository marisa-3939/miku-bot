/** Product wordmark, independent of upstream brand artwork. */
import type { IconProps } from './icons/props.ts'
/** Render the Miku initial with the surrounding foreground color. */
export function MikuLogo({ size = 24, className }: IconProps) {
  return <svg width={size} height={size} className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 20V4l8 10 8-10v16" stroke="currentColor" strokeWidth="3" strokeLinejoin="round" /></svg>
}
