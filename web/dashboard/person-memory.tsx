/** Person summaries reuse the memory page, localized controls and optimistic revision checks. */
import { useEffect, useState } from 'react'
import { Button } from '../shared/ui-primitives/Button.tsx'
import { Input } from '../shared/ui-primitives/Input.tsx'
import { Modal } from '../shared/ui-primitives/Modal.tsx'
import { StateDot } from '../shared/ui-primitives/StateDot.tsx'
import { Checkbox } from '../forms/Checkbox.tsx'
import { memoryRequest } from './memory.tsx'
import { memoryZh, memoryEn } from './memory-locales.ts'
import { personMemoryZh, personMemoryEn } from './person-memory-locales.ts'
import type { PersonMemories, PersonMemory } from '../../src/person-memory.ts'
import type { Settings } from '../../src/config.ts'

const chinese = navigator.language.startsWith('zh'), t = chinese ? personMemoryZh : personMemoryEn, s = chinese ? memoryZh : memoryEn
type Person = ReturnType<PersonMemories['list']>[number]

type EditorProps = { person: Person; close: () => void; changed: () => void; report: (text: string) => void }
function PersonEditor({ person, close, changed, report }: EditorProps) {
  const [draft, setDraft] = useState(person), [confirm, setConfirm] = useState(false)
  const [pending, setPending] = useState(false), [error, setError] = useState('')
  async function save(remove = false) {
    setPending(true); setError('')
    try {
      await memoryRequest(remove ? 'memory/person-delete' : 'memory/person-edit', { namespace: draft.namespace, person: draft.person, revision: draft.revision,
        ...(!remove ? { patch: { description: draft.description, impression: draft.impression, recentChange: draft.recentChange } } : {}) })
      changed(); close(); report(s.saved)
    } catch (failure) {
      const message = failure instanceof Error && failure.message === 'PERSON_MEMORY_CONFLICT' ? t.conflict : s.failed
      setError(message); report(message)
    } finally { setPending(false) }
  }
  async function reload() {
    setPending(true)
    try {
      const value = await memoryRequest<{ memory: PersonMemory }>(`memory/person?namespace=${encodeURIComponent(person.namespace)}&person=${encodeURIComponent(person.person)}`)
      setDraft({ ...draft, ...value.memory }); setError('')
    } catch { report(s.failed) } finally { setPending(false) }
  }
  return <Modal open title={t.people} closeLabel={s.close} onClose={close} className="person-memory-dialog" contentClassName="person-memory-dialog-content"><div className="memory-form">
    <p>{draft.accounts.map(account => `${account.platform}: ${account.account} · ${account.name}`).join(' / ')}</p>
    <p>{t.revision}: {draft.revision} · {t.updated}: {new Date(draft.updatedAt).toLocaleString()}</p>
    {(['description','impression','recentChange'] as const).map(key => <label key={key}>{t[key]}<textarea rows={4} value={draft[key]} onChange={(event) => { setDraft({ ...draft, [key]: event.target.value }) }} /></label>)}
    {error && <p role="alert">{error}<Button disabled={pending} onClick={() => { void reload() }}>{t.reload}</Button></p>}
    {confirm && <p>{t.confirmDelete}</p>}
    <div className="adapter-actions"><Button disabled={pending || !draft.description.trim() || !draft.impression.trim() || !draft.recentChange.trim()} onClick={() => { void save() }}>{s.save}</Button>
      <Button disabled={pending} onClick={() => {
        if (confirm) void save(true)
        else setConfirm(true)
      }}>{confirm ? s.confirm : t.remove}</Button></div>
  </div></Modal>
}

/** Display one namespace and preserve visible records and editor drafts on failures.
 * @param props - Selected library and app-owned toast reporter.
 * @returns Searchable, paged person summaries with revision-bound editing and deletion.
 */
