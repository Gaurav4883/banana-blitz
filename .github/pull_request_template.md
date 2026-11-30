## What this changes

<!-- One or two sentences. Link the feature or bug. -->

## Why

<!-- The reason, and any alternative you rejected. -->

## How I tested it

- [ ] `pnpm --filter backend test` passes (CI runs it too)
- [ ] `pnpm --filter frontend lint` passes (CI runs it too)
- [ ] Checked by hand in the browser: <!-- what you clicked -->

## Review checklist

- [ ] Every new route checks who the caller is (401) and what they may do (403)
- [ ] Input from the browser is validated on the server
- [ ] No secrets, solutions, emails or password hashes are sent to the browser
- [ ] New database changes have a Prisma migration
- [ ] AI-assisted code is marked with an `AI-assisted (Claude, Anthropic)` comment
- [ ] Docs updated if the behaviour changed
