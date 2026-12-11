export function firstFreeChildCode(parentCode: string, accounts: readonly { code: string }[]): string {
  const occupied = new Set(accounts.map(({ code }) => code));
  let suffix = 1;
  const code = () => `${parentCode}-${String(suffix).padStart(2, '0')}`;
  while (occupied.has(code())) suffix++;
  return code();
}
