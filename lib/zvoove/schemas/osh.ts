import { z } from "zod";

// READ DTOs for the zvoove employee OSH (Arbeitssicherheit / Arbeitsmedizin) endpoints:
//   GET /temp-staffing-de/v1/employees/osh-catalog
//   GET /temp-staffing-de/v1/employees/{id}/osh
// Grounded in the OpenAPI schemas EmployeeOshCatalogEntryResponse and
// EmployeeOccupationalSafetyAndHealthResponse. Only the fields PowerPeople reads are modeled.

export const OSH_TYPES = ["safety", "health"] as const;
export type OshType = (typeof OSH_TYPES)[number];

// The API spells the enum "Safety" | "Health" (PERSSICH / PERSVORSORGE).
export const zvooveOshTypeSchema = z.enum(["Safety", "Health"]);
export type ZvooveOshType = z.infer<typeof zvooveOshTypeSchema>;

export function toZvooveOshType(type: OshType): ZvooveOshType {
  return type === "safety" ? "Safety" : "Health";
}

export function fromZvooveOshType(type: ZvooveOshType): OshType {
  return type === "Safety" ? "safety" : "health";
}

export const zvooveOshCatalogEntrySchema = z.object({
  key: z.string().nullable(),
  name: z.string().nullable(),
  oshType: zvooveOshTypeSchema.optional(),
});
export type ZvooveOshCatalogEntry = z.infer<typeof zvooveOshCatalogEntrySchema>;

export const zvooveOshCatalogSchema = z.array(zvooveOshCatalogEntrySchema);

export const zvooveEmployeeOshRecordSchema = z.object({
  oshType: zvooveOshTypeSchema,
  id: z.number().int(),
  key: z.string().nullable(),
  name: z.string().nullable().optional(),
  validFrom: z.string().nullable().optional(),
  validTo: z.string().nullable().optional(),
  reminder: z.boolean().nullable().optional(),
  notes: z.string().nullable().optional(),
});
export type ZvooveEmployeeOshRecord = z.infer<typeof zvooveEmployeeOshRecordSchema>;

export const zvooveEmployeeOshListSchema = z.array(zvooveEmployeeOshRecordSchema);