export function PersonMemoryPanel({ namespace, report }: { namespace: string; report: (text: string) => void }) {
  const [people, setPeople] = useState<Person[]>([]), [query, setQuery] = useState(''), [offset, setOffset] = useState(0)
  const [editing, setEditing] = useState<Person | null>(null), [generation, setGeneration] = useState(0)
  const [error, setError] = useState(false)
  const [loaded, setLoaded] = useState(false)
  useEffect(() => {
    let stopped = false
    const load = async () => {
      try {
        const value = await memoryRequest<Person[]>(`memory/people?namespace=${encodeURIComponent(namespace)}&query=${encodeURIComponent(query)}&offset=${offset}`)
        if (!stopped) { setPeople(value); setError(false); setLoaded(true) }
      } catch {
        if (!stopped) { setError(true); setLoaded(true) }
      }
    }
    const timer = setTimeout(() => { void load() }, query ? 200 : 0)
    return () => { stopped = true; clearTimeout(timer) }
  }, [namespace, query, offset, generation])
  return <><Input aria-label={t.search} placeholder={t.search} value={query} onChange={(event) => {
    setQuery(event.target.value); setOffset(0)
  }} />
  {error && <p role="alert">{s.failed}<Button onClick={() => { setGeneration(value => value + 1) }}>{s.retry}</Button></p>}
  {!loaded && <div className="settings-loading"><StateDot state="ongoing" /></div>}
  {loaded && !people.length && !error && <p>{s.empty}</p>}
  {people.map(person => <article className="adapter-card" key={person.person}><div><h2>{person.accounts.map(account => account.name).join(' / ') || person.person}</h2>
    <p>{person.accounts.map(account => `${account.platform}: ${account.account}`).join(' / ')}</p>
    {(['description','impression','recentChange'] as const).map(key => <p key={key}>{t[key]}: {person[key]}</p>)}</div><Button onClick={() => { setEditing(person) }}>{t.edit}</Button></article>)}
  <div className="adapter-actions"><Button disabled={offset === 0} onClick={() => { setOffset(Math.max(0, offset - 100)) }}>{t.previous}</Button>
    <Button disabled={people.length < 100} onClick={() => { setOffset(offset + 100) }}>{s.more}</Button></div>
  {editing && <PersonEditor person={editing} close={() => { setEditing(null) }} report={report}
    changed={() => { setGeneration(value => value + 1) }} />}
  </>
}

/** Edit person-summary and reference budgets inside the existing revision-bound settings draft.
 * @param props - Current settings and the owning form's change callbacks.
 * @returns Localized controls using the dashboard's existing form layout.
 */
export function PersonMemorySettings({ person, quotes, changePerson, changeQuotes }: {
  person: Settings['personMemory']
  quotes: Settings['quoteContext']
  changePerson: (value: Settings['personMemory']) => void
  changeQuotes: (value: Settings['quoteContext']) => void
}) {
  return <><h2>{t.people}</h2><p>{t.softBudget}</p><label className="settings-check"><Checkbox checked={person.enabled} onChange={(event) => { changePerson({ ...person, enabled: event.target.checked }) }} />{t.enabled}</label>
    <div className="settings-grid">{(['tokens','minimumMessages','minimumCharacters','batchPeople'] as const).map(key => <label key={key}>{t[key]}<Input type="number" min={key.startsWith('minimum') ? 0 : 1} value={person[key]} onChange={(event) => { changePerson({ ...person, [key]: event.target.valueAsNumber }) }} /></label>)}</div>
    <h2>{t.quotes}</h2><label className="settings-check"><Checkbox checked={quotes.enabled} onChange={(event) => { changeQuotes({ ...quotes, enabled: event.target.checked }) }} />{t.quoteEnabled}</label>
    <div className="settings-grid"><label>{t.maximumAge}<Input type="number" min={1} value={quotes.maximumAgeMs / 86400000} onChange={(event) => { changeQuotes({ ...quotes, maximumAgeMs: event.target.valueAsNumber * 86400000 }) }} /></label>
      {(['before','after'] as const).map(key => <label key={key}>{t[key]}<Input type="number" min={0} max={20} value={quotes[key]} onChange={(event) => { changeQuotes({ ...quotes, [key]: event.target.valueAsNumber }) }} /></label>)}</div>
  </>
}
