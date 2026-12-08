/** One persistent, content-free budget for this format migration's optional paid validation. */
import type { Store } from './store.ts'
import { BotError } from './config.ts'

export function reservePersonaValidation(store: Store, call: string, purpose: string, input: number, outputLimit: number): number {
  const id='persona-summary-format-20261105'
  if(!Number.isSafeInteger(input)||input<0||!Number.isSafeInteger(outputLimit)||outputLimit<1)
    throw new BotError('PERSONA_VALIDATION_BUDGET','The request needs a bounded token reservation')
  // Flash weekday peak rates, assuming every input token misses the cache.
  const cost=(input*0.3+outputLimit*1.2)/1000000
  return store.transaction(()=>{
    store.db.prepare('INSERT OR IGNORE INTO persona_bounded_budgets VALUES(?,0,3,0,0.05)').run(id)
    const budget=store.db.prepare('SELECT * FROM persona_bounded_budgets WHERE id=?').get(id)!
    if(Number(budget.used)>=3||Number(budget.reserved)+cost>0.05)
      throw new BotError('PERSONA_VALIDATION_BUDGET','The shared three-call or USD 0.05 reservation is exhausted')
    store.db.prepare('INSERT INTO persona_bounded_calls VALUES(?,?,?,?)').run(call,id,purpose,cost)
    store.db.prepare('UPDATE persona_bounded_budgets SET used=used+1,reserved=reserved+? WHERE id=?').run(cost,id)
    return cost
  })
}
