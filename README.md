This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Testing & CI

Unit and component tests (`npm run test:unit`, `npm run test:components`)
need nothing beyond `npm ci`. The database/RPC integration suite and the
Playwright E2E suite additionally need a local Supabase stack — they
never run against the linked remote project.

**Local prerequisites:** Docker, the [Supabase CLI](https://supabase.com/docs/guides/cli),
and Node (see `.github/workflows/ci.yml` for the exact version this
project builds/tests with).

**One-time local setup:**

```bash
supabase start
supabase status
```

Copy the `API_URL`, `DB_URL`, `SECRET_KEY`, and `PUBLISHABLE_KEY` values
from `supabase status` into a gitignored `.env.test.local` following
the contract documented in `.env.example` (`TEST_SUPABASE_URL`,
`TEST_SUPABASE_ANON_KEY`, `TEST_SUPABASE_SERVICE_ROLE_KEY`,
`TEST_DATABASE_URL`, `TEST_ENVIRONMENT=true`). `tests/helpers/
environment.ts` refuses to run any database-touching test unless
`TEST_SUPABASE_URL` resolves to `localhost`/`127.0.0.1` — there is no
way to point it at a hosted project.

**Full local regression** (mirrors what CI runs, in one command):

```bash
supabase db reset
npm run test:all
```

**CI:** `.github/workflows/ci.yml` runs three independent jobs on every
pull request and push to `main` — `quality` (TypeScript, lint, unit,
component, build), `integration` (local Supabase RPC tests), and `e2e`
(Playwright against a fresh production build). Both database-backed
jobs start and reset their own throwaway local Supabase stack via
`scripts/ci/setup-local-supabase.sh`; no repository secret is used.

**Inspecting a failed E2E run:** open the failing workflow run on
GitHub → the `e2e` job → its `playwright-report` artifact. Download and
unzip it, then open `playwright-report/index.html` for the full HTML
report (screenshots, traces, and videos for whichever tests failed are
bundled under `test-results/` in the same artifact).

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.
