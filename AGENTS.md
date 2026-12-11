# AGENTS.md

This directory is published as [pullfrog/pullfrog](https://github.com/pullfrog/pullfrog), a read-only mirror of `action/` in Pullfrog's private monorepo. Every change lands upstream and syncs here within minutes, so this repo takes no pull requests, and the upstream automation (CI, the model-bump cron, the release jobs) is not in this repo's `.github/`. A workflow missing here is not missing.

## Requests for a newly released model

An issue asking for a new model generation (a new GPT, Claude, Gemini or open-weight release) is routine. Answer it; don't plan an edit to `models.ts`.

- Every alias tracks the newest model in its family. None is held on an old one.
- An upstream cron scans models.dev every 30 minutes and bumps each route once that route's catalog lists the new model. A merged bump reaches runs at the next server deploy, with no new action release, because runs resolve models with the server's registry.
- Routes move separately. The direct provider and OpenCode Zen routes usually move first; Pullfrog Router (OpenRouter) and Vercel AI Gateway follow once models.dev lists the model under them.
- A Claude model that needs a newer Claude Code waits for the release that bumps that pin. An OpenAI model the bundled Codex doesn't list yet runs on OpenCode in the meantime.

Before replying, read the alias in `models.ts` on `main`. If it already resolves to the new model, say it's live and nothing in the workflow needs to change. If not, say which catalogs list it today (models.dev, `https://opencode.ai/zen/v1/models`, `https://openrouter.ai/api/v1/models`) and that the bump is automatic. Someone using their own provider key can run it now by setting `PULLFROG_MODEL` to the provider's id, such as `openai/gpt-6.3-astra`, once models.dev lists it.
