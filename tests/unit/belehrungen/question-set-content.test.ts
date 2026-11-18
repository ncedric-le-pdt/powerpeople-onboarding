import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  correctLetters,
  validateQuestionSetContent,
} from "../../../scripts/belehrungen/question-set-content.mjs";

const read = (name: string) =>
  JSON.parse(readFileSync(`content/belehrungen/question-sets/${name}.v2.json`, "utf8")) as {
    training: string;
    version: number;
    format: string;
    questions: { prompt: string; options: { label: string; correct: boolean }[] }[];
  };

const MIGRATION = readFileSync("supabase/migrations/20261118090000_belehrungen_three_question_sets.sql", "utf8");

describe("reviewed questionnaire content (version 2)", () => {
  test.each([
    ["sicherheit", ["B", "C", "A"]],
    ["folgebelehrung", ["B", "A", "C"]],
  ])("%s: three questions, A/B/C, one correct answer each, with the approved answer key", (name, letters) => {
    const doc = read(name);
    expect(validateQuestionSetContent(doc)).toEqual([]);
    expect(doc).toMatchObject({ training: name, version: 2, format: "single_choice_3" });
    expect(doc.questions).toHaveLength(3);
    expect(correctLetters(doc)).toEqual(letters);
  });

  test("the approved question wording is exactly the source text", () => {
    expect(read("sicherheit").questions.map((q) => q.prompt)).toEqual([
      "Was tust du im Notfall?",
      "Wen informierst du sofort nach einem Arbeitsunfall oder Beinaheunfall?",
      "Du beginnst einen neuen Einsatz beim Kunden. Was ist richtig?",
    ]);
    expect(read("folgebelehrung").questions.map((q) => q.prompt)).toEqual([
      "Für wen gilt diese Belehrung?",
      "Welche Hygieneregel gilt bei der Arbeit mit Lebensmitteln?",
      "Du bemerkst eine gerötete, nässende Wunde an der Hand. Was tust du?",
    ]);
  });

  test("the migration releases exactly the reviewed content (no drift between file and migration)", () => {
    for (const name of ["sicherheit", "folgebelehrung"]) {
      const doc = read(name);
      expect(MIGRATION).toContain(`belehrung_release_question_set('${name}', ${doc.version}, '${doc.format}'`);
      for (const question of doc.questions) {
        expect(MIGRATION).toContain(JSON.stringify(question.prompt).slice(1, -1));
        for (const option of question.options) expect(MIGRATION).toContain(JSON.stringify(option.label).slice(1, -1));
      }
    }
  });
});

describe("validateQuestionSetContent", () => {
  const valid = () => structuredClone(read("sicherheit"));

  test("accepts the reviewed content", () => {
    expect(validateQuestionSetContent(valid())).toEqual([]);
  });

  test.each([
    ["two questions", (d: ReturnType<typeof valid>) => void d.questions.pop(), /exactly three questions/],
    ["two options", (d: ReturnType<typeof valid>) => void d.questions[0].options.pop(), /exactly three options/],
    ["two correct", (d: ReturnType<typeof valid>) => void (d.questions[0].options[0].correct = true), /exactly one option must be correct \(found 2\)/],
    ["none correct", (d: ReturnType<typeof valid>) => void (d.questions[1].options[2].correct = false), /exactly one option must be correct \(found 0\)/],
    ["legacy format", (d: ReturnType<typeof valid>) => void (d.format = "legacy_five_multi"), /format must be/],
    ["unknown training", (d: ReturnType<typeof valid>) => void (d.training = "x"), /training must be/],
    ["version 0", (d: ReturnType<typeof valid>) => void (d.version = 0), /version/],
    ["blank prompt", (d: ReturnType<typeof valid>) => void (d.questions[2].prompt = "  "), /prompt is required/],
    ["blank label", (d: ReturnType<typeof valid>) => void (d.questions[0].options[1].label = ""), /label is required/],
    ["duplicate options", (d: ReturnType<typeof valid>) => void (d.questions[0].options[0].label = d.questions[0].options[1].label), /must differ/],
  ])("rejects %s", (_name, mutate, pattern) => {
    const doc = valid();
    mutate(doc);
    expect(validateQuestionSetContent(doc).join("\n")).toMatch(pattern);
  });

  test("rejects non-objects", () => {
    expect(validateQuestionSetContent(null)).toHaveLength(1);
    expect(validateQuestionSetContent([])).toHaveLength(1);
  });
});

