# DeepSeek native text metering

`deepseek-v4.bpe.br` contains the ByteLevel alphabet, ranked BPE pairs, pre-tokenization patterns and separate special-token sets for two text formats. These data are distributed under the [upstream MIT license](deepseek-v4.LICENSE.txt). No tokenizer, model code or network access is installed at run time.

| Text format | Pinned sources |
| --- | --- |
| V4 | [Flash](https://huggingface.co/deepseek-ai/DeepSeek-V4-Flash/tree/60d8d70770c6776ff598c94bb586a859a38244f1), [Pro](https://huggingface.co/deepseek-ai/DeepSeek-V4-Pro/tree/b5968e9190ef611bbf34a7229255be88a0e937c1) |
| V4.1 | [Flash](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash/tree/314113f8a7dadb388215396ba5fbee2c610a04d6) |

## Rebuild from the repository root

Download `tokenizer.json` from each Flash revision and `LICENSE` from V4. Save the files locally in the order shown below. Use Node 24. The script checks all three SHA-256 digests and confirms that the normal vocabulary and pre-tokenizer are identical. The run-time check hashes the decompressed data because Brotli versions can differ.

```sh
node scripts/compile-v4-tokenizer.mjs /path/to/v4/tokenizer.json /path/to/v4/LICENSE /path/to/v41/tokenizer.json
corepack pnpm exec vitest run apps/desktop/electron/deepseek-v4
node --import tsx scripts/check-native-token-meter.mts
```

## Measurement boundary

The [V4](https://huggingface.co/deepseek-ai/DeepSeek-V4-Flash/blob/60d8d70770c6776ff598c94bb586a859a38244f1/encoding/encoding_dsv4.py) and [V4.1](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash/blob/314113f8a7dadb388215396ba5fbee2c610a04d6/encoding/encoding.py) reference encoders define the chat format. Reference counts use Python `tokenizers==0.22.1`. For each fixed test string, compare `len(Tokenizer.from_file(path).encode(text).ids)` with `countV4Text`. The empty tool instruction costs 221 and 211 tokens respectively. V4 max effort adds 79, and V4.1 numeric thinking adds 25. The shipped implementation renders the native text and tool subset and measures it by sections. The estimate can differ at joins, for numbers, Unicode versions or server-side template changes. It has no image support.

The [model list](https://api-docs.deepseek.com/quick_start/pricing/) associates `deepseek-flash` with V4.1 at validation time. Only a recognized provider policy opts into this format. Recalibrate when a model alias changes. [Provider usage](https://api-docs.deepseek.com/quick_start/token_usage/) remains authoritative.

The command above is offline. To repeat the [nine synthetic samples](../../../../docs/validation/2026-12-12-runtime-evidence/token-calibration.json) against the official service, use `--live` **only with an approved budget** and pass `DEEPSEEK_API_KEY` through the environment. It sends at most nine requests with at most 48 KiB of cumulative JSON and 16 output tokens per request, follows no redirects and runs no tools. Output contains counts only. At validation time eight estimates matched the API and the full read-only schema was low by one. This small calibration does not bound errors on other inputs.
