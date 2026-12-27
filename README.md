# Lexora AI

[Open Lexora AI](https://lexora--ai.vercel.app) · [Run locally](#run-locally) · [Pipeline](#pipeline)

Lexora gives students feedback on an essay and generates practice questions from the mistakes it finds. Teachers can submit **2–10 essays** together, compare recurring problems and ask questions about the class.

Built with Next.js 15 (App Router), React 19, TypeScript, Supabase Postgres, Groq and Zod.

## Run locally

Use Node.js 22 or newer with npm, a Groq API key and a Supabase project for development.

1. Install dependencies and copy the environment template.

   ```bash
   npm ci
   cp .env.example .env.local
   ```

2. Apply [0001_init.sql](supabase/migrations/0001_init.sql), then [0002_class_mode.sql](supabase/migrations/0002_class_mode.sql) in the Supabase SQL editor.
3. Set `GROQ_API_KEY`, `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` in `.env.local`. Keep these values server-side. The [database client](lib/server/db/client.ts) falls back to `SUPABASE_ANON_KEY` only if the service role variable is absent. An empty string does not trigger that fallback.
4. Run `npm run dev` and open [localhost:3000](http://localhost:3000). Try a fictional essay of **50–5,000 words**. For a class batch, open [the class page](http://localhost:3000/class).

Run `npm test` for automated tests, `npm run check` for TypeScript and `npm run build` for a production build. The tests simulate Groq and Supabase responses and need no credentials. The [Groq client](lib/server/ai/client.ts) defaults to `openai/gpt-oss-20b` and supports a `GROQ_MODEL` override.

## Pipeline

| Stage | When it runs | Result |
| --- | --- | --- |
| [1. Feedback](lib/server/ai/stage1-grade.ts) | For each valid essay | Overall feedback and categorized mistakes with excerpts |
| [2. Practice](lib/server/ai/stage2-questions.ts) | When at least one mistake survives validation | One local exercise for comma splices and a batched AI request for other categories present |
| [3. Answers](app/submissions/[id]/practice/actions.ts) | When a student answers | The server checks multiple choice against the stored key and asks Groq to review short responses. |
| [4. Class queries](lib/server/ai/stage4-class-query.ts) | When a teacher asks a question | A response based on aggregated counts, example excerpts and student summaries |

![Architecture](./public/asset/architecture.svg)

### How feedback becomes practice

The app maps [eight mistake categories](lib/types/db.ts) to question types. Grammar issues lead to multiple choice. Structure and argument issues lead to short responses. A period and a semicolon can both fix a comma splice. To avoid grading two valid fixes against a single answer key, the app asks which mark keeps both clauses in one sentence without a conjunction. It uses the first verified comma-splice excerpt and shuffles the correct answer into the options locally.

[Zod schemas](lib/server/ai/schemas.ts) validate the response structure. Stage 1 keeps a mistake only if its category is recognized and its nonblank quote appears verbatim in the submitted essay. Capitalization, punctuation and whitespace must match. Only these mistakes reach practice generation and storage. If none qualify, students still receive overall feedback and the app skips the practice request.

An exact match confirms the source of the quote. Stage 2 checks that multiple-choice questions have four distinct, nonblank choices and a valid answer index. Students should still review the explanations and answer keys for accuracy.

If Groq produces unusable JSON in Stage 1 or 2, or every practice question fails validation, the pipeline retries just that stage once. It never repeats the submission insert. A second failure marks the essay as failed. Dropping an unmatched quote is a normal result and does not trigger a retry.

### Persistence and sessions

The [submission pipeline](lib/server/ai/pipeline.ts) creates a pending row, runs the feedback and practice stages, then writes mistakes, questions and the final status in separate database requests. On failure it attempts to mark the submission as failed. Earlier writes can remain. Class mode runs the per-essay pipelines concurrently.

[Middleware](middleware.ts) creates or validates an anonymous session UUID and forwards it to the current request. [Database queries](lib/server/db/queries.ts) use that session to scope access. The practice page withholds answer notes and the answer key for unanswered questions.

## Scope

The app provides formative feedback without numeric grades. It accepts pasted text and uses anonymous browser sessions. Essays are stored in Supabase and sent to Groq for processing. Use sample text for demos.
