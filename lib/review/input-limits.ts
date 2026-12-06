export const COMPLETE_REVIEW_DIFF_LIMITS = {
  fullChars: 512 * 1024,
  fullBytes: 1024 * 1024,
  compactChars: 288 * 1024,
  compactBytes: 512 * 1024,
} as const

// Locked metadata and five bounded verification summaries share this reserve.
// The complete rendered prompt must still pass both final size checks.
export const COMPLETE_FINAL_REVIEW_PROMPT_LIMITS = {
  characters: COMPLETE_REVIEW_DIFF_LIMITS.compactChars + 16 * 1024,
  utf8Bytes: COMPLETE_REVIEW_DIFF_LIMITS.compactBytes,
} as const
