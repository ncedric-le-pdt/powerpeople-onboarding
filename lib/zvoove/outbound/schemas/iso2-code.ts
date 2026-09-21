import { z } from "zod";

// The Zvoove API's own closed country-code enum (Ticket T9.2 fix round),
// verified exhaustively against the OpenAPI contract's `Iso2Code` /
// `Country` schemas — confirmed identical (same 221 codes) across both
// names, so this single list is shared by every update-request country
// field (address.countryCode, citizenshipCountryCode, birthCountryCode)
// on both the candidate and employee contracts, rather than duplicating
// ~200 literals per file.
//
// Deliberately kept separate from PowerPeople's own country catalog
// (lib/data/country-utils.ts) — that catalog maps a stored German
// country NAME to a code via exact-match lookup; this enum is the
// downstream validation that the resulting code is one Zvoove itself
// actually accepts. The two are conceptually different closed sets that
// happen to overlap heavily, not the same list under two names.
export const ZVOOVE_ISO2_CODES = [
  "DE", "AL", "BA", "AD", "BE", "BG", "DK", "EE", "FI", "FR", "HR", "SI",
  "GR", "IE", "IS", "IT", "LV", "ME", "LI", "LT", "LU", "MK", "MT", "MD",
  "MC", "NL", "NO", "AT", "PL", "PT", "RO", "SK", "SM", "SE", "CH", "RU",
  "ES", "TR", "CZ", "HU", "UA", "VA", "GB", "BY", "RS", "CY", "GI", "DZ",
  "AO", "ER", "ET", "LS", "BW", "BJ", "DJ", "CI", "NG", "ZW", "GA", "GM",
  "GH", "MR", "CV", "KE", "KM", "CG", "CD", "LR", "LY", "MG", "ML", "MA",
  "MU", "MZ", "NE", "MW", "ZM", "BF", "GW", "GN", "CM", "ZA", "RW", "NA",
  "SN", "SC", "SL", "SO", "GQ", "SZ", "TZ", "TG", "TD", "TN", "UG", "EG",
  "CF", "BI", "SH", "YT", "AG", "BB", "AR", "BS", "BO", "BR", "GY", "BZ",
  "CL", "DM", "CR", "DO", "EC", "SV", "GD", "GT", "HT", "HN", "CA", "CO",
  "CU", "MX", "NI", "JM", "PA", "PY", "PE", "SR", "UY", "LC", "VE", "US",
  "VC", "KN", "TT", "AI", "VI", "YE", "AM", "AF", "BH", "AZ", "BT", "MM",
  "BN", "GE", "LK", "VN", "KP", "IN", "ID", "IQ", "IR", "IL", "JP", "KZ",
  "JO", "KH", "QA", "KW", "LA", "KG", "LB", "MV", "OM", "MN", "NP", "PS",
  "BD", "PK", "PH", "KR", "AE", "TJ", "TM", "SA", "SG", "SY", "TH", "UZ",
  "CN", "MY", "TL", "HK", "MO", "AU", "SB", "MP", "FJ", "KI", "NR", "VU",
  "NZ", "PW", "PG", "TV", "TO", "WS", "MH", "FM", "PN", "IM", "RE", "KY",
  "MS", "TC", "GP", "MQ", "AN", "PR", "PM", "GU", "NC", "TK", "FO", "AQ",
  "BM", "VG", "FK", "GL", "PF",
] as const;

export type ZvooveIso2Code = (typeof ZVOOVE_ISO2_CODES)[number];

export const zvooveIso2CodeSchema = z.enum(ZVOOVE_ISO2_CODES);
