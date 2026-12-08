/** Application frame shared by dashboard pages. */
import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import css from './AppFrame.module.css'
/** Render the default frame surface; callers own its column widths and children.
 * @param props - Native frame attributes and composed content.
 * @returns The default themed frame container.
 */
export const FrameSurface = forwardRef<HTMLDivElement, ComponentPropsWithoutRef<'div'>>(function FrameSurface({ className, ...props }, ref) {
  return <div {...props} ref={ref} className={className ? `${css.frame} ${className}` : css.frame} />
})
