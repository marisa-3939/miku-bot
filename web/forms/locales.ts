/** Locale-owned manager form feedback. */
export const formZh = { invalidSeconds:'请输入有效秒数，最多两位小数', unlimited:'不设上限' } as const
/** English manager form feedback. */
export const formEn:Record<keyof typeof formZh,string> = { invalidSeconds:'Enter valid seconds with at most two decimal places', unlimited:'Unlimited' }