describe("BEL-P1 migration keeps the safety locks closed", () => {
  const CODE = MIGRATION.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");

  test("it never touches settings, live sending, invitations or answer-key grants", () => {
    expect(CODE).not.toMatch(/(update|insert\s+into|delete\s+from)\s+public\.belehrung_settings/i);
    expect(CODE).not.toMatch(/live_sending|automatic_invitations/i);
    expect(CODE).not.toMatch(/belehrung_invitation/i);
    expect(CODE).not.toMatch(/grant\s+(insert|update|delete|all)[^;]*\bto\s+(anon|authenticated|service_role)/i);
    expect(CODE).not.toMatch(/grant\s+select\s+on\s+public\.belehrung_(options|questions|portal_sessions)\b/i);
  });

  test("new functions are service_role-only and the helper is not callable at all", () => {
    for (const fn of ["belehrung_portal_get_questions(text, text)", "belehrung_release_question_set(text, integer, text, jsonb)"]) {
      expect(MIGRATION).toContain(`grant execute on function public.${fn} to service_role;`);
      expect(MIGRATION).toContain(`revoke all on function public.${fn} from anon;`);
      expect(MIGRATION).toContain(`revoke all on function public.${fn} from authenticated;`);
    }
    expect(MIGRATION).toContain("revoke all on function public.internal_belehrung_stage_questions(uuid) from service_role;");
  });

  test("the earlier migrations are not edited by this ticket (version 1 stays as deployed)", () => {
    const b3 = readFileSync("supabase/migrations/20261104090000_belehrungen_employee_portal.sql", "utf8");
    expect(b3).toContain("20) Seed: the two released questionnaires (version 1)");
    expect(b3).toContain("<> 5");
  });
});

describe("BEL-P1 playback-verification migration", () => {
  const PLAYBACK = readFileSync("supabase/migrations/20261119090000_belehrungen_verified_playback.sql", "utf8");
  const code = PLAYBACK.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");

  test("it only adds columns and replaces the event function: no grants, settings, invitations or deletes", () => {
    expect(code).not.toMatch(/\bgrant\b/i);
    expect(code).not.toMatch(/(update|insert\s+into|delete\s+from)\s+public\.belehrung_(settings|invitation)/i);
    expect(code).not.toMatch(/\bdrop\b|\btruncate\b/i);
    expect(code).toMatch(/alter table public\.belehrung_cycle_stages\s+add column verified_position_seconds/);
    expect(code).toMatch(/create or replace function public\.belehrung_portal_record_video_event/);
  });

  test("the ended event is only accepted from the verified frontier, never from the client claim alone", () => {
    expect(code).toContain("playback_incomplete");
    expect(code).toMatch(/ceil\(v_duration \* 0\.9\)/);
    expect(code).toMatch(/v_frontier < v_required/);
  });
});

describe("the grading response never carries the answer key", () => {
  const MIGRATION_CODE = MIGRATION.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");
  test("per question only the correctness of the submission and the selection are returned", () => {
    const grade = MIGRATION_CODE.slice(MIGRATION_CODE.indexOf("create or replace function public.belehrung_portal_grade"));
    const start = grade.indexOf("v_result := v_result");
    const result = grade.slice(start, grade.indexOf("end loop;", start));
    expect(result).toContain("'correct', v_q_correct");
    expect(result).toContain("'selected', to_jsonb(v_selected)");
    expect(result).not.toMatch(/is_correct|'options'|option_id/);
  });
});
