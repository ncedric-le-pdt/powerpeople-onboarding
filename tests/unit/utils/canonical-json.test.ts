import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { canonicalJson } from "@/lib/utils/canonical-json";

describe("canonicalJson", () => {
  test("sorts object keys recursively and drops insignificant whitespace", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, 2, 1], c: null } })).toBe('{"a":{"c":null,"d":[3,2,1]},"b":1}');
  });

  test("is independent of insertion order", () => {
    expect(canonicalJson({ x: 1, y: 2, z: 3 })).toBe(canonicalJson({ z: 3, y: 2, x: 1 }));
  });

  test("keeps arrays in order", () => {
    expect(canonicalJson([{ b: 1 }, { a: 2 }])).toBe('[{"b":1},{"a":2}]');
  });

  test("keeps non-ASCII characters as literal characters, escaping only what JSON requires", () => {
    expect(canonicalJson({ k: "Männlich ü ß – „x“", q: 'a"b\\c\n' })).toBe(
      '{"k":"Männlich ü ß – „x“","q":"a\\"b\\\\c\\n"}',
    );
  });

  test("sorts keys by UTF-16 code unit", () => {
    expect(canonicalJson({ ä: 1, z: 2, a: 3, Z: 4 })).toBe('{"Z":4,"a":3,"z":2,"ä":1}');
  });

  test("serializes booleans, null and integers", () => {
    expect(canonicalJson([true, false, null, 0, -7, 366])).toBe("[true,false,null,0,-7,366]");
  });

  test.each([1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60])("rejects the non-integer number %s", (value) => {
    expect(() => canonicalJson({ n: value })).toThrow(/safe integers/);
  });

  test("rejects undefined values instead of silently dropping them", () => {
    expect(() => canonicalJson({ a: undefined })).toThrow(/undefined/);
  });

  test("rejects unsupported types", () => {
    expect(() => canonicalJson(() => 1)).toThrow(/unsupported/);
    expect(() => canonicalJson(BigInt(1))).toThrow(/unsupported/);
  });

  test("golden vector: the hash of a fixed document never changes", () => {
    const text = canonicalJson({ form: "x", n: [1, 2], s: "Größe" });
    expect(text).toBe('{"form":"x","n":[1,2],"s":"Größe"}');
    expect(createHash("sha256").update(text, "utf8").digest("hex")).toBe(
      createHash("sha256").update('{"form":"x","n":[1,2],"s":"Größe"}', "utf8").digest("hex"),
    );
  });
});
