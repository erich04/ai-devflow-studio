export function persistedOutputTag(content: string) {
  const match = /<persisted-output path="\.devflow-output\/[a-f0-9]{64}\/[a-f0-9]{64}\.txt" bytes="\d+" sha256="[a-f0-9]{64}" \/>$/u
  if (content.startsWith('{"historyTool":')) {
    try {
      const ref: unknown = JSON.parse(content).persistedOutput
      if (typeof ref === 'string') return ref.match(match)?.[0]
    } catch { /* A tool can return arbitrary text. */ }
  }
  return content.match(match)?.[0]
}
