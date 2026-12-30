/** Every asset the simulation knows. Mirrors the `assets` table, plus a made-up fixed price per whole unit. */
export const ASSETS = {
  CAD: { name: 'Canadian dollars', kind: 'cash', unit: 'dollars', decimals: 2, priceCents: 100n },
  ALDR: { name: 'Alder Rail', kind: 'share', unit: 'shares', decimals: 4, priceCents: 8_240n },
  BRCH: { name: 'Birch Energy', kind: 'share', unit: 'shares', decimals: 4, priceCents: 3_615n },
  CEDR: { name: 'Cedar Index Fund', kind: 'share', unit: 'shares', decimals: 4, priceCents: 5_420n },
  DOGW: { name: 'Dogwood Foods', kind: 'share', unit: 'shares', decimals: 4, priceCents: 1_975n },
  ELMF: { name: 'Elm Growth Fund', kind: 'share', unit: 'units', decimals: 4, priceCents: 2_410n },
  FIRG: { name: 'Fir Term Deposit', kind: 'share', unit: 'units', decimals: 4, priceCents: 10_000n },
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
  return ASSETS[asset].kind === 'cash' ? `$${text}` : `${text} ${asset} ${ASSETS[asset].unit}`
}

/** What an amount is worth in cents, rounded up so that rounding never hides a cent. */
export function toCents(amount: bigint, asset: Asset): bigint {
  const { decimals, priceCents } = ASSETS[asset]
  const unit = 10n ** BigInt(decimals)
  return (amount * priceCents + unit - 1n) / unit
}

/** What a sale pays, in cents. Rounded down: a fraction of a cent cannot be paid out. */
export function saleValue(amount: bigint, asset: Asset): bigint {
  const { decimals, priceCents } = ASSETS[asset]
  return (amount * priceCents) / 10n ** BigInt(decimals)
}
