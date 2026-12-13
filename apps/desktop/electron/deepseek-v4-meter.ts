import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'

// The offline build step verifies that all constituent IDs precede their
// merges, and fit in 17 bits. No provider traffic or model download.
const pairKey = (left: number, right: number) => left * 131072 + right
const fingerprint = 'f8d48e7d474ff8ecf557c331f9bc713a2c3152d6b4b0409dcb4727d6a6a54b89'
function loadVocabulary() {
  const path = join(dirname(fileURLToPath(import.meta.url)), 'tokenizers', 'deepseek-v4.bpe.br')
  const data = brotliDecompressSync(readFileSync(path), { maxOutputLength: 2_000_000 })
  if (createHash('sha256').update(data).digest('hex') !== fingerprint) throw new Error('V4 token data mismatch')
  const { bytes, pairs, specials, specials41, splits } = JSON.parse(data.toString('utf8')) as {
    bytes: number[]
    pairs: number[]
    specials: string[]
    specials41: string[]
    splits: string[]
  }
  const merges = new Map<number, number>()
  for (let i = 0; i < pairs.length; i += 2) merges.set(pairKey(pairs[i]!, pairs[i + 1]!), i / 2 + 259)
  const markers = (list: string[]) =>
    list.sort((a, b) => b.length - a.length).map((s) => s.replace(/[.*+?^$|(){}[\]\\]/g, '\\$&'))
  // The reference engine uses Unicode White_Space. JS \s instead includes
  // U+FEFF and omits U+0085, which shifts boundaries in mixed source files.
  const unicode = splits.map((s) => s.replaceAll('\\s', '\\p{White_Space}').replaceAll('\\S', '\\P{White_Space}'))
  const patterns = (list: string[]) => [markers(list).join('|'), ...unicode].map((source) => new RegExp(source, 'gu'))
  const boundaries = { v4: patterns(specials), 'v4.1': patterns(specials41) }
  return { bytes, merges, boundaries }
}
let vocabulary: ReturnType<typeof loadVocabulary> | undefined

// Use an ordered queue only for long, diverse fragments. A queue entry packs
// (rank, left offset). Stale neighbors are discarded at removal time.
function countLongPiece(ids: Uint32Array, merges: Map<number, number>) {
  const size = ids.length
  const previous = new Int32Array(size)
  const next = new Int32Array(size)
  const heap: number[] = []
  function enqueue(at: number) {
    if (at < 0 || next[at]! >= size) return
    const rank = merges.get(pairKey(ids[at]!, ids[next[at]!]!))
    if (!rank) return
    let pos = heap.length
    const value = rank * size + at
    while (pos > 0) {
      const parent = (pos - 1) >> 1
      if (heap[parent]! <= value) break
      heap[pos] = heap[parent]!
      pos = parent
    }
    heap[pos] = value
  }
  let count = size
  for (let i = 0; i < size; i++) {
    previous[i] = i - 1
    next[i] = i + 1
    enqueue(i)
  }
  while (heap.length) {
    const top = heap[0]!
    const last = heap.pop()!
    if (heap.length) {
      let pos = 0
      while (pos * 2 + 1 < heap.length) {
        let child = pos * 2 + 1
        if (child + 1 < heap.length && heap[child + 1]! < heap[child]!) child++
        if (heap[child]! >= last) break
        heap[pos] = heap[child]!
        pos = child
      }
      heap[pos] = last
    }
    const i = top % size
    const right = next[i]!
    const rank = Math.floor(top / size)
    if (right >= size || merges.get(pairKey(ids[i]!, ids[right]!)) !== rank) continue
    ids[i] = rank
    next[i] = next[right]!
    if (next[i]! < size) previous[next[i]!] = i
    next[right] = size
    count--
    enqueue(previous[i]!)
    enqueue(i)
  }
  return count
}

function pieceLength(piece: string, { bytes, merges }: ReturnType<typeof loadVocabulary>) {
  const raw = Buffer.from(piece)
  if (raw.length <= 1) return raw.length
  const ids = Uint32Array.from(raw, (b) => bytes[b]!)
  let end = ids.length
  // Merge all occurrences of the lowest rank from the left. This also
  // handles long homogeneous padding without allocating one heap item per byte.
  for (let pass = 0; end > 1; pass++) {
    if (pass >= 4 && end > 96) return countLongPiece(ids.subarray(0, end), merges)
    let best = Infinity
    let key = 0
    for (let i = 1; i < end; i++) {
      const pair = pairKey(ids[i - 1]!, ids[i]!)
      const rank = merges.get(pair)
      if (rank !== undefined && rank < best) {
        best = rank
        key = pair
      }
    }
    if (best === Infinity) break
    let write = 0
    for (let i = 0; i < end; i++) {
      if (i + 1 < end && pairKey(ids[i]!, ids[i + 1]!) === key) {
        ids[write++] = best
        i++
      } else ids[write++] = ids[i]!
    }
    end = write
  }
  return end
}

export type V4Encoding = 'v4' | 'v4.1'

/** Text tokens only. No BOS, prompt templates, chat framing, or billing assumptions. */
export function countV4Text(text: string, encoding: V4Encoding = 'v4'): number {
  const model = (vocabulary ??= loadVocabulary())
  // Reuse repeated identifiers only within a measurement. Never cache prompt text across requests.
  const seen = new Map<string, number>()
  function count(value: string, stage: number): number {
    const pattern = model.boundaries[encoding][stage]
    if (!pattern) {
      const known = seen.get(value)
      if (known !== undefined) return known
      const length = pieceLength(value, model)
      if (value.length <= 128 && seen.size < 4096) seen.set(value, length)
      return length
    }
    let sum = 0
    let offset = 0
    for (const match of value.matchAll(pattern)) {
      const start = match.index!
      if (start > offset) sum += count(value.slice(offset, start), stage + 1)
      sum += stage === 0 ? 1 : count(match[0], stage + 1)
      offset = start + match[0].length
    }
    if (offset < value.length) sum += count(value.slice(offset), stage + 1)
    return sum
  }
  return count(text, 0)
}
