/** Every asset the simulation knows. Mirrors the `assets` table. */
export const ASSETS = {
  CAD: { name: 'Canadian dollars', kind: 'cash', decimals: 2 },
  ALDR: { name: 'Alder Rail', kind: 'share', decimals: 4 },
  BRCH: { name: 'Birch Energy', kind: 'share', decimals: 4 },
  CEDR: { name: 'Cedar Index Fund', kind: 'share', decimals: 4 },
  DOGW: { name: 'Dogwood Foods', kind: 'share', decimals: 4 },
} as const

export type Asset = keyof typeof ASSETS

/** Turns an integer amount into text without going through a float: 123456n CAD -> "1,234.56". */
export function formatAmount(amount: bigint, asset: Asset): string {
  const { kind, decimals } = ASSETS[asset]
  const digits = (amount < 0n ? -amount : amount).toString().padStart(decimals + 1, '0')
  const whole = digits.slice(0, -decimals).replace(/\B(?=(\d{3})+$)/g, ',')
  let fraction = digits.slice(-decimals)
  if (kind === 'share') fraction = fraction.replace(/0+$/, '')
  return (amount < 0n ? '-' : '') + whole + (fraction && `.${fraction}`)
}

/** Same, with the unit: "$1,234.56" or "12.5 ALDR shares". */
export function describeAmount(amount: bigint, asset: Asset): string {
  const text = formatAmount(amount, asset)
  return ASSETS[asset].kind === 'cash' ? `$${text}` : `${text} ${asset} shares`
}
