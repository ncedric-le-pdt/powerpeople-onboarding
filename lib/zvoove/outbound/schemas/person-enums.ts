import { z } from "zod";

// The Zvoove API's own closed `Gender` and `MaritalStatus` enums, verified
// against the official Temp Staffing Germany OpenAPI contract
// (components.schemas.Gender / components.schemas.MaritalStatus) — shared
// by every candidate/employee request and response property that $refs
// them. The contract gives no per-value description for either enum, so
// PowerPeople only ever maps to a value whose meaning is unambiguous (see
// canonicalize.ts) — never to `Indefinite` or `Unknown`.
export const ZVOOVE_GENDERS = ["Male", "Female", "Diverse", "Indefinite"] as const;
export type ZvooveGender = (typeof ZVOOVE_GENDERS)[number];

export const ZVOOVE_MARITAL_STATUSES = ["NotMarried", "Married", "Unknown"] as const;
export type ZvooveMaritalStatus = (typeof ZVOOVE_MARITAL_STATUSES)[number];

export const zvooveMaritalStatusSchema = z.enum(ZVOOVE_MARITAL_STATUSES);
