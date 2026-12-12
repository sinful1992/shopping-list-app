/**
 * One way to show money: "£5.50", "-£0.75". Every amount in the app is GBP
 * (the receipt OCR stores the ISO code "GBP" in `currency`, which is why some
 * screens used to print "GBP5.50"), so the symbol is fixed here rather than
 * read from data.
 *
 * Non-finite input (NaN from a bad parse, Infinity from a divide by zero,
 * text that isn't a number) shows as "£0.00" instead of "£NaN". A value that rounds to zero is never
 * shown as "-£0.00".
 */
export function formatGBP(value: number): string {
  // A number stored as text ("50", from an older client or a hand edit in the
  // database) printed fine before as `£${budget}`; it still does.
  const n = typeof value === 'string' && (value as string).trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) return '£0.00';
  // toPrecision first: 1.005 * 100 is 100.49999999999999 in binary floats,
  // which would round a price that reads as 1.005 down to £1.00.
  const pennies = Math.round(Number((Math.abs(n) * 100).toPrecision(12)));
  const text = `£${(pennies / 100).toFixed(2)}`;
  return n < 0 && pennies > 0 ? `-${text}` : text;
}
