import { describe, expect, test } from "vitest";
import { classifyIbanForBankLookup } from "@/lib/bank/iban-bank-code";

describe("classifyIbanForBankLookup", () => {
  test("a valid German IBAN yields its Bankleitzahl (characters 5-12)", () => {
    expect(classifyIbanForBankLookup("DE89370400440532013000")).toEqual({ kind: "german", bankCode: "37040044" });
    expect(classifyIbanForBankLookup(" de89 3704 0044 0532 0130 00 ")).toEqual({ kind: "german", bankCode: "37040044" });
  });

  test("a valid IBAN of another country is foreign", () => {
    expect(classifyIbanForBankLookup("GB29NWBK60161331926819")).toEqual({ kind: "foreign" });
    expect(classifyIbanForBankLookup("FR1420041010050500013M02606")).toEqual({ kind: "foreign" });
  });

  test.each([["" ], ["DE89"], ["DE89370400440532013001"], [null], [undefined]])("%j is invalid", (value) => {
    expect(classifyIbanForBankLookup(value as string | null | undefined)).toEqual({ kind: "invalid" });
  });

  test("the account number never influences the classification", () => {
    expect(classifyIbanForBankLookup("DE62370400440532013001")).toEqual({ kind: "german", bankCode: "37040044" });
  });
});
