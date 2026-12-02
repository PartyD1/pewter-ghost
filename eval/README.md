# eval/ — the offline suite

The development loop for the autofill (plan G-20, G-25, G-27, G-28, G-29, G-38).
Recorded or seed requests are replayed through a configuration (prompt, model,
window size, confidence source, samples) and every answer is scored without a
person in the loop. Every prompt, model or window change goes through it
before it ships.

```
npx tsx eval/src/cli.ts help
npx tsx eval/src/cli.ts seed                                   # eval/data/seed.jsonl (52 fixture requests)
npx tsx eval/src/cli.ts run --name baseline                    # eval/reports/baseline.md
npx tsx eval/src/cli.ts run --model recorded --data proxy/.data/recordings   # score recorded answers, no API calls
npx tsx eval/src/cli.ts run --model algo --name algo           # the rule-based filler (no model, no key); also --model markov
npx tsx eval/src/cli.ts compare --a-model gemini-3.7-flash --b-model gemini-2.5-flash-lite
npx tsx eval/src/cli.ts compare baseline other-run             # two saved runs (eval/runs/*.json)
npx tsx eval/src/cli.ts calibrate --logs proxy/.data/logs      # G-27
npx tsx eval/src/cli.ts matrix --models gemini-2.5-flash-lite,gemini-3.7-flash   # G-28
npx tsx eval/src/cli.ts dashboard --levels levels/saved        # G-29 -> eval/dashboard/index.html
npx tsx eval/src/cli.ts export --format gemini                 # G-38 -> eval/data/export/finetune-gemini.jsonl
npx tsx eval/src/cli.ts timing --logs proxy/.data/logs --train # G-36: llm vs cdhf vs jev -> eval/reports/timing.md
npx tsx eval/src/cli.ts bench --models algo,gemini:gemini-3.7-flash,bayleaf:openrouter:z-ai/glm-5.3-flash \
  --thinking off,1024,4096 --repeats 2 --e2e --perf --name lab   # eval/reports/bench-lab.{md,html,json}
```

## Benchmark (`bench`, src/bench/)

One command for a presentable benchmark of the whole system:

- **Targets**: `--models provider:model[@thinking]` (gemini, openrouter, bayleaf; or algo / markov)
  crossed with `--thinking` levels (`off`, a token budget, `default`, or `low`/`medium`/`high`
  for OpenRouter/BayLeaf). Each cell calls the model through the proxy's own `provider.ts`
  with the `.env` thinking settings replaced; a setting the provider rejects is flagged.
- **Offline suite** (default on, `--no-offline`): every cell answers every case `--repeats`
  times through the runner above. Headline: **delivered**, the share of all requests that would
  show a verified ghost within the app's call budget (`--budget`, default `callTimeoutMs`).
  Wilson or case-clustered bootstrap 95% intervals, paired McNemar tests against `--baseline`
  and between thinking levels of one model (Holm-corrected), Mann-Whitney U on latency,
  failure reasons, per-family rates, repeat stability, thinking tokens.
- **End to end** (`--e2e`): a deterministic simulated designer redraws part of each reference
  level (`--e2e-levels`) in real time while the app's FillLoop, ghost manager, timing policy,
  patrol and verifier run unmodified; LLM targets go through LLMFiller and an in-process copy of
  the proxy's /fill handler. Work saved, corrections, ghosts per minute, acceptance, agreement
  with the reference level, time to first ghost, superseded / stale calls.
- **Components** (`--perf`): request build, prompt render, parse, fillers, validator, agent
  verify, and the agent beating each whole reference level.
- **Findings**: what is going well, what is not, and notes, with thresholds in `bench/findings.ts`.

Live calls are cached like `run`'s (key includes the target and repeat). A full sweep can be
long: start with `--limit 5`.

`timing` compares the three timing policies (`config.timing`). Live per
condition: ghosts shown and kept, keep rate, kept per minute, fill calls and
Jev polls, calls the CDHF gate skipped, calls per kept ghost. Retrospective, on
every shown automatic ghost (the `timing` show events carry features under all
policies): AUC of the LLM's stated confidence, the CDHF prior, the Jev's last
verdict and, with `--train`, CDHF weights fitted on 70% of sessions and scored
on the rest; then the paper's counterfactual table (hide below t2: share
hidden, share of those rejected, keep rate of the rest) and a suggested
`cdhfShowAbove`. `--train` writes `eval/runs/cdhf-weights.json`, the value for
a `cdhfWeights` token override.

Live calls need `VITE_LLM_API_KEY` (or `GEMINI_API_KEY`, or a `.env` at the
project root). The key is only ever reported as set / not set. Calls go
straight through `proxy/src/gemini.ts` with `fill/prompt.ts renderFillPrompt`,
four at a time (`--concurrency`), and are cached in `eval/.cache/calls` by
(rendered prompt, model, temperature, samples, thinking budget), so reruns are
free. `--refresh` ignores the cache. Failed calls are not cached.

## Inputs

- `eval/data/*.jsonl`: eval cases (`EvalCase` in `src/types.ts`). The seed set
  carries the full level and the placement-stream state, so its requests can
  be rebuilt for another window size and verified against the real level.
- `proxy/.data/recordings/*.jsonl` (`--data` or `--recordings-too`): the
  proxy's `Recording` lines. They carry only the window, so the suite
  reconstructs a level from the window text to verify against, and cannot
  re-window them (those cells of a matrix skip them).

## Scores (src/score/)

| scorer | what |
|---|---|
| schema | every sample parses against the answer schema (`parseModelAnswerDetailed`) |
| coords | items inside the window (and how many look like level coordinates), on free cells, tile groups anchored within the knight's reach, enemies on floor, within one running jump of the frontier / recent placements / blocking point |
| verify | `@app/verify`: validator stage and pattern tags, rule check + playtest agent on the first try, one send-back with the failure reason (patrol answers through `verifyPatrolFix` with the local repair switched off) |
| variety | per session: distinct tags, a tag three times running (the suite FAILS; `--strict` exits 1), extends repeating both last accepted extends, novelty vs the previous answer |
| latency | p50 / p90 / p99, share within `callTimeoutMs` |
| calibration | bins, app bands, AUC, Brier, ECE, slope, steepness, suggested thresholds |

Seed cases may carry an expectation (act or decline, acceptable kinds), scored
as "expectation met".

## Outputs

- `eval/reports/<name>.md` — committed; summary table first.
- `eval/runs/<name>.json` — full per-case results (gitignored), input to
  `compare` and `export --run`.
- `eval/dashboard/index.html` (+ `.json`) — static, no scripts.

## Caveats

- The seed set is hand-built fixtures, not real sessions: sessions there are
  families of similar fixtures, so the variety rule fails by construction on
  some (e.g. every gap fixture yields `pit`). Treat variety on seed as a smoke
  check; it becomes meaningful on recorded sessions.
- Several seed fixtures resemble the prompt's few-shots (e.g. the staircase),
  which flatters those cases.
- On seed, "acceptance" for calibration is verified-first-try; with logs
  (`--logs`) real acceptance is joined by request hash.
