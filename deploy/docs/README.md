# Strata Docs on Cloudflare

The knowledge base ([apps/docs](../../apps/docs)) at [docs.strata.sehalsein.com](https://docs.strata.sehalsein.com), served as static files by the Worker `strata-docs`. The only code it runs is Ask's two routes under `/api/ask` ([apps/docs/worker.ts](../../apps/docs/worker.ts)).

## Search and Ask

Search (⌘K) finds guide sections by meaning, in the visitor's browser: the build splits every guide at its headings, embeds each section with a small static model ([potion-base-8M](https://huggingface.co/minishlab/potion-base-8M), MIT, pinned in [ask.ts](../../apps/docs/ask.ts)) and ships `/ask/model.bin` (about 8 MB) and `/ask/index.json`. A search takes about a millisecond; nothing goes to a server. The build downloads the model from Hugging Face once and keeps it in `node_modules/.cache`.

**Ask** writes a short answer from the sections the search found, with free models on [OpenRouter](https://openrouter.ai), and never a paid one:

- Every model in `ASK_MODELS` ([wrangler.jsonc](wrangler.jsonc)) must end in `:free` (or be `openrouter/free`); the Worker refuses to answer otherwise.
- Each request also caps the price at zero.
- Keep the OpenRouter account at a $0 balance with auto top-up off, and give the key a $0 credit limit.

When the free models are rate-limited, over their daily cap or down, Ask turns itself off until the time OpenRouter gives and the dialog stops offering it; search keeps working. Without the key, Ask stays hidden.

```sh
cd deploy/docs
npx wrangler secret put OPENROUTER_API_KEY
```

To try it locally, build the docs (`bun run build` in apps/docs), put `OPENROUTER_API_KEY=…` in `deploy/docs/.dev.vars`, and run `npx wrangler dev` here.

## How deploys work

Every merge to `main` that touches the docs deploys through Cloudflare's Workers Builds, which runs [`deploy.sh`](deploy.sh):

1. Installs dependencies.
2. Typechecks and builds the site, plus `llms.txt`, `llms-full.txt`, a `.md` copy of every guide, and search's model and index. A broken build stops here and the live site stays as it was.
3. Deploys the Worker (the files, and Ask's routes).

To deploy by hand:

```sh
bash deploy/docs/deploy.sh
```

### Workers Builds settings

Under Worker `strata-docs` › Settings › Builds:

| Setting | Value |
|---|---|
| Repository, branch | `Sehalsein/strata`, `main`; builds for other branches off |
| Root directory | `/` |
| Build command | (none) |
| Deploy command | `bash deploy/docs/deploy.sh` |
| Build watch paths | `apps/docs/**`, `deploy/docs/**`, `apps/landing/src/**`, `apps/server/web/src/index.css`, `apps/server/web/src/components/poster-wall.tsx`, `apps/server/web/src/lib/utils.ts`, `package.json`, `bun.lock` |
| Variables | `BUN_VERSION` = `1.2.20` |

The watch paths include the landing site's styles and the dashboard files the docs reuse, so a change to the shared look redeploys the docs too.
