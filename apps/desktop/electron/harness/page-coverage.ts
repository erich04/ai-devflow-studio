export type PageRange = { start: number; next: number | null }

// The caller checks identity, visibility and page bounds before adding a
// range. A terminal page completes the read only when all earlier gaps close.
export function firstUnread(parts: PageRange[], origin: 0 | 1): number | null {
  let position: number = origin
  for (const { start, next } of parts.sort((a, b) => a.start - b.start)) {
    if (start > position) break
    if (next === null) return null
    position = Math.max(position, next)
  }
  return position
}
