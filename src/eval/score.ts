export type Label = { type: string; asset: string | null }

export type Score = {
  correct: Label[]                          // right type, right asset
  misclassified: { fault: Label; as: Label }[] // noticed on the right asset, wrong type
  missed: Label[]
  falseAlarms: Label[]                      // breaks that match no fault
}

/** Pairs the faults that were injected with the breaks that were raised, one to one. */
export function score(faults: Label[], breaks: Label[]): Score {
  const unmatched = [...breaks]
  const take = (matches: (b: Label) => boolean) => {
    const i = unmatched.findIndex(matches)
    return i < 0 ? undefined : unmatched.splice(i, 1)[0]
  }

  const correct: Label[] = []
  const rest: Label[] = []
  for (const fault of faults) {
    const hit = take((b) => b.type === fault.type && b.asset === fault.asset)
    ;(hit ? correct : rest).push(fault)
  }
  const misclassified: Score['misclassified'] = []
  const missed: Label[] = []
  for (const fault of rest) {
    const as = take((b) => b.asset !== null && b.asset === fault.asset)
    if (as) misclassified.push({ fault, as })
    else missed.push(fault)
  }
  return { correct, misclassified, missed, falseAlarms: unmatched }
}
