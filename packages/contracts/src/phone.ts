import { parsePhoneNumberFromString } from "libphonenumber-js";

/**
 * Telefonni E.164 ga keltiradi. Mahalliy format (default region: UZ) va
 * KZ/KG/TJ/RU raqamlari qo'llab-quvvatlanadi. Yaroqsiz bo'lsa null.
 */
export const DEFAULT_PHONE_REGION = "UZ" as const;

export function normalizePhone(input: string): string | null {
  let raw = input.trim();
  // "8 90 123 45 67": UZ mahalliy formatida 8 trunk prefix sifatida keladi (10 raqam).
  const digits = raw.replace(/\D/g, "");
  if (!raw.startsWith("+") && digits.length === 10 && digits.startsWith("8")) {
    raw = "998" + digits.slice(1);
  }
  const parsed = parsePhoneNumberFromString(raw, {
    defaultCountry: DEFAULT_PHONE_REGION,
    extract: false,
  });
  if (!parsed || !parsed.isValid()) return null;
  return parsed.number; // E.164, masalan +998901234567
}
