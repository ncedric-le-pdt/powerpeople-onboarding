// Pure checks behind scripts/belehrungen/preflight.mjs (no I/O, unit tested).
// Each check returns { name, status: 'PASS' | 'FAIL' | 'INFO', detail }.
// INFO never blocks. Nothing here reads or prints a secret value.

const TRAININGS = ["sicherheit", "folgebelehrung"];
const pass = (name, detail) => ({ name, status: "PASS", detail });
const fail = (name, detail) => ({ name, status: "FAIL", detail });
const info = (name, detail) => ({ name, status: "INFO", detail });

function isUrl(value, { httpsOnly = false } = {}) {
  try {
    const url = new URL(value);
    return httpsOnly ? url.protocol === "https:" : url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

export function checkEnv(env) {
  const results = [];
  const set = (key) => (env[key] ?? "").trim() !== "";

  const appUrl = (env.NEXT_PUBLIC_APP_URL ?? "").trim();
  results.push(
    isUrl(appUrl, { httpsOnly: true }) && !/[/?#]$/.test(appUrl) && new URL(appUrl).pathname === "/"
      ? pass("env NEXT_PUBLIC_APP_URL", "https origin without path")
      : fail("env NEXT_PUBLIC_APP_URL", "must be an https origin without path or trailing slash (invitation links and secure cookies depend on it)"),
  );

  const supabaseUrl = (env.SUPABASE_INTERNAL_URL || env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  results.push(
    isUrl(supabaseUrl)
      ? pass("env Supabase URL", "SUPABASE_INTERNAL_URL / NEXT_PUBLIC_SUPABASE_URL is a valid URL")
      : fail("env Supabase URL", "SUPABASE_INTERNAL_URL or NEXT_PUBLIC_SUPABASE_URL missing or not a URL"),
  );

  results.push(set("SUPABASE_SECRET_KEY") ? pass("env SUPABASE_SECRET_KEY", "present") : fail("env SUPABASE_SECRET_KEY", "missing"));

  const from = (env.RECOVERY_EMAIL_FROM ?? "").trim();
  results.push(
    /^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(from)
      ? pass("env RECOVERY_EMAIL_FROM", "sender address present")
      : fail("env RECOVERY_EMAIL_FROM", "missing or not an email address (invitation sender)"),
  );

  const mode = (env.BELEHRUNGEN_SEND_MODE ?? "").trim().toLowerCase();
  if (mode === "" || ["off", "preview", "live"].includes(mode)) {
    results.push(info("env BELEHRUNGEN_SEND_MODE", `${mode || "(unset)"} (resolves to off unless preview, or live with both locks open)`));
  } else {
    results.push(fail("env BELEHRUNGEN_SEND_MODE", "unknown value (anything but preview/live resolves to off)"));
  }

  for (const [key, min, max] of [
    ["BELEHRUNGEN_INVITATION_TTL_DAYS", 1, 60],
    ["BELEHRUNGEN_RESEND_COOLDOWN_MINUTES", 0, 1440],
    ["BELEHRUNGEN_HOURLY_SEND_LIMIT", 1, 5000],
  ]) {
    const raw = (env[key] ?? "").trim();
    if (raw === "") continue;
    const ok = /^\d{1,6}$/.test(raw) && Number(raw) >= min && Number(raw) <= max;
    results.push(ok ? pass(`env ${key}`, raw) : fail(`env ${key}`, `must be an integer ${min}–${max} (otherwise the default is silently used)`));
  }
  return results;
}

/** configSource = text of lib/belehrungen/config.ts; settings = belehrung_settings row or null. */
export function checkLocks(configSource, settings) {
  const match = /export const BELEHRUNGEN_LIVE_SENDING_UNLOCKED\s*=\s*(true|false)\s*;/.exec(configSource ?? "");
  const results = [];
  if (!match) results.push(fail("lock BELEHRUNGEN_LIVE_SENDING_UNLOCKED", "constant not found in lib/belehrungen/config.ts"));
  else results.push(info("lock BELEHRUNGEN_LIVE_SENDING_UNLOCKED", match[1] === "false" ? "false (closed)" : "TRUE (open)"));

  if (!settings) {
    results.push(fail("lock DB live_sending_enabled", "belehrung_settings row not readable"));
  } else {
    results.push(info("lock DB live_sending_enabled", settings.live_sending_enabled === false ? "false (closed)" : "TRUE (open)"));
    results.push(
      settings.automatic_invitations_enabled === false
        ? pass("automatic invitations", "automatic_invitations_enabled = false")
        : fail("automatic invitations", "automatic_invitations_enabled is not false"),
    );
  }
  return results;
}

/** probes: { table, ok, code }[] */
export function checkSchema(probes) {
  const missing = probes.filter((p) => !p.ok);
  return missing.length === 0
    ? pass("migrations / schema", `${probes.length} expected objects readable`)
    : fail("migrations / schema", `not readable (migration missing?): ${missing.map((p) => `${p.table}${p.code ? ` [${p.code}]` : ""}`).join(", ")}`);
}

/** sets: belehrung_question_sets rows. Question content itself is not API-readable. */
export function checkQuestionSets(sets) {
  return TRAININGS.map((training) => {
    const released = (sets ?? []).filter((s) => s.training === training && s.status === "released");
    return released.length === 1
      ? pass(`question set ${training}`, `version ${released[0].version} released`)
      : fail(`question set ${training}`, released.length === 0 ? "no released question set" : "more than one released set");
  });
}

/** videos: belehrung_videos rows; objects: { [training]: string[] } file names in the bucket. */
export function checkVideos(videos, objects) {
  return TRAININGS.map((training) => {
    const current = (videos ?? []).filter((v) => v.training === training && v.status === "released");
    if (current.length !== 1) return fail(`video ${training}`, "no registered released video (scripts/belehrungen/register-video.mjs)");
    const video = current[0];
    const names = objects?.[training];
    if (!names) return fail(`video ${training}`, `version ${video.version} registered, bucket not listable`);
    if (!names.includes(`${video.sha256}.mp4`)) return fail(`video ${training}`, `version ${video.version} registered but the file is missing in the bucket`);
    if (video.subtitle_path && !names.includes(`${video.sha256}.de.vtt`)) return fail(`video ${training}`, "subtitle file missing in the bucket");
    return pass(`video ${training}`, `version ${video.version}, ${video.duration_seconds}s${video.subtitle_path ? ", subtitles" : ""}`);
  });
}

/** text = saved output of deploy/nginx/verify-belehrungen-log-redaction.sh, ageMs = file age. */
export function checkNginx(text, ageMs, maxAgeMs = 24 * 3600 * 1000) {
  const name = "nginx log redaction";
  if (text == null) return fail(name, "no result file (run verify-belehrungen-log-redaction.sh on the server, pass --nginx-result <file>)");
  if (ageMs > maxAgeMs) return fail(name, "result file is older than 24h, re-run the verification");
  if (/^FAIL\b/m.test(text) || !/ALL CHECKS PASSED/.test(text)) return fail(name, "verification output does not show ALL CHECKS PASSED");
  return pass(name, "verification passed within 24h");
}

export function verdict(results) {
  return results.every((r) => r.status !== "FAIL");
}

export function renderTable(results) {
  const width = Math.max(...results.map((r) => r.name.length));
  const lines = results.map((r) => `${r.status.padEnd(4)}  ${r.name.padEnd(width)}  ${r.detail}`);
  const go = verdict(results);
  lines.push("", go ? "GO: all required checks passed (locks stay closed until explicitly opened)" : "NO-GO: fix the FAIL rows above");
  return lines.join("\n");
}
