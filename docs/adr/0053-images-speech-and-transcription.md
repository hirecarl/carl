# 0053: Images and spoken audio

- Status: Proposed
- Date: 2026-12-29
- Deciders: Maintainers
- Builds on: [0008](0008-models-and-metering.md), [0009](0009-data-storage-and-privacy.md), [0020](0020-proven-libraries.md), [0031](0031-analysis-sandbox.md)

## Context
Members ask for a picture, a change to that picture, or a text read aloud. The chat providers Carl already uses differ here: Anthropic, Bedrock and OpenRouter offer none of it through the keys Carl has, Google offers [images](https://ai.google.dev/gemini-api/docs/image-generation) and [speech](https://ai.google.dev/gemini-api/docs/speech-generation), and OpenAI offers [images](https://developers.openai.com/api/docs/guides/image-generation). OpenAI's `/v1/audio/speech` models [shut down on 2027-01-06](https://developers.openai.com/api/docs/deprecations) and their replacement needs the Realtime API. Carl cannot read Slack files without the `files:read` scope.

## Decision
Two tools, `create_image` and `create_speech`, attach their result to the reply through the existing upload path.

| Use | Model | Price per million tokens |
| --- | --- | --- |
| Images, Google | `gemini-nano-banana-2.1`, 1K JPEG | $1.50 input, $7.50 text output, $30 image output (1,120 tokens, about $0.034, per image) |
| Images, OpenAI | `gpt-image-2.6-flare`, medium quality | $5 text input, $8 image input, $30 image output (about $0.044 per square image) |
| Speech, Google | `gemini-3.8-flash-lite-tts`, MP3 | $1 text input, $12 audio output (25 tokens a second, about $0.018 a minute) |

Prices are from [Google](https://ai.google.dev/gemini-api/docs/pricing) and [OpenAI](https://developers.openai.com/api/docs/pricing), checked 2026-12-29. Google's speech price is half until 2026-12-31; the table holds the price from 2027-01-01.

- **Which provider.** OpenAI for images when the task's chat model is OpenAI and there is a key, else Google, else OpenAI. Speech is Google only. Keys follow [0037](0037-plan-gate-and-own-key.md): a workspace on its own key never uses Carl's. Hosted deployments with a custom `OPENAI_BASE_URL` get no OpenAI media, because model names and prices there are the operator's.
- **Unavailable.** A tool is loaded only when a key can serve it. Otherwise the model gets one sentence saying what is off and who can fix it.
- **Billing.** Each call reserves its worst case against the spend limits, then settles what the provider reports. It shows on the receipt with the other model calls; on a workspace's own key it costs no credits. Charging follows [Google's billing rules](https://ai.google.dev/gemini-api/docs/billing): an HTTP error or a blocked prompt is free, a reply stopped for `SAFETY` bills its input, and a normal reply without a file is billed. A call cut off by Stop or a timeout is charged an estimate, because the provider may still bill it.
- **Limits.** Three image calls and two speech calls per reply, 4,000 characters of prompt or text, 120 seconds per call (less if the task has less left), and the existing 5 files and 4 MiB per reply.
- **Retries.** The thread's Durable Object journals each call before it is made. A retried job reattaches what was made and does not call or charge again; a call that was cut off is reported, not repeated.
- **Editing without `files:read`.** The thread's Durable Object keeps the images Carl made, in two new SQLite tables, for 7 days and at most 10 per thread. An image made in a private reply is offered only to its owner. An image made by another member, or in a run started by outside content, marks the run as untrusted ([0012](0012-approvals-and-security.md), [0046](0046-outside-runs-cannot-write-notes.md)).
- **Speech.** Prebuilt voices only, no cloning. Files are named and titled as AI-generated. Google adds a SynthID watermark to images and audio.
- **HTTP.** Google is called with `fetch` on `generateContent`, an exception to [0020](0020-proven-libraries.md): the AI SDK cannot ask for MP3 and drops the finish reason and per-modality usage that the charging rules need. OpenAI images use the AI SDK.

## Consequences
- Images work on the default hosted setup and on self-host once a Google or OpenAI key is set. Claude-only installs get a plain explanation.
- Carl now stores generated images for 7 days. Uninstall does not list thread objects, so these expire by time rather than at once.
- A spend hold is higher than the usual cost, so a member near their limit can be refused.
- A rollback leaves the two tables unused.

## Alternatives considered
- Editing by reading the file back from Slack: needs `files:read` and a reinstall.
- OpenAI speech through `tts-1`: stops working on 2027-01-06.
- A separate media service or queue: more infrastructure for calls that finish within two minutes.
- One `create_media` tool: a vaguer schema, and nothing to hide when only one of the two is available.
