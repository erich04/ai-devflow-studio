// Offline build step. See apps/desktop/electron/tokenizers/README.md for pinned upstream inputs.
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { brotliCompressSync, constants } from 'node:zlib'

const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const source = readFileSync(process.argv[2])
const license = readFileSync(process.argv[3])
assert.equal(sha256(source), '8f9f37ca37fdc4f5fd36d5cf4d3b0e8392edb4e894fd10cc0d70b4957c8633cf')
assert.equal(sha256(license), 'f2c6c602815669d292889e5be8c802f2ed950653b77999b1584e8e6aed25d040')
const { model, added_tokens, pre_tokenizer } = JSON.parse(source)
const { vocab, merges } = model
// In this ByteLevel alphabet every byte outside the printable ranges is
// represented by a unique code point starting at U+0100.
let next = 256
const bytes = Array.from({ length: 256 }, (_, b) => {
  const direct = (b >= 33 && b < 127) || (b >= 161 && b <= 172) || b >= 174
  const id = vocab[String.fromCharCode(direct ? b : next++)]
  assert.ok(id >= 3 && id < 259)
  return id
})
assert.equal(new Set(bytes).size, bytes.length)
const pairs = merges.flatMap((pair, rank) => {
  const [left, right] = pair.split(' ')
  const id = 259 + rank
  assert.equal(vocab[left + right], id)
  assert.ok(vocab[left] < id && vocab[right] < id && id < 131072)
  return [vocab[left], vocab[right]]
})
const specials = added_tokens.map((token) => token.content)
const splits = pre_tokenizer.pretokenizers.slice(0, 3).map((split) => split.pattern.Regex)
const update = readFileSync(process.argv[4])
assert.equal(sha256(update), 'c90dfa01249db1be4245780a052ede752e1361c612ac6d08e2bdada7d599476b')
const v41 = JSON.parse(update)
assert.deepEqual(v41.model, model)
assert.deepEqual(v41.pre_tokenizer, pre_tokenizer)
const specials41 = v41.added_tokens.map((token) => token.content)
const raw = JSON.stringify({ bytes, pairs, specials, specials41, splits })
const dest = new URL('../apps/desktop/electron/tokenizers/', import.meta.url)
writeFileSync(
  new URL('deepseek-v4.bpe.br', dest),
  brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 8 } }),
)
writeFileSync(new URL('deepseek-v4.LICENSE.txt', dest), license.toString('utf8').replaceAll('\r\n', '\n').trim() + '\n')
console.log('Decompressed SHA-256', sha256(raw))
