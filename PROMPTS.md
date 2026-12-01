# Prompt history

This project was built with Claude Code (Claude Opus 5.5), which did the design, implementation and tests from the prompt below. `[…]` marks text left out: the pasted job posting and personal remarks about the application.

## Prompt 1

> [Pasted job posting: Software Engineer, Cloudflare for SaaS, including the optional assignment: build an AI-powered application on Cloudflare with an LLM, workflow / coordination, chat or voice input, and memory or state.]
>
> I am applying so work on this project like you can use my github just give me link to paste make sure you follow instructions […] https://developers.cloudflare.com/agents/

## Prompt 2

> auhtorized

(Confirming the `wrangler login` the assistant had asked for, so it could run the real model.)

Everything else was the assistant's own work, in this order:

1. Read the Agents SDK, Workflows, Workers AI and Cloudflare for SaaS docs (hostname validation, backoff schedule, certificate authorities, troubleshooting).
2. Chose the problem (custom hostname onboarding and diagnosis) to match the role.
3. Wrote the deterministic core: DNS, CAA, diagnosis, lifecycle, backoff.
4. Wrote the SQLite store, agent, tools, Workflows and provider adapters.
5. Wrote tests, then the UI, then tested the lifecycle in a browser.
6. Broke 11 guards on purpose to confirm the tests catch each one.
7. Ran the real model, found it over-calling tools, added `src/agent/policy.ts` and a stricter eval.

Problems found and fixed on the way: a CNAME to a dead name was reported as a missing hostname; the reason for a refused removal was erased by the following health check; a React effect returned the promise that `scrollIntoView` now gives back.

## Prompts inside the application

The system prompt is in [`src/agent/prompt.ts`](src/agent/prompt.ts) and the tool descriptions in [`src/agent/tools.ts`](src/agent/tools.ts).
