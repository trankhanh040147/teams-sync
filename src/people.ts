// People teams-sync can @mention: everyone seen in the mirror (senders and people mentioned),
// with their Teams id (MRI). Teams needs the MRI to turn a mention into a real tag.
import type { Store } from './store.ts'

export type Person = { name: string; mri: string; chats: Set<string>; lastSeen: string }
export type Segment = { text: string } | { mention: { name: string; mri: string } }

const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd').toLowerCase().trim()
const isMri = (id?: string) => !!id && /^\d+:/.test(id)

export function knownPeople(store: Store): Map<string, Person> {
  const people = new Map<string, Person>()
  const add = (name: string | undefined, mri: string | undefined, chatId: string, time: string) => {
    if (!name || !isMri(mri)) return
    const p = people.get(mri!) ?? { name, mri: mri!, chats: new Set<string>(), lastSeen: time }
    p.chats.add(chatId)
    if (time >= p.lastSeen) { p.lastSeen = time; p.name = name }
    people.set(mri!, p)
  }
  for (const chatId of Object.keys(store.state.chats)) {
    for (const m of store.messages(chatId)) {
      if (!m.fromMe) add(m.sender, m.senderId, chatId, m.time)
      for (const x of m.mentions ?? []) add(x.name, x.id, chatId, m.time)
    }
  }
  return people
}

// Resolves one name for a chat: people seen in that chat first, then anywhere.
export function resolvePerson(store: Store, chatId: string, query: string): Person {
  const q = fold(query)
  const all = [...knownPeople(store).values()]
  // Best match tier wins: whole name, then every typed word starting a word of the name
  // ("Hà" -> "Ha Danh Son", not "Khánh"), then plain substring.
  const words = (x: string) => fold(x).split(/[^a-z0-9]+/).filter(Boolean)
  const qw = words(query)
  const tier = (p: Person) => {
    if (fold(p.name) === q) return 3
    const nw = words(p.name)
    if (qw.length && qw.every(w => nw.some(n => n.startsWith(w)))) return 2
    return fold(p.name).includes(q) ? 1 : 0
  }
  const pick = (pool: Person[]) => {
    const best = Math.max(0, ...pool.map(tier))
    return best ? pool.filter(p => tier(p) === best) : []
  }
  let hits = pick(all.filter(p => p.chats.has(chatId)))
  if (!hits.length) hits = pick(all)
  if (hits.length === 1) return hits[0]!
  const list = (hits.length ? hits : all.filter(p => p.chats.has(chatId))).map(p => `- ${p.name}`).join('\n')
  throw new Error(hits.length
    ? `@[${query}] matches several people, use more of the name:\n${list}`
    : `@[${query}] is not someone teams-sync has seen. People seen in this chat:\n${list || '(none yet: read or load the chat history first)'}`)
}

// "hi @[Ha, Danh Son] xem giúp" -> segments with resolved mentions; also the plain text Teams will show.
export function parseMentions(store: Store, chatId: string, text: string): { segments: Segment[]; plain: string; mentions: Person[] } {
  const segments: Segment[] = []
  const mentions: Person[] = []
  let plain = ''
  let last = 0
  for (const m of text.matchAll(/@\[([^\]]+)\]/g)) {
    if (m.index! > last) segments.push({ text: text.slice(last, m.index) })
    const p = resolvePerson(store, chatId, m[1]!)
    segments.push({ mention: { name: p.name, mri: p.mri } })
    mentions.push(p)
    plain += text.slice(last, m.index) + `@${p.name}`
    last = m.index! + m[0].length
  }
  if (last < text.length) segments.push({ text: text.slice(last) })
  plain += text.slice(last)
  return { segments, plain, mentions }
}
