// Pure summarizers for scripts/belehrungen/zvoove-pe-destination-check.mjs. They turn a zvoove response into a
// structure report that carries NO personal data: field names, types, counts, years, id echoes as booleans,
// short upper-case codes (such as a Kontakt type) and document-group names. Free text (subjects, contents,
// names, file names) is counted, never copied.

const CODE = /^[A-Z]{1,4}$/;

export function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/** field name -> the set of JSON types seen across the items. */
export function fieldTypes(items) {
  const seen = new Map();
  for (const item of items) {
    if (item === null || typeof item !== "object") continue;
    for (const [key, value] of Object.entries(item)) {
      if (!seen.has(key)) seen.set(key, new Set());
      seen.get(key).add(typeOf(value));
    }
  }
  return Object.fromEntries([...seen].map(([key, types]) => [key, [...types].sort().join("|")]));
}

function countBy(values) {
  const counts = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

/** Short upper-case codes are reported as themselves, anything else as one "other (free text)" bucket. */
export function subjectBuckets(items) {
  return countBy(items.map((item) => (typeof item?.subject === "string" && CODE.test(item.subject) ? item.subject : "other (free text)")));
}

function years(items) {
  const found = items
    .map((item) => (typeof item?.createdAt === "string" ? /(\d{4})/.exec(item.createdAt)?.[1] : undefined))
    .filter(Boolean)
    .sort();
  return found.length ? { first: found[0], last: found[found.length - 1] } : null;
}

export function summarizeEmployeeContacts(status, body) {
  if (status !== 200 || !Array.isArray(body)) return { httpStatus: status, usable: false, shape: typeOf(body) };
  return {
    httpStatus: status,
    usable: true,
    count: body.length,
    fields: fieldTypes(body),
    // The documented response has no contact type, no category and no file list: only subject, card, direction...
    hasTypeCategoryOrFileField: body.some((item) => item && Object.keys(item).some((key) => /type|categor|file/i.test(key))),
    subjects: subjectBuckets(body),
    completed: countBy(body.map((item) => String(item?.completed))),
    withContent: body.filter((item) => typeof item?.content === "string" && item.content.length > 0).length,
    createdYears: years(body),
  };
}

export function summarizeCandidateOverview(status, body, requestedId) {
  if (status !== 200 || !Array.isArray(body)) return { httpStatus: status, usable: false, shape: typeOf(body) };
  return {
    httpStatus: status,
    usable: true,
    count: body.length,
    fields: fieldTypes(body),
    // Whether the record echoes the requested id as ITS candidate id. This is not an identity check.
    candidateIdEchoesRequest: body.length === 0 ? null : body.every((item) => String(item?.candidateId) === String(requestedId)),
    subjects: subjectBuckets(body),
    completed: countBy(body.map((item) => String(item?.completed))),
    createdYears: years(body),
  };
}

export function summarizeEmployeeDocuments(status, body, requestedId) {
  const data = body && typeof body === "object" && Array.isArray(body.data) ? body.data : null;
  if (status !== 200 || !data) return { httpStatus: status, usable: false, shape: typeOf(body) };
  const extensions = data.map((item) => {
    const name = typeof item?.fileName === "string" ? item.fileName : "";
    const match = /\.([A-Za-z0-9]{1,5})$/.exec(name);
    return match ? match[1].toLowerCase() : "none";
  });
  return {
    httpStatus: status,
    usable: true,
    pageRecords: data.length,
    totalRecords: body.metadata?.totalRecords ?? null,
    totalPages: body.metadata?.totalPages ?? null,
    fields: fieldTypes(data),
    employeeIdEchoesRequest: data.length === 0 ? null : data.every((item) => String(item?.employeeId) === String(requestedId)),
    withContactIdPair: data.filter((item) => Number.isInteger(item?.contactId) && Number.isInteger(item?.contactDbId)).length,
    // Document-group names are tenant configuration (e.g. a document type), not personal data.
    documentGroups: countBy(data.map((item) => (typeof item?.documentGroupName === "string" ? item.documentGroupName : "(none)"))),
    fileExtensions: countBy(extensions),
    createdYears: years(data),
  };
}
